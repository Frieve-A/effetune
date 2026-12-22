import { recordDiagnosticEvent, rememberDiagnosticNames } from '../diagnostics/diagnostic-log.js';
import { NO_AUDIO_INPUT_DEVICE_ID, SYSTEM_AUDIO_INPUT_DEVICE_ID } from './audio-device-constants.js';
import { findPreferredOutputDevice } from './output-device-selection.js';
import { createAudioSessionTypeController } from './audio-session-type-controller.js';
import { isIOSHost } from '../ios/bridge.js';
import { setIOSAudioInput } from '../ios/audio-session.js';
import {
    evaluateSystemAudioGuard as evaluateSystemAudioOutputGuard,
    getDefaultOutputGroupId
} from './system-audio-guard.js';

/**
 * Prefix used to identify the non-fatal mic-denied warning returned by initAudioInput().
 * Callers (e.g. AudioManager._doReset) test against this prefix to distinguish a
 * recoverable mic-permission failure from a fatal context/output failure.  Keep this
 * exported so the prefix and the message stay coupled.
 */
export const MIC_DENIED_PREFIX = 'Audio Error: Microphone access denied';

/**
 * AudioIOManager - Manages audio input and output devices
 */
export class AudioIOManager {
    /**
     * Create a new AudioIOManager instance
     * @param {Object} contextManager - Reference to the AudioContextManager
     */
    constructor(contextManager, { webAudioOwnsInput = true } = {}) {
        this.contextManager = contextManager;
        // Canonical microphone ownership is deliberately separate from sourceNode.
        // The player may replace sourceNode with a file or silent route while the
        // microphone remains live; power decisions must use these canonical fields.
        this.inputStream = null;
        this.browserInput = null;
        this.inputSourceNode = null;
        this.inputGeneration = 0;
        this.inputAvailabilityRevision = 0;
        this.inputResourceState = 'unknown';
        this.inputAvailability = 'unknown';
        this.inputRouteConnected = false;
        this.inputResourceId = null;
        this._inputResourceSequence = 0;
        this._inputTrackListeners = new Map();
        this._stoppedInputTracks = new WeakSet();
        this._inputAcquisitionGeneration = 0;
        this._pendingInputAcquisition = null;
        this.lastInputInitializationError = null;
        // System Audio capture that was denied by the output guard or failed
        // stays disabled for this session; a reset or restart re-evaluates it.
        // The groupId of the Windows default output seen at capture time lets
        // the controller notice when the default endpoint moves.
        this.systemAudioDisabled = false;
        this.systemAudioDefaultGroupId = null;
        // System Audio streams whose default-output mute the main process keeps.
        this._mutedSystemAudioStreams = new WeakSet();
        // iOS gates background Web Audio and the OS now-playing session on
        // navigator.audioSession.type; the controller mirrors microphone
        // liveness into it. The native iOS app also activates a playback
        // session before it starts building the graph.
        this.iosHost = webAudioOwnsInput && isIOSHost();
        this.audioSessionType = webAudioOwnsInput ? createAudioSessionTypeController({
            navigatorRef: typeof navigator !== 'undefined' ? navigator : null,
            isElectron: typeof window !== 'undefined' && this._isElectronEnvironment(),
            isIOSApp: this.iosHost
        }) : null;
        if (this.iosHost) this._syncAudioSessionType();
        this.stream = null;
        this.sourceNode = null;
        this.destinationNode = null;
        this.audioElement = null;
        this.defaultDestinationConnection = null;
        this.silentInputBufferSource = null;
        this.silentInputGainNode = null;
        // GainNode inserted between worklet and the final destination (audioContext
        // .destination or MediaStreamDestination). Starts at 0 so nothing reaches
        // the speakers until the host calls fadeInOutput() at the end of the
        // startup sequence — i.e. after every updatePlugins (saved state, startup
        // preset, pending tray/CLI preset, etc.) has settled into the worklet.
        this.outputGainNode = null;
        // A transient safety fade is not a structural zero-output proof.
        // Only an explicit topology owner may set this flag to true.
        this.powerOutputStructurallyZero = false;
        // When true, connect worklet output directly to AudioContext.destination
        // Used for multichannel and low-latency stereo modes
        this.directOutputMode = false;
        // When true, output is routed via AudioContext.setSinkId() directly.
        // This bypasses the MediaStream/audioElement path and uses the WebAudio
        // engine's own CoreAudio renderer, which may be more reliable for HDMI.
        this.audioContextSinkMode = false;
        this.currentOutputDeviceId = null;
        this._devicePollIntervalId = null;
        this._pollDeviceWasAbsent = false;
        this._linuxMediaOutputDevice = null;
        this._linuxMediaOutputNeedsRefresh = false;
        this._linuxMediaOutputRevision = 0;
        this._linuxMediaOutputReapplying = null;
        this._linuxMediaOutputChangeHandler = null;
        // Guard against overlapping poll tick executions
        this._pollRunning = false;
    }

    // Invoked after every inputResourceState assignment. The WebKit type
    // changes synchronously, before microphone acquisition can begin.
    _syncAudioSessionType() {
        this.audioSessionType?.sync(this.inputResourceState);
        if (this.iosHost && !['acquiring', 'live'].includes(this.inputResourceState)) {
            void setIOSAudioInput(null).catch(error => console.warn('iOS audio input could not be released:', error));
        }
    }

    async _getMicrophone(audio, iosInputId, acquisitionGeneration) {
        if (this.iosHost) {
            this._syncAudioSessionType();
            await setIOSAudioInput(iosInputId || 'default');
            audio = { ...audio, channelCount: { ideal: this.contextManager.audioContext?.destination?.channelCount || 2 } };
            if (acquisitionGeneration !== this._inputAcquisitionGeneration) throw this._createStaleInputAcquisitionError();
        }
        return navigator.mediaDevices.getUserMedia({ audio });
    }

    _setInputAvailability(nextAvailability) {
        if (this.inputAvailability !== nextAvailability) {
            this.inputAvailability = nextAvailability;
            this.inputAvailabilityRevision++;
        }
    }

    _removeInputTrackListeners() {
        for (const [track, listeners] of this._inputTrackListeners) {
            track.removeEventListener?.('mute', listeners.mute);
            track.removeEventListener?.('unmute', listeners.unmute);
            track.removeEventListener?.('ended', listeners.ended);
        }
        this._inputTrackListeners.clear();
    }

    _refreshInputTrackState({ notify = false } = {}) {
        const previousState = this.inputResourceState;
        const previousAvailabilityRevision = this.inputAvailabilityRevision;
        const tracks = this.inputStream?.getAudioTracks?.() || this.inputStream?.getTracks?.() || [];
        const liveTracks = tracks.filter(track => track?.readyState !== 'ended');
        if (liveTracks.length === 0) {
            if (this.inputResourceState === 'live') this.inputResourceState = 'ended';
            this._setInputAvailability('unknown');
        } else {
            this.inputResourceState = 'live';
            if (liveTracks.some(track => track.enabled === false)) {
                this._setInputAvailability('disabled');
            } else if (liveTracks.some(track => track.muted === true)) {
                this._setInputAvailability('muted');
            } else {
                this._setInputAvailability('available');
            }
        }
        // Covers both inputResourceState assignments in the branches above.
        this._syncAudioSessionType();
        if (notify && (this.inputResourceState !== previousState ||
            this.inputAvailabilityRevision !== previousAvailabilityRevision)) {
            this.contextManager?.powerStateDelegate?.handleInputResourceEvent?.(
                this.getInputSnapshot()
            );
        }
    }

    _observeInputTracks(stream) {
        this._removeInputTrackListeners();
        const tracks = stream?.getAudioTracks?.() || stream?.getTracks?.() || [];
        for (const track of tracks) {
            const onTrack = type => () => {
                this._refreshInputTrackState({ notify: true });
                recordDiagnosticEvent('inputTrack', { type, state: this.inputResourceState, availability: this.inputAvailability });
            };
            const listeners = { mute: onTrack('mute'), unmute: onTrack('unmute'), ended: onTrack('ended') };
            track.addEventListener?.('mute', listeners.mute);
            track.addEventListener?.('unmute', listeners.unmute);
            track.addEventListener?.('ended', listeners.ended);
            this._inputTrackListeners.set(track, listeners);
        }
        this._refreshInputTrackState();
    }

    _adoptInputStream(stream, { adoptPipelineSource = true } = {}) {
        if (!stream) return null;
        const context = this.contextManager?.audioContext;
        if (!context?.createMediaStreamSource) {
            this._stopStreamTracksOnce(stream);
            throw new Error('AudioContext is unavailable while installing audio input');
        }
        let inputSourceNode;
        try {
            inputSourceNode = context.createMediaStreamSource(stream);
        } catch (error) {
            this._stopStreamTracksOnce(stream);
            throw error;
        }
        const previousStream = this.inputStream || this.stream;
        const previousSource = this.inputSourceNode;
        this._removeInputTrackListeners();
        if (previousSource && previousSource !== inputSourceNode) {
            try { previousSource.disconnect(); } catch { /* already disconnected */ }
        }
        if (previousStream && previousStream !== stream) {
            this._stopStreamTracksOnce(previousStream);
        }
        this.inputStream = stream;
        this.inputSourceNode = inputSourceNode;
        this.stream = stream;
        if (adoptPipelineSource) this.sourceNode = inputSourceNode;
        else if (this.sourceNode === previousSource) this.sourceNode = null;
        this.inputGeneration++;
        this.inputResourceId = `input-${++this._inputResourceSequence}`;
        this.inputResourceState = 'live';
        this._syncAudioSessionType();
        this.inputRouteConnected = false;
        this._observeInputTracks(stream);
        recordDiagnosticEvent('inputAcquisition', { result: 'acquired', inputGeneration: this.inputGeneration });
        return inputSourceNode;
    }

    _stopStreamTracksOnce(stream) {
        // Report before stopping, so the unmute Chromium applies when the
        // capture ends is not muted again.
        if (this._mutedSystemAudioStreams.delete(stream)) {
            window.electronAPI.systemAudio.captureStopped();
        }
        const tracks = stream?.getTracks?.() || [];
        let stoppedTrackCount = 0;
        for (const track of tracks) {
            if (!track || track.readyState === 'ended' || this._stoppedInputTracks.has(track)) continue;
            this._stoppedInputTracks.add(track);
            track.stop?.();
            stoppedTrackCount++;
        }
        return stoppedTrackCount;
    }

    invalidatePendingInputAcquisition() {
        this._inputAcquisitionGeneration++;
        this._pendingInputAcquisition = null;
    }

    _createStaleInputAcquisitionError() {
        const error = new Error('Audio input acquisition was superseded');
        error.name = 'AbortError';
        return error;
    }

    getInputSnapshot() {
        this._refreshInputTrackState();
        const selectedInputDeviceId = window.audioPreferences?.inputDeviceId ||
            window.electronIntegration?.audioPreferences?.inputDeviceId;
        return {
            state: this.inputResourceState,
            inputAvailability: this.inputAvailability,
            inputAvailabilityRevision: this.inputAvailabilityRevision,
            inputGeneration: this.inputGeneration,
            inputResourceId: this.inputResourceId,
            inputConfigured: selectedInputDeviceId !== NO_AUDIO_INPUT_DEVICE_ID &&
                !(selectedInputDeviceId === SYSTEM_AUDIO_INPUT_DEVICE_ID && this.systemAudioDisabled),
            inputSourcePresent: !!this.inputSourceNode,
            inputRouteConnected: this.inputRouteConnected,
            trackState: this.inputResourceState === 'live'
                ? 'live'
                : (this.inputResourceState === 'ended' || this.inputResourceState === 'released'
                    ? 'ended'
                    : 'absent')
        };
    }

    async _loadAudioPreferences() {
        if (window.audioPreferences) {
            return window.audioPreferences;
        }
        if (window.electronIntegration?.audioPreferences) {
            window.audioPreferences = window.electronIntegration.audioPreferences;
            return window.audioPreferences;
        }
        if (window.electronIntegration && typeof window.electronIntegration.loadAudioPreferences === 'function') {
            const preferences = await window.electronIntegration.loadAudioPreferences();
            if (preferences) {
                this._setEffectiveAudioPreferences(preferences);
                return preferences;
            }
        }
        return window.audioPreferences || null;
    }

    _setEffectiveAudioPreferences(preferences, { updateIntegrationCache = true } = {}) {
        if (!preferences) return null;
        window.audioPreferences = preferences;
        if (updateIntegrationCache && window.electronIntegration) {
            window.electronIntegration.audioPreferences = preferences;
        }
        return preferences;
    }

    _isElectronEnvironment() {
        return !!(window.electronAPI ||
            window.electronIntegration?.isElectron ||
            window.electronIntegration?.isElectronEnvironment?.());
    }

    _applyDefaultOutputPreference(preferences, { useDefaultDestination = false } = {}) {
        const effectivePreferences = {
            ...(preferences || window.audioPreferences || window.electronIntegration?.audioPreferences || {}),
            outputDeviceId: 'default',
            outputDeviceLabel: ''
        };
        this.currentOutputDeviceId = 'default';
        this.audioContextSinkMode = false;
        if (useDefaultDestination) {
            this.destinationNode = null;
        }
        this._setEffectiveAudioPreferences(effectivePreferences, {
            updateIntegrationCache: !this._isElectronEnvironment()
        });
        return effectivePreferences;
    }

    _connectOutputGainToDefaultDestination() {
        const destination = this.contextManager?.audioContext?.destination;
        if (!this.outputGainNode || !destination) {
            return '';
        }
        if (this.defaultDestinationConnection) {
            return '';
        }
        try {
            this.outputGainNode.disconnect();
        } catch (error) {
            console.warn('Error disconnecting output gain before default fallback:', error);
        }
        try {
            destination.channelCountMode = 'explicit';
            destination.channelInterpretation = 'discrete';
            this.defaultDestinationConnection = this.outputGainNode.connect(destination);
            return '';
        } catch (error) {
            console.error('Error connecting outputGain to default destination:', error);
            return `Audio Error: Failed to connect to default audio destination: ${error.message}`;
        }
    }

    getDiagnosticDeviceStatus(preferences) {
        const requested = this.contextManager?.diagnosticRequestedOutputId;
        const nativeFeed = this.contextManager?.diagnosticRequest?.nativeFeed;
        const sink = nativeFeed ? null : (this.audioElement || this.contextManager?.audioContext)?.sinkId;
        const compare = (id, actual) => typeof actual !== 'string' ? 'unknown' :
            (id || 'default') === (actual || 'default') ? 'matched' : 'mismatched';
        const input = this.inputStream?.getAudioTracks?.()[0]?.getSettings?.()?.deviceId;
        const fallback = this.diagnosticFallbackInput;
        return {
            inputMatch: fallback && fallback.id === preferences?.inputDeviceId
                ? fallback.match : compare(preferences?.inputDeviceId, input),
            outputMatch: this.contextManager?.diagnosticOutputMatch || (requested ? compare(requested, sink) : 'unknown'),
            route: nativeFeed ? 'nativeFeed' :
                (this.audioContextSinkMode ? 'contextSink' : this.directOutputMode ? 'direct' : 'mediaElement')
        };
    }

    getPhysicalOutputChannelCapacity(deviceId) {
        if (this.currentOutputDeviceId !== deviceId) return undefined;
        if (this.audioElement) {
            return this.destinationNode?.channelCount > 2
                ? (this._isWideMediaOutputReady() ? this._linuxMediaOutputDevice?.capacity : undefined)
                : 2;
        }
        return this.contextManager.audioContext?.destination?.maxChannelCount || 2;
    }

    _recordOutputFallback(preferences, reason, result, details = {}) {
        const match = result === 'success' ? 'fellBackToDefault' : result === 'unknown' ? 'unknown' : 'fallbackFailed';
        this.contextManager.diagnosticOutputMatch = match;
        recordDiagnosticEvent('outputFallback', { reason, result,
            outputSelection: preferences?.outputDeviceId && preferences.outputDeviceId !== 'default' ? 'explicit' : 'default',
            outputDeviceLabel: preferences?.outputDeviceLabel, ...details });
    }

    _clearMediaOutput() {
        if (this.audioElement) {
            this.audioElement.pause();
            this.audioElement.srcObject = null;
            this.audioElement = null;
        }
        for (const track of this.destinationNode?.stream?.getTracks?.() || []) track.stop();
        this.destinationNode?.disconnect?.();
        this.destinationNode = null;
        this._linuxMediaOutputDevice = null;
    }

    _routeToDefaultOutput(preferences, cause, errorName) {
        this._clearMediaOutput();
        this.directOutputMode = true;
        this._applyDefaultOutputPreference(preferences, { useDefaultDestination: true });
        const error = this._connectOutputGainToDefaultDestination();
        this._recordOutputFallback(preferences, 'elementFallback',
            error ? 'failed' : this.defaultDestinationConnection ? 'success' : 'unknown', { cause, errorName });
        return error;
    }

    _canCheckLinuxMediaOutput() {
        return window.electronAPI?.platform === 'linux' && this.contextManager.outputChannelCount > 2 &&
            typeof window.electronAPI?.audioEngine?.list === 'function' &&
            typeof this.contextManager.audioContext?.createMediaStreamDestination === 'function';
    }

    async _confirmLinuxMediaOutput(deviceId, devices = null) {
        if (!this._canCheckLinuxMediaOutput()) return null;
        try {
            const outputs = (devices || await navigator.mediaDevices.enumerateDevices())
                .filter(device => device.kind === 'audiooutput' && device.deviceId);
            const concrete = outputs.filter(device => device.deviceId !== 'default');
            const route = outputs.find(device => device.deviceId === deviceId);
            let selected = route;
            if (deviceId === 'default') {
                const group = selected?.groupId;
                const matches = group ? concrete.filter(device => device.groupId === group) : [];
                selected = matches.length === 1 ? matches[0] : null;
            }
            // Browser sink IDs are opaque. Only an exact and unique PulseAudio description
            // in each list identifies the sink; a default route must match the Pulse default too.
            if (!selected?.label || concrete.filter(device => device.label === selected.label).length !== 1) return null;
            const native = await window.electronAPI.audioEngine.list('miniaudio');
            if (!native?.ok || native.backend?.toLowerCase() !== 'pulseaudio') return null;
            const matches = native.outputs.filter(device => device.name === selected.label);
            if (matches.length !== 1 || (deviceId === 'default' && !matches[0].isDefault)) return null;
            const width = matches[0].channels;
            if (!Number.isInteger(width) || width <= 2) return null;
            return { capacity: Math.min(8, width),
                device: { deviceId: route.deviceId, label: route.label, groupId: route.groupId } };
        } catch (error) {
            console.warn('Could not confirm Linux media output channels:', error);
            return null;
        }
    }

    _linuxMediaOutputWidth(deviceId, confirmed) {
        const context = this.contextManager.audioContext;
        const directChannels = (context.sinkId || 'default') === deviceId ? context.destination.channelCount : 2;
        const width = Math.min(this.contextManager.outputChannelCount || 2, confirmed?.capacity || 0);
        return width > directChannels ? width : 0;
    }

    _invalidateLinuxMediaOutput() {
        this._linuxMediaOutputRevision++;
        this._linuxMediaOutputNeedsRefresh = true;
        if (this.destinationNode?.channelCount > 2) this.audioElement?.pause();
    }

    _isWideMediaOutputReady() {
        const boundId = this.audioElement?.sinkId || 'default';
        return !!this.audioElement && !this._linuxMediaOutputNeedsRefresh && this._linuxMediaOutputDevice?.deviceId === boundId &&
            this.currentOutputDeviceId === boundId;
    }

    _isOutputSuspended() {
        const controller = window.audioManager?.powerPolicyController;
        return controller?.enabled && String(controller.getEffectiveState?.()).toLowerCase() === 'suspended';
    }

    async _checkLinuxMediaOutput(deviceId, devices = null, forceMediaRebind = false) {
        const context = this.contextManager.audioContext;
        const element = this.audioElement;
        const mediaWidth = element && this.destinationNode?.channelCount > 2 ? this.destinationNode.channelCount : 0;
        if (element && this._linuxMediaOutputReapplying === element) return null;
        const rebindMedia = mediaWidth && (forceMediaRebind || (element.sinkId || 'default') !== deviceId);
        if (rebindMedia) {
            this._invalidateLinuxMediaOutput();
            this._linuxMediaOutputReapplying = element;
        }
        const revision = this._linuxMediaOutputRevision;
        const directWidth = (context.sinkId || 'default') === deviceId ? context.destination.channelCount : 2;
        try {
            const confirmed = mediaWidth || directWidth < Math.min(this.contextManager.outputChannelCount || 2, 8)
                ? await this._confirmLinuxMediaOutput(deviceId, devices) : null;
            if (this.contextManager.audioContext !== context || this.audioElement !== element ||
                revision !== this._linuxMediaOutputRevision || (!rebindMedia && element && this._linuxMediaOutputReapplying === element)) return null;
            if (this._linuxMediaOutputWidth(deviceId, confirmed) !== mediaWidth) {
                this._invalidateLinuxMediaOutput();
                return false;
            }
            if (rebindMedia) {
                await this._setSinkIdWithTimeout(element, deviceId, 3000);
                if (this.contextManager.audioContext !== context || this.audioElement !== element ||
                    revision !== this._linuxMediaOutputRevision) return null;
                if ((element.sinkId || 'default') !== deviceId) return false;
                if (this.destinationNode?.stream) element.srcObject = this.destinationNode.stream;
            }
            if (mediaWidth) {
                if ((element.sinkId || 'default') !== deviceId) {
                    this._invalidateLinuxMediaOutput();
                    return false;
                }
                this.currentOutputDeviceId = deviceId;
            }
            const route = confirmed?.device || devices?.find(device => device.deviceId === deviceId && device.kind === 'audiooutput');
            this._linuxMediaOutputDevice = route ? {
                deviceId: route.deviceId, label: route.label, groupId: route.groupId, capacity: confirmed?.capacity
            } : null;
            this._linuxMediaOutputNeedsRefresh = false;
            return true;
        } catch (error) {
            console.warn('Could not rebind confirmed Linux media output:', error);
            return false;
        } finally {
            if (rebindMedia && this._linuxMediaOutputReapplying === element) this._linuxMediaOutputReapplying = null;
        }
    }

    async _initMediaOutput(deviceId, channels, preferences) {
        const context = this.contextManager.audioContext;
        this.audioElement = new Audio();
        if (typeof this.audioElement.setSinkId !== 'function' ||
            typeof context.createMediaStreamDestination !== 'function') {
            throw new Error('Audio element device selection is unavailable.');
        }
        this.destinationNode = context.createMediaStreamDestination();
        this.destinationNode.channelCount = channels;
        this.destinationNode.channelInterpretation = 'discrete';
        this.destinationNode.channelCountMode = 'explicit';
        await this._setSinkIdWithTimeout(this.audioElement, deviceId, 3000);
        if (channels > 2 && (this.audioElement.sinkId || 'default') !== deviceId) {
            throw new Error('The selected multichannel device could not be bound.');
        }
        this.currentOutputDeviceId = deviceId;
        const element = this.audioElement;
        element.srcObject = this.destinationNode.stream;
        element.addEventListener('error', () => {
            if (this.audioElement !== element) return;
            if (channels > 2) {
                this._invalidateLinuxMediaOutput();
                const message = 'Audio Error: Multichannel media output failed. Reopen audio settings to select an available output device.';
                console.warn(message);
                window.app?.setStartupWarning?.(message);
            } else {
                this._routeToDefaultOutput(preferences, 'mediaError');
            }
        });
        element.volume = 1;
        element.muted = false;
        await element.play();
    }

    /**
     * Initialize audio input (microphone)
     * @returns {Promise<string>} - Empty string on success, error message on failure
     */
    async initAudioInput(preferencesOverride = null) {
        this.invalidatePendingInputAcquisition();
        const acquisitionGeneration = this._inputAcquisitionGeneration;
        const acquireStream = acquire => {
            if (acquisitionGeneration !== this._inputAcquisitionGeneration) {
                return Promise.reject(this._createStaleInputAcquisitionError());
            }
            return this._acquireStreamWithTimeout(acquire).then(stream => {
                if (acquisitionGeneration !== this._inputAcquisitionGeneration) {
                    this._stopStreamTracksOnce(stream);
                    throw this._createStaleInputAcquisitionError();
                }
                return stream;
            });
        };
        try {
            this.lastInputInitializationError = null;
            this.diagnosticFallbackInput = null;
            this.systemAudioDisabled = false;
            this.systemAudioDefaultGroupId = null;
            this.inputResourceState = 'acquiring';
            if (!this.iosHost) this._syncAudioSessionType();
            this._setInputAvailability('unknown');
            // Variable to store microphone error message
            let microphoneError = null;
            
            // Flag to track if we're using microphone input
            let usingMicrophoneInput = true;
            
            // Check if we're running in Electron and have audio preferences
            let audioConstraints = {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false
            };

            const preferences = preferencesOverride || await this._loadAudioPreferences();
            if (acquisitionGeneration !== this._inputAcquisitionGeneration) return '';
            if (preferences?.inputDeviceId === NO_AUDIO_INPUT_DEVICE_ID) {
                this._settleInputNotConfigured();
                console.log('Audio input disabled by preference. Music file playback mode will still work.');
                return '';
            }

            if (preferences?.inputDeviceId === SYSTEM_AUDIO_INPUT_DEVICE_ID) {
                // System Audio never falls back to a microphone: a denied guard or
                // a failed capture leaves the silent source in place for the session.
                try {
                    this._adoptInputStream(
                        await acquireStream(() => this._acquireGuardedSystemAudioStream())
                    );
                } catch (error) {
                    if (error?.name === 'AbortError') throw error;
                    console.warn('System Audio capture failed:', error.name, error.message);
                    recordDiagnosticEvent('inputAcquisition', { result: 'failed', errorName: error?.name });
                    this.lastInputInitializationError = error;
                    this.markSystemAudioDisabled();
                    this._settleInputNotConfigured();
                }
                return '';
            }

            if (!this.iosHost && preferences?.inputDeviceId) {
                audioConstraints.deviceId = { exact: preferences.inputDeviceId };
            } else {
                console.log('No audio preferences found or no input device specified, using default audio input');
                // Use default input device by not specifying deviceId
            }
            const acquireMicrophone = () =>
                acquireStream(() => this._getMicrophone(audioConstraints, preferences?.inputDeviceId, acquisitionGeneration));

            // On macOS, trigger TCC permission dialog from the main process before getUserMedia.
            // We ignore the return value and let getUserMedia() be the final arbiter —
            // askForMediaAccess can return false for ad-hoc signed builds even when
            // System Settings shows the permission as allowed.
            if (window.electronAPI && window.electronAPI.requestMicrophoneAccess) {
                await window.electronAPI.requestMicrophoneAccess();
                if (acquisitionGeneration !== this._inputAcquisitionGeneration) return '';
            }

            // Try to get user media with audio constraints
            let fallbackErrorName;
            let lastMicError = null;
            let acquiredStream = null;
            try {
                acquiredStream = await acquireMicrophone();
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                lastMicError = error;
                if (audioConstraints.deviceId) {
                    // If failed with saved device, try again with default device.
                    console.warn('Failed to use saved audio input device, falling back to default:', error.name, error.message);
                    fallbackErrorName = error.name;
                    delete audioConstraints.deviceId;
                    try {
                        acquiredStream = await acquireMicrophone();
                        lastMicError = null;
                    } catch (innerError) {
                        if (innerError?.name === 'AbortError') throw innerError;
                        lastMicError = innerError;
                        // If permission is denied, try to clear permission overrides and ask again.
                        // This recovers cases where Chromium's permission cache rejects despite
                        // the user actually having granted access (commonly seen on Windows/Linux,
                        // and on macOS ad-hoc signed builds where requestMicrophoneAccess returns false).
                        if (innerError.name === 'NotAllowedError' || innerError.name === 'PermissionDeniedError') {
                            if (window.electronAPI && window.electronAPI.clearMicrophonePermission) {
                                console.log('Microphone permission denied, attempting to clear permission overrides');
                                try {
                                    await window.electronAPI.clearMicrophonePermission();
                                    // Try one more time after clearing permissions
                                    acquiredStream = await acquireMicrophone();
                                    lastMicError = null;
                                } catch (finalError) {
                                    if (finalError?.name === 'AbortError') throw finalError;
                                    lastMicError = finalError;
                                    console.warn('Failed to get microphone access after clearing permissions:', finalError);
                                    usingMicrophoneInput = false;
                                }
                            } else {
                                console.warn('Microphone permission denied:', innerError);
                                usingMicrophoneInput = false;
                            }
                        } else {
                            console.warn('Failed to get microphone access:', innerError);
                            usingMicrophoneInput = false;
                        }
                    }
                } else if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
                    // If permission is denied on first attempt, try to clear permission overrides and ask again
                    if (window.electronAPI && window.electronAPI.clearMicrophonePermission) {
                        console.log('Microphone permission denied, attempting to clear permission overrides');
                        try {
                            await window.electronAPI.clearMicrophonePermission();
                            // Try one more time after clearing permissions
                            acquiredStream = await acquireMicrophone();
                            lastMicError = null;
                        } catch (finalError) {
                            if (finalError?.name === 'AbortError') throw finalError;
                            lastMicError = finalError;
                            console.warn('Failed to get microphone access after clearing permissions:', finalError);
                            usingMicrophoneInput = false;
                        }
                    } else {
                        console.warn('Microphone permission denied:', error);
                        usingMicrophoneInput = false;
                    }
                } else {
                    console.warn('Failed to get microphone access:', error.name, error.message);
                    usingMicrophoneInput = false;
                }
            }

            if (fallbackErrorName) {
                this.diagnosticFallbackInput = { id: preferences?.inputDeviceId,
                    match: acquiredStream ? 'fellBackToDefault' : 'fallbackFailed' };
                recordDiagnosticEvent('inputFallback', { errorName: fallbackErrorName, result: this.diagnosticFallbackInput.match,
                    inputDeviceLabel: preferences?.inputDeviceLabel });
            }
            // If we have microphone access, create source from stream
            if (usingMicrophoneInput && acquiredStream) {
                this._adoptInputStream(acquiredStream);
            } else {
                recordDiagnosticEvent('inputAcquisition', { result: 'failed', errorName: lastMicError?.name });
                this.lastInputInitializationError = lastMicError;
                this.inputResourceState = lastMicError?.name === 'NotAllowedError' ||
                    lastMicError?.name === 'PermissionDeniedError'
                    ? 'denied'
                    : 'error';
                this._syncAudioSessionType();
                this._setInputAvailability('unknown');
                this.adoptSilentSourceFallback();
                
                // Log message for Electron users
                if (window.electronAPI && window.electronIntegration) {
                    console.log('Microphone access not available. Music file playback mode will still work.');
                }
                
                // Store the error message if microphone access was denied, but don't return it yet
                // This allows us to continue setting up the audio nodes for playback
                if (!usingMicrophoneInput) {
                    // Use the same error format as before so app.js can detect it properly.
                    // The MIC_DENIED_PREFIX shared constant guarantees the prefix stays in
                    // sync with AudioManager._doReset's startsWith() check.
                    microphoneError = `${MIC_DENIED_PREFIX}. Music file playback mode will still work.`;
                }
            }
            
            // Return microphone error if there was one
            return microphoneError || '';
        } catch (error) {
            if (error?.name === 'AbortError' ||
                acquisitionGeneration !== this._inputAcquisitionGeneration) {
                return '';
            }
            recordDiagnosticEvent('inputAcquisition', { result: 'failed', errorName: error?.name });
            this.lastInputInitializationError = error;
            this.inputResourceState = 'error';
            this._syncAudioSessionType();
            this._setInputAvailability('unknown');
            console.error('Audio input initialization error:', error);
            return `Audio Error: ${error.message}`;
        }
    }

    _connectInternalNode(sourceNode, targetNode) {
        sourceNode.connect(targetNode);
    }

    createSilentSourceFallback() {
        console.log('Creating stereo-compatible silent source as fallback');
        if (this.silentInputBufferSource) {
            try { this.silentInputBufferSource.stop(); } catch { /* already stopped */ }
            try { this.silentInputBufferSource.disconnect(); } catch { /* already disconnected */ }
            this.silentInputBufferSource = null;
        }
        if (this.silentInputGainNode) {
            try { this.silentInputGainNode.disconnect(); } catch { /* already disconnected */ }
            this.silentInputGainNode = null;
        }
        const bufferSize = this.contextManager.audioContext.sampleRate * 2;
        const silentBuffer = this.contextManager.audioContext.createBuffer(
            2,
            bufferSize,
            this.contextManager.audioContext.sampleRate
        );
        const bufferSource = this.contextManager.audioContext.createBufferSource();
        bufferSource.buffer = silentBuffer;
        bufferSource.loop = true;
        const gainNode = this.contextManager.audioContext.createGain();
        gainNode.gain.value = 0;
        this._connectInternalNode(bufferSource, gainNode);
        bufferSource.start();
        this.silentInputBufferSource = bufferSource;
        this.silentInputGainNode = gainNode;
        return gainNode;
    }

    ensureSilentSourceFallback() {
        if (this.silentInputBufferSource && this.silentInputGainNode) {
            return this.silentInputGainNode;
        }
        return this.createSilentSourceFallback();
    }

    adoptSilentSourceFallback(sourceNode = this.ensureSilentSourceFallback()) {
        if (!sourceNode || sourceNode !== this.silentInputGainNode) return false;
        this.sourceNode = sourceNode;
        return true;
    }

    markInputNotConfigured() {
        this.invalidatePendingInputAcquisition();
        if (this.inputSourceNode || this.inputStream) return false;
        this.inputResourceState = 'not-configured';
        this._syncAudioSessionType();
        this.inputResourceId = null;
        this.inputRouteConnected = false;
        this._setInputAvailability('unknown');
        return true;
    }

    /**
     * Settle startup without a live input: record the not-configured state and
     * feed the pipeline from the silent source.
     */
    _settleInputNotConfigured() {
        this.invalidatePendingInputAcquisition();
        this.inputResourceState = 'not-configured';
        this._syncAudioSessionType();
        this.inputResourceId = null;
        this.adoptSilentSourceFallback();
    }

    markSystemAudioDisabled() {
        this.systemAudioDisabled = true;
        this.systemAudioDefaultGroupId = null;
    }

    /**
     * Evaluate the System Audio guard against the output device actually
     * applied. `defaultGroupId` identifies the current Windows default output.
     */
    async evaluateSystemAudioGuard() {
        let outputs = [];
        try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            outputs = devices.filter(device => device.kind === 'audiooutput');
        } catch (error) {
            console.warn('Failed to enumerate audio outputs for System Audio:', error);
        }
        return {
            ...evaluateSystemAudioOutputGuard(this.currentOutputDeviceId, outputs),
            defaultGroupId: getDefaultOutputGroupId(outputs)
        };
    }

    /**
     * Re-evaluate the guard, then capture. A denied guard records the session
     * disable so later resumes skip the capture, and the default output group
     * is remembered on success so a moved default endpoint can be detected.
     */
    _acquireGuardedSystemAudioStream() {
        return this.evaluateSystemAudioGuard().then(guard => {
            if (!guard.allowed) {
                this.markSystemAudioDisabled();
                const error = new Error(`System Audio input unavailable (${guard.reason})`);
                error.name = 'NotAllowedError';
                throw error;
            }
            return this._acquireSystemAudioStream().then(stream => {
                this.systemAudioDefaultGroupId = guard.defaultGroupId;
                return stream;
            });
        });
    }

    /**
     * Capture the system output through the Electron loopback handler. The
     * main process arms the handler synchronously, so getDisplayMedia must be
     * called on the same stack as prepareCapture().
     */
    _acquireSystemAudioStream() {
        const prepared = window.electronAPI?.systemAudio?.prepareCapture?.();
        if (prepared?.ok !== true) {
            const error = new Error(`System Audio capture is unavailable (${prepared?.error || 'unsupported host'})`);
            error.name = 'NotSupportedError';
            return Promise.reject(error);
        }
        return navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: {
                channelCount: 2,
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false
            }
        }).then(stream => {
            // The loopback request needs a video track; EffeTune does not.
            for (const track of stream.getVideoTracks()) {
                track.stop();
                stream.removeTrack?.(track);
            }
            // The main process keeps the default output muted until this
            // stream's tracks are stopped through _stopStreamTracksOnce.
            window.electronAPI.systemAudio.captureStarted();
            this._mutedSystemAudioStreams.add(stream);
            const tracks = stream.getAudioTracks();
            if (tracks.length === 0 || tracks.some(track => track.readyState !== 'live')) {
                this._stopStreamTracksOnce(stream);
                const error = new Error('System Audio capture has no live audio track');
                error.name = 'NotReadableError';
                throw error;
            }
            return stream;
        });
    }

    /**
     * Initialize audio output
     * @returns {Promise<string>} - Empty string on success, error message on failure
     */
    async initAudioOutput() {
        try {
            this.directOutputMode = false;
            this.audioContextSinkMode = false;
            this.currentOutputDeviceId = null;

            // Create the output gain node up front so every connect path below
            // can route worklet output through it. Starts muted (gain=0); the host
            // ramps to 1 via AudioManager.fadeInOutput() once the full startup
            // pipeline chain (including any pending preset loads) is in place.
            this.outputGainNode = this.contextManager.audioContext.createGain();
            this.outputGainNode.gain.value = 0;

            const preferences = await this._loadAudioPreferences();
            const isElectron = this._isElectronEnvironment();
            const resolvedDeviceId = isElectron ? this.contextManager.resolvedOutputDeviceId : null;
            const requestedOutputDeviceId = resolvedDeviceId || preferences?.outputDeviceId || 'default';
            const context = this.contextManager.audioContext;
            const hasExplicitOutputDevice = requestedOutputDeviceId !== 'default';
            const hasContextSink = typeof context.setSinkId === 'function';
            this.destinationNode = null;
            const elementOnly = !isElectron && !hasContextSink && hasExplicitOutputDevice;
            if (elementOnly) {
                try {
                    await this._initMediaOutput(requestedOutputDeviceId, 2, preferences);
                    return '';
                } catch (error) {
                    console.warn('Audio element output failed:', error);
                    return this._routeToDefaultOutput(preferences, 'selectionOrPlaybackFailed', error?.name);
                }
            }

            this.directOutputMode = true;
            this.currentOutputDeviceId = requestedOutputDeviceId;
            if (hasContextSink && (isElectron || hasExplicitOutputDevice)) {
                try {
                    await this._setSinkIdWithTimeout(context, requestedOutputDeviceId, 3000);
                } catch (error) {
                    console.warn('[audioCtxSink] setSinkId failed:', error);
                    // The desktop keeps the saved device available for reconnect recovery.
                    this.currentOutputDeviceId = 'default';
                    if (!isElectron) this._applyDefaultOutputPreference(preferences);
                    try {
                        await this._setSinkIdWithTimeout(context, 'default', 3000);
                        this._recordOutputFallback(preferences, 'sinkFailed', 'success', { errorName: error.name });
                    } catch (fallbackError) {
                        this._recordOutputFallback(preferences, 'sinkFailed', 'failed', { errorName: fallbackError.name });
                        console.warn('[audioCtxSink] Default output recovery failed:', fallbackError);
                    }
                }
                this.audioContextSinkMode = true;
                this.contextManager.configureOutputDestination?.();
            } else if (hasExplicitOutputDevice) {
                this._recordOutputFallback(preferences, 'selectionUnavailable', 'unknown');
                console.warn('AudioContext output selection is unavailable; using default output.');
                this.currentOutputDeviceId = 'default';
                if (!isElectron) this._applyDefaultOutputPreference(preferences);
            }

            const directChannels = this.currentOutputDeviceId === requestedOutputDeviceId ? context.destination.channelCount : 2;
            if (this._canCheckLinuxMediaOutput() && directChannels < Math.min(this.contextManager.outputChannelCount || 2, 8)) {
                const confirmed = await this._confirmLinuxMediaOutput(requestedOutputDeviceId);
                const mediaWidth = this._linuxMediaOutputWidth(requestedOutputDeviceId, confirmed);
                if (mediaWidth) {
                    const directDevice = this.currentOutputDeviceId;
                    const diagnosticMatch = this.contextManager.diagnosticOutputMatch;
                    try {
                        await this._initMediaOutput(requestedOutputDeviceId, mediaWidth, preferences);
                        this.directOutputMode = false;
                        this.audioContextSinkMode = false;
                    } catch (error) {
                        // The context is ready and retains its original discrete connection path.
                        console.warn('Confirmed Linux media output failed:', error);
                        this._clearMediaOutput();
                        this.currentOutputDeviceId = directDevice;
                        this.contextManager.diagnosticOutputMatch = diagnosticMatch;
                    }
                }
                if (confirmed) this._linuxMediaOutputDevice = {...confirmed.device, capacity: confirmed.capacity};
            }
            if (isElectron) this._startDesktopOutputPoll();
            return '';
        } catch (error) {
            console.error('Audio output initialization error:', error);
            return `Audio Error: ${error.message}`;
        }
    }

    _startDesktopOutputPoll() {
        if (typeof window.electronIntegration?.loadAudioPreferences !== 'function') return;
        const poll = this.startDevicePoll(
            () => window.electronIntegration.loadAudioPreferences(),
            // A stuck macOS CoreAudio sink needs process recovery. Other
            // platforms rebuild without saving preferences or reloading.
            () => {
                if (window.electronAPI?.platform === 'darwin' && window.app?._doMacosRelaunch) {
                    return window.app._doMacosRelaunch();
                }
                return window.audioManager?.reset(null) ?? Promise.resolve();
            },
            false
        );
        if (this._canCheckLinuxMediaOutput()) {
            this._linuxMediaOutputChangeHandler = () => {
                this._invalidateLinuxMediaOutput();
                return poll().catch(error => console.warn('Linux output recheck failed:', error));
            };
            navigator.mediaDevices?.addEventListener?.('devicechange', this._linuxMediaOutputChangeHandler);
        }
    }
    
    /**
     * Connect audio nodes
     * @returns {Promise<string>} - Empty string on success, error message on failure
     */
    async connectAudioNodes({ connectSource = null } = {}) {
        try {
            // Connect source to worklet
            try {
                // Make sure both nodes exist
                if (!this.sourceNode || !this.contextManager.workletNode || !this.outputGainNode) {
                    console.error('Source, worklet, or outputGain node is missing');
                    return `Audio Error: Audio initialization incomplete - missing audio nodes`;
                }

                if (typeof connectSource === 'function') {
                    if (connectSource(this.sourceNode) !== true) {
                        throw new Error('Pipeline source connection failed');
                    }
                } else {
                    this.sourceNode.connect(this.contextManager.workletNode);
                }
                if (this.sourceNode === this.inputSourceNode) this.inputRouteConnected = true;
            } catch (error) {
                console.error('Error connecting source to worklet:', error);
                return `Audio Error: Failed to connect audio nodes: ${error.message}`;
            }

            // Insert outputGainNode between the worklet and the physical sink.
            // gain=0 here keeps the path silent during startup/reset; the host
            // ramps to 1 after the pipeline chain has fully settled.
            try {
                this.contextManager.workletNode.connect(this.outputGainNode);
            } catch (error) {
                console.error('Error connecting worklet to output gain:', error);
                return `Audio Error: Failed to connect output gain: ${error.message}`;
            }

            // Connect outputGainNode to the actual sink based on our mode.
            if (this.destinationNode) {
                try {
                    this.outputGainNode.connect(this.destinationNode);
                } catch (error) {
                    console.error('Error connecting outputGain to destination:', error);
                    return `Audio Error: Failed to connect to audio destination: ${error.message}`;
                }
            } else {
                const defaultOutputError = this._connectOutputGainToDefaultDestination();
                if (defaultOutputError) return defaultOutputError;
            }

            return '';
        } catch (error) {
            console.error('Error connecting audio nodes:', error);
            return `Audio Error: ${error.message}`;
        }
    }
    
    /**
     * Create a fallback silent source node
     * @returns {AudioNode} - The created source node
     */
    createFallbackSilentSource() {
        console.warn('Source node missing, creating fallback silent source');
        const sourceNode = this.ensureSilentSourceFallback();
        return this.adoptSilentSourceFallback(sourceNode) ? sourceNode : null;
    }

    /**
     * Reapply the currently saved output device to the audio element
     * @param {string} deviceId - Output device ID
     * @returns {Promise<boolean>} Success status
     */
    async reapplyOutputDevice(deviceId) {
        // Use a shorter timeout (3 s) for runtime reapply than the 10 s used at init,
        // so that macOS HDMI stuck states fail fast and route to the relaunch fallback
        // instead of leaving the UI unresponsive for 10 s during multi-display flux.
        const RUNTIME_SETSINK_TIMEOUT_MS = 3000;
        const ctx = this.contextManager?.audioContext;
        if (this.audioContextSinkMode && typeof ctx?.setSinkId === 'function') {
            try {
                // setSinkId can hang indefinitely on macOS when HDMI is in a
                // re-re-connect / multi-display flux state — use the timeout wrapper.
                await this._setSinkIdWithTimeout(ctx, deviceId, RUNTIME_SETSINK_TIMEOUT_MS);
                this.contextManager.configureOutputDestination?.();
                this.currentOutputDeviceId = deviceId;
                if (this._canCheckLinuxMediaOutput() && await this._checkLinuxMediaOutput(deviceId) !== true) return false;
                console.log('Reapplied output device (ctx):', deviceId);
                return true;
            } catch (error) {
                console.warn('Failed to reapply output device (ctx):', error);
                return false;
            }
        }
        if (!this.audioElement || typeof this.audioElement.setSinkId !== 'function') {
            return false;
        }
        const element = this.audioElement;
        const mediaChannels = this.destinationNode?.channelCount;
        if (mediaChannels > 2) {
            if (await this._checkLinuxMediaOutput(deviceId, null, true) !== true || !this._isWideMediaOutputReady()) return false;
            if (this._isOutputSuspended()) return true;
            try {
                await element.play();
                return this._isWideMediaOutputReady();
            } catch (error) {
                console.warn('Failed to resume confirmed Linux media output:', error);
                return false;
            }
        }
        try {
            // Same hang risk on the audio-element renderer path — wrap with timeout.
            await this._setSinkIdWithTimeout(this.audioElement, deviceId, RUNTIME_SETSINK_TIMEOUT_MS);
            if (this.audioElement !== element) return false;
            this.currentOutputDeviceId = deviceId;
            if (this.destinationNode && this.destinationNode.stream) {
                this.audioElement.srcObject = this.destinationNode.stream;
            }
            try {
                await this.audioElement.play();
            } catch (e) {
                // Ignore play errors
            }
            console.log('Reapplied output device (el):', deviceId);
            return true;
        } catch (error) {
            console.warn('Failed to reapply output device (el):', error);
            return false;
        }
    }
    
    /**
     * Start periodic polling to verify audio output device is active.
     * Fallback for macOS where HDMI reconnection may not trigger devicechange.
     * @param {Function} getPrefs - async function returning saved preferences
     * @param {Function} onReset  - async function(prefs) for full reinit
     */
    startDevicePoll(getPrefs, onReset, initiallyAbsent = false) {
        this.stopDevicePoll();
        this._pollDeviceWasAbsent = initiallyAbsent;
        const poll = async () => {
            if (!window.electronIntegration?.isElectronEnvironment?.()) return;
            // Skip if a previous poll tick is still running (avoids stacking)
            if (this._pollRunning) return;
            this._pollRunning = true;
            try { await this._pollTick(getPrefs, onReset); } finally { this._pollRunning = false; }
        };
        this._devicePollIntervalId = setInterval(poll, 4000);
        return poll;
    }

    async _pollTick(getPrefs, onReset) {
        // On macOS, skip the poll's recovery actions during the 10 s startup grace
        // (was 30 s — kept in sync with App._doMacosRelaunch's grace window).
        if (window.electronAPI?.platform === 'darwin' && window.app?._appStartTime) {
            const elapsed = Date.now() - window.app._appStartTime;
            if (elapsed < 10000) {
                return;
            }
        }

        let prefs;
        try { prefs = await getPrefs(); } catch (e) {
            console.warn('[_pollTick] Failed to load audio preferences:', e.message);
            return;
        }
        if (!prefs || !prefs.outputDeviceId) return;
        // The saved device belongs to a native driver this renderer is about to reload into.
        if ((prefs.audioDriver ?? 'standard') !== 'standard') return;

        let devices;
        try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (e) {
            console.warn('[_pollTick] Failed to enumerate devices:', e.message);
            return;
        }

        const foundDevice = findPreferredOutputDevice(devices, prefs);
        const foundByLabel = !!foundDevice && foundDevice.deviceId !== prefs.outputDeviceId;

        const wasAbsent = this._pollDeviceWasAbsent;
        this._pollDeviceWasAbsent = !foundDevice;

        // Current sinkId: use AudioContext or audioElement depending on mode
        const ctx = this.contextManager?.audioContext;
        const el = this.audioContextSinkMode ? null : this.audioElement;
        const mediaChannels = el ? this.destinationNode?.channelCount : null;
        const currentSinkId = this.audioContextSinkMode
            ? (ctx?.sinkId ?? 'no-ctx')
            : (el?.sinkId ?? 'no-element');

        const pollMatch = foundDevice ? (foundByLabel ? 'label' : 'id') : 'absent';
        if (pollMatch !== this.diagnosticPollMatch) {
            this.diagnosticPollMatch = pollMatch;
            recordDiagnosticEvent('outputDevicePoll', { result: pollMatch });
        }
        if (!foundDevice) {
            if (mediaChannels > 2 && !this._linuxMediaOutputNeedsRefresh) this._invalidateLinuxMediaOutput();
            return;
        }
        if (!this.audioContextSinkMode && !el && !this._canCheckLinuxMediaOutput()) return;

        const activeDeviceId = foundDevice.deviceId;
        const updatedPrefs = foundByLabel ? { ...prefs, outputDeviceId: activeDeviceId } : prefs;
        const fallbackToDefault = this.audioContextSinkMode && this.currentOutputDeviceId === 'default' && activeDeviceId !== 'default';
        const mediaDevice = this._linuxMediaOutputDevice;
        if (el && this._linuxMediaOutputReapplying === el) return;
        if (!fallbackToDefault && this._canCheckLinuxMediaOutput() && (this._linuxMediaOutputNeedsRefresh || wasAbsent || currentSinkId !== activeDeviceId ||
            mediaDevice?.deviceId !== foundDevice.deviceId || mediaDevice?.label !== foundDevice.label ||
            mediaDevice?.groupId !== foundDevice.groupId)) {
            if (mediaChannels > 2 && !this._linuxMediaOutputNeedsRefresh) this._invalidateLinuxMediaOutput();
            if (this.audioContextSinkMode && currentSinkId === activeDeviceId) this.contextManager.configureOutputDestination?.();
            const result = await this._checkLinuxMediaOutput(activeDeviceId, devices, wasAbsent);
            if (result === null) return;
            if (!result) {
                try {
                    await onReset(updatedPrefs);
                } catch (e) {
                    console.error('[_pollTick] Audio output reset failed:', e);
                }
                return;
            }
        }
        if (this._isOutputSuspended()) {
            // Device checks may update geometry, but must not resume suspended playback.
            return;
        }

        if (mediaChannels > 2) {
            if (this._isWideMediaOutputReady() && (el.paused || el.readyState < 2)) {
                try { await el.play(); } catch (e) {
                    console.warn('[_pollTick] Confirmed Linux media output failed to play:', e.message ?? e);
                    await onReset(updatedPrefs);
                }
            }
            return;
        }


        // Stuck non-'running' AudioContext check.
        // Even when sinkId already matches and the device is present, the underlying
        // CoreAudio renderer can stay in a 'suspended' state after macOS HDMI flux
        // (the user perceives this as audio is dead but UI is alive — the original
        // freeze report).  Recovery: try a quick resume; if it does not bring the
        // ctx back to 'running', defer to onReset (= _doMacosRelaunch on macOS).
        if (this.audioContextSinkMode && ctx && ctx.state !== 'running' && ctx.state !== 'closed') {
            try {
                await this._resumeForDevicePoll(ctx, 3000);
            } catch (e) {
            }
            if (ctx.state !== 'running') {
                try {
                    await onReset(updatedPrefs);
                } catch (e) {
                }
                return;
            }
            return;
        }

        if (fallbackToDefault) {
            // A listed device may still refuse to open. Try the saved sink before
            // considering its geometry; keep the working default output if it rejects.
            if (await this.reapplyOutputDevice(activeDeviceId)) {
                this.contextManager.diagnosticRequestedOutputId = activeDeviceId;
            }
            return;
        }

        if (currentSinkId !== activeDeviceId) {
            // sinkId mismatch or device got a new ID — full reset needed
            if (wasAbsent || foundByLabel) {
                await new Promise(resolve => setTimeout(resolve, 2000));
            }
            try {
                await onReset(updatedPrefs);
            } catch (e) {
                console.error('[_pollTick] onReset failed (sinkId mismatch path):', e.message ?? e);
            }
        } else if (wasAbsent) {
            // sinkId is already correct after reconnect.
            // If the context is already running, the devicechange handler handled
            // the reconnect — don't interfere with another toggle.
            if (this.audioContextSinkMode && ctx?.state === 'running') return;

            // Context is not running — do a light toggle + resume.
            try {
                if (this.audioContextSinkMode && ctx) {
                    await this._setSinkIdWithTimeout(ctx, '');
                    await new Promise(r => setTimeout(r, 1000));
                    await this._setSinkIdWithTimeout(ctx, activeDeviceId);
                    this.contextManager.configureOutputDestination?.();
                    if (this._canCheckLinuxMediaOutput() && await this._checkLinuxMediaOutput(activeDeviceId, devices) !== true) {
                        await onReset(updatedPrefs);
                        return;
                    }
                    await this._resumeForDevicePoll(ctx, 15000).catch(() => {});
                    if (ctx.state === 'running') {
                        await window.audioManager?.rebuildPipeline(false).catch(() => {});
                    }
                } else if (el) {
                    await this._setSinkIdWithTimeout(el, 'default');
                    await new Promise(r => setTimeout(r, 300));
                    await this._setSinkIdWithTimeout(el, activeDeviceId);
                    if (this.destinationNode?.stream) el.srcObject = this.destinationNode.stream;
                    await el.play().catch(() => {});
                }
            } catch (e) {
                console.warn('[_pollTick] toggle+resume failed, falling back to full reset:', e.message ?? e);
                await onReset(updatedPrefs);
            }
        } else if (!this.audioContextSinkMode && el && (el.paused || el.readyState < 2)) {
            try { await el.play(); } catch (e) {
                console.warn('[_pollTick] el.play() failed, falling back to full reset:', e.message ?? e);
                await onReset(prefs);
            }
        }
    }

    async _resumeForDevicePoll(ctx, timeoutMs) {
        const startedAtEpochMs = Date.now();
        let timer;
        try {
            await Promise.race([ctx.resume(), new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
        } finally {
            clearTimeout(timer);
            recordDiagnosticEvent('resume', { trigger: 'devicePoll', startedAtEpochMs, result: ctx.state });
        }
    }

    _setSinkIdWithTimeout(target, sinkId, ms = 10000) {
        if (sinkId && sinkId !== 'default') rememberDiagnosticNames('id', [sinkId]);
        let timerId;
        return Promise.race([
            target.setSinkId(sinkId).then(result => {
                const manager = this.contextManager;
                if (manager && (target === manager.audioContext || target === this.audioElement)) {
                    const stillUsingFallback = manager.diagnosticOutputMatch && manager.diagnosticRequestedOutputId !== 'default' &&
                        (!sinkId || sinkId === 'default');
                    manager.diagnosticOutputMatch = stillUsingFallback ? 'fellBackToDefault' : null;
                }
                recordDiagnosticEvent('outputDeviceApplied', { outputSelection: sinkId && sinkId !== 'default' ? 'explicit' : 'default' });
                return result;
            }).finally(() => clearTimeout(timerId)),
            new Promise((_, reject) => {
                timerId = setTimeout(
                    () => reject(new Error(`setSinkId('${sinkId}') timed out after ${ms}ms`)),
                    ms
                );
            })
        ]);
    }

    /**
     * Run a media acquisition (`acquire` returns the stream promise) with a
     * timeout — on macOS, getUserMedia can hang indefinitely when the audio
     * system is in flux (HDMI re-re-connect, multi-display).  Apply a 5 s
     * timeout so the renderer can fall back to silent-source mode and proceed
     * instead of freezing.
     */
    _acquireStreamWithTimeout(acquire, ms = 5000) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const timerId = setTimeout(() => {
                if (settled) return;
                settled = true;
                const error = new Error(`Audio input acquisition timed out after ${ms}ms`);
                error.name = 'TimeoutError';
                reject(error);
            }, ms);

            // Invoke synchronously so a caller inside a user activation keeps
            // the native request on the activation stack.
            let request;
            try {
                request = Promise.resolve(acquire());
            } catch (error) {
                request = Promise.reject(error);
            }
            request.then(stream => {
                if (settled) {
                    // A media request cannot be cancelled. A result arriving after
                    // the application deadline must never escape with live tracks.
                    this._stopStreamTracksOnce(stream);
                    return;
                }
                settled = true;
                clearTimeout(timerId);
                resolve(stream);
            }, error => {
                if (settled) return;
                settled = true;
                clearTimeout(timerId);
                reject(error);
            });
        });
    }

    /**
     * Release only the canonical microphone resource. Output and player nodes
     * intentionally remain untouched.
     */
    releaseAudioInput({ reason = 'power-policy', disconnect = true } = {}) {
        const before = this.getInputSnapshot();
        this.invalidatePendingInputAcquisition();
        // stream remains a compatibility alias during the migration, so accept
        // it when older callers/tests installed an input without canonical fields.
        const stream = this.inputStream || this.stream;
        const source = this.inputSourceNode;
        const resourcePresent = !!(stream || source) ||
            before.state === 'live' || before.state === 'acquiring';
        if (!resourcePresent) {
            // No assignment happens on this path; the snapshot above already
            // refreshed the state, so this only keeps the session in step.
            this._syncAudioSessionType();
            recordDiagnosticEvent('inputRelease', { result: 'alreadyAbsent' });
            return {
                reason,
                alreadyAbsent: true,
                stoppedTrackCount: 0,
                before,
                after: before
            };
        }
        this.diagnosticFallbackInput = null;
        this._removeInputTrackListeners();
        if (disconnect && source) {
            try { source.disconnect(); } catch { /* already disconnected */ }
        }
        const stoppedTrackCount = this._stopStreamTracksOnce(stream);
        if (this.stream === stream) this.stream = null;
        if (this.sourceNode === source) this.sourceNode = null;
        this.inputStream = null;
        this.inputSourceNode = null;
        this.inputRouteConnected = false;
        this.inputResourceId = null;
        this.inputResourceState = before.state === 'not-configured' ? 'not-configured' : 'released';
        this._syncAudioSessionType();
        this._setInputAvailability('unknown');
        this.inputGeneration++;
        recordDiagnosticEvent('inputRelease', { result: 'released', stoppedTrackCount });
        return {
            reason,
            stoppedTrackCount,
            before,
            after: this.getInputSnapshot()
        };
    }

    /**
     * Reacquire a microphone after an input-only release. The caller is
     * responsible for invoking this from an allowed user-activation path.
     */
    async reacquireAudioInput({ requireVisible = true, timeoutMs = 5000 } = {}) {
        const preferences = await this._loadAudioPreferences();
        return this.beginReacquireAudioInput({ requireVisible, timeoutMs, preferences });
    }

    beginReacquireAudioInput({
        requireVisible = true,
        timeoutMs = 5000,
        preferences = window.audioPreferences || window.electronIntegration?.audioPreferences
    } = {}) {
        const systemAudioSelected = preferences?.inputDeviceId === SYSTEM_AUDIO_INPUT_DEVICE_ID;
        if (preferences?.inputDeviceId === NO_AUDIO_INPUT_DEVICE_ID ||
            (systemAudioSelected && this.systemAudioDisabled)) {
            this.invalidatePendingInputAcquisition();
            this.inputResourceState = 'not-configured';
            this._syncAudioSessionType();
            this._setInputAvailability('unknown');
            return Promise.resolve(this.getInputSnapshot());
        }
        if (requireVisible && typeof document !== 'undefined' && document.hidden) {
            const error = new Error('Audio input cannot be acquired while the page is hidden');
            error.name = 'NotAllowedError';
            return Promise.reject(error);
        }
        let acquisitionKey;
        let acquire;
        if (systemAudioSelected) {
            acquisitionKey = SYSTEM_AUDIO_INPUT_DEVICE_ID;
            acquire = () => this._acquireGuardedSystemAudioStream();
        } else {
            const audio = {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false
            };
            if (!this.iosHost && preferences?.inputDeviceId) audio.deviceId = { exact: preferences.inputDeviceId };
            acquisitionKey = this.iosHost ? preferences?.inputDeviceId || 'default' : JSON.stringify(audio);
            acquire = () => this._getMicrophone(audio, preferences?.inputDeviceId, acquisitionGeneration);
        }
        if (this._pendingInputAcquisition?.key === acquisitionKey) {
            return this._pendingInputAcquisition.promise;
        }
        if (this._pendingInputAcquisition) this.invalidatePendingInputAcquisition();
        const acquisitionGeneration = ++this._inputAcquisitionGeneration;
        this.inputResourceState = 'acquiring';
        // Synchronous property write, so the capture-compatible session type is
        // in place before the media request below without leaving the activation stack.
        this._syncAudioSessionType();
        this._setInputAvailability('unknown');
        // Start the media request before returning so a caller in a trusted
        // event can keep the native request inside the activation stack.
        const promise = this._acquireStreamWithTimeout(acquire, timeoutMs).then(privateStream => {
            if (acquisitionGeneration !== this._inputAcquisitionGeneration) {
                this._stopStreamTracksOnce(privateStream);
                throw this._createStaleInputAcquisitionError();
            }
            this._adoptInputStream(privateStream, { adoptPipelineSource: false });
            this.diagnosticFallbackInput = null;
            return this.getInputSnapshot();
        }).catch(error => {
            recordDiagnosticEvent('inputAcquisition', { result: 'failed', errorName: error?.name });
            if (acquisitionGeneration === this._inputAcquisitionGeneration) {
                this.inputResourceState = error?.name === 'NotAllowedError' ||
                    error?.name === 'PermissionDeniedError' ? 'denied' : 'error';
                this._syncAudioSessionType();
                this._setInputAvailability('unknown');
            }
            throw error;
        }).finally(() => {
            if (this._pendingInputAcquisition?.generation === acquisitionGeneration) {
                this._pendingInputAcquisition = null;
            }
        });
        this._pendingInputAcquisition = {
            generation: acquisitionGeneration,
            key: acquisitionKey,
            promise
        };
        return promise;
    }

    pauseOutputBridge() {
        if (!this.audioElement || this.audioElement.paused) return false;
        this.audioElement.pause();
        return true;
    }

    playOutputBridgeForGesture() {
        if (this.destinationNode?.channelCount > 2 && !this._isWideMediaOutputReady()) return Promise.resolve(false);
        if (!this.audioElement || !this.audioElement.paused) return Promise.resolve(true);
        const playResult = this.audioElement.play();
        return Promise.resolve(playResult).then(() => true);
    }

    /**
     * Stop periodic device polling
     */
    stopDevicePoll() {
        if (this._linuxMediaOutputChangeHandler) {
            navigator.mediaDevices?.removeEventListener?.('devicechange', this._linuxMediaOutputChangeHandler);
            this._linuxMediaOutputChangeHandler = null;
        }
        this._linuxMediaOutputNeedsRefresh = false;
        this._linuxMediaOutputRevision++;
        this._linuxMediaOutputReapplying = null;
        if (this._devicePollIntervalId !== null) {
            clearInterval(this._devicePollIntervalId);
            this._devicePollIntervalId = null;
        }
        this._pollRunning = false;
    }

    /**
     * Clean up audio input and output
     */
    cleanupAudio({ releaseInput = true } = {}) {
        // Stop polling before teardown to prevent race conditions
        this.stopDevicePoll();

        // Reset output modes so next initAudioOutput() re-evaluates them
        this.directOutputMode = false;
        this.audioContextSinkMode = false;

        // Stop audio element if it exists
        this._clearMediaOutput();
        
        // Disconnect output gain node (which now sits between worklet and the
        // physical destination). Disconnecting it implicitly unhooks the path
        // to audioContext.destination / destinationNode.
        if (this.outputGainNode) {
            try {
                this.outputGainNode.disconnect();
            } catch (error) {
                console.warn('Error disconnecting output gain node:', error);
            }
            this.outputGainNode = null;
        }

        // Stop canonical input without affecting already-cleared output fields.
        if (releaseInput) this.releaseAudioInput({ reason: 'full-cleanup', disconnect: true });

        if (this.silentInputBufferSource) {
            try { this.silentInputBufferSource.stop(); } catch { /* already stopped */ }
            try { this.silentInputBufferSource.disconnect(); } catch { /* already disconnected */ }
            this.silentInputBufferSource = null;
        }
        if (this.silentInputGainNode) {
            try { this.silentInputGainNode.disconnect(); } catch { /* already disconnected */ }
            this.silentInputGainNode = null;
        }

        // Clear nodes
        this.sourceNode = null;
        this.destinationNode = null;
        this.defaultDestinationConnection = null;
    }
}
