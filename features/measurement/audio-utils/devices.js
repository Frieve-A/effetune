/**
 * Audio device management functions
 */

/**
 * Get available audio input and output devices
 * @param {AudioUtils} audioUtils - AudioUtils instance 
 * @returns {Promise<Object>} - Object with inputs and outputs arrays
 */
import { isAndroidHost, getAndroidBridge } from '../../../js/android/bridge.js';
import { isIOSHost } from '../../../js/ios/bridge.js';
import { forwardAbort } from '../../../js/utils/forward-abort.js';
import { androidInputChannel } from '../../../js/android/measurement.js';
import { nativeMeasurementDevice, nativeMeasurementInputIndices } from './native-measurement.js';
import i18n from '../i18n.js';

async function enumerateDevices() {
    if (this.nativeMeasurement) {
        this.devices = await this.nativeMeasurement.listDevices();
        return this.devices;
    }
    if (isAndroidHost()) {
        this.devices = await getAndroidBridge().request('audio.devices');
        this.devices.inputs = this.devices.inputs.filter(device => Number(device.id) >= 0);
        return this.devices;
    }
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        
        this.devices.inputs = devices
            .filter(device => device.kind === 'audioinput')
            .map(device => ({
                id: device.deviceId,
                label: device.label || `Microphone ${this.devices.inputs.length + 1}`
            }));
            
        this.devices.outputs = devices
            .filter(device => device.kind === 'audiooutput')
            .map(device => ({
                id: device.deviceId,
                label: device.label || `Speaker ${this.devices.outputs.length + 1}`
            }));
            
        return this.devices;
    } catch (error) {
        console.error('Error enumerating audio devices:', error);
        throw error;
    }
}

async function refreshNativeInputLevel() {
    if (this.nativeLevelPending || !this.microphone) return;
    const microphone = this.microphone;
    this.nativeLevelPending = true;
    try {
        const inputPeak = await this.nativeMeasurement.takeInputPeak();
        if (this.microphone === microphone) this.currentInputLevel = inputPeak > 0 ? 20 * Math.log10(inputPeak) : -100;
    } catch (error) {
        console.warn('Native measurement input level was unavailable:', error);
    } finally {
        this.nativeLevelPending = false;
    }
}

// Browsers cannot dismiss a pending permission prompt. Release any stream it grants after cancellation.
function requestMicrophoneStream(constraints, signal) {
    const acquisition = navigator.mediaDevices.getUserMedia(constraints);
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        acquisition.then(stream => {
            signal.removeEventListener('abort', abort);
            if (signal.aborted) stream.getTracks().forEach(track => track.stop());
            else resolve(stream);
        }, error => {
            signal.removeEventListener('abort', abort);
            reject(error);
        });
    });
}

/**
 * Start microphone input
 * @param {string} deviceId - The input device ID, or null for default
 * @param {string} channel - The input channel to use ('left', 'right', 'both')
 */
async function startMicrophoneInput(deviceId = null, channel = 'left',
    { signal: ownerSignal, outputDeviceId, outputChannelCount } = {}) {
    ownerSignal?.throwIfAborted();
    const android = isAndroidHost();
    const ios = isIOSHost();
    const previousNativeClose = this.nativeMeasurement ? this.stopMicrophoneInput() : null;
    if (android) this.microphoneRequest?.abort();
    else if (!this.nativeMeasurement) this.stopMicrophoneInput();
    const request = new AbortController();
    this.microphoneRequest = request;
    const signal = request.signal;
    if (ownerSignal) signal.addEventListener('abort', forwardAbort(ownerSignal, request), { once: true });
    const useRightChannel = channel === 'right' || channel === 1;
    try {
        if (this.nativeMeasurement) {
            await previousNativeClose;
            signal.throwIfAborted();
            const input = nativeMeasurementDevice(this.devices.inputs, deviceId);
            const output = nativeMeasurementDevice(this.devices.outputs, outputDeviceId);
            if (!input?.channels || !output?.channels) throw new Error(i18n.t('error:measurementDevicesUnavailable'));
            const inputChannelIndices = nativeMeasurementInputIndices(channel, input.channels);
            const session = await this.nativeMeasurement.open({ sampleRate: this.audioContext.sampleRate,
                inputDeviceId: input.id, outputDeviceId: output.id, inputChannelIndices,
                outputChannels: Math.min(outputChannelCount ?? output.channels, output.channels, 16) }, signal);
            signal.throwIfAborted();
            this.microphone = { native: true };
            this.selectedInputChannel = channel;
            console.debug('Native measurement device format:', session);
            return true;
        }
        if (android) {
            const nativeDeviceId = deviceId ? Number(deviceId) : 0;
            if (!Number.isInteger(nativeDeviceId) || nativeDeviceId < 0) {
                throw new Error('Choose a microphone for this measurement.');
            }
            const bridge = getAndroidBridge();
            // Release can post the corresponding native stop even while acquisition is pending.
            this.microphone = { native: true };
            // The measurement input feeds only the level meter and capture, never playback.
            await bridge.request('measurement.input', { deviceId: nativeDeviceId,
                outputDeviceId: !outputDeviceId || outputDeviceId === 'default' ? 0 : Number(outputDeviceId),
                outputChannelCount,
                inputChannel: androidInputChannel(channel), sampleRate: this.audioContext.sampleRate });
            signal.throwIfAborted();
            const devices = await bridge.request('audio.devices');
            signal.throwIfAborted();
            this.nativeInputUnprocessed = devices.unprocessed === true;
            this.selectedInputChannel = channel;
            return;
        }

        // Make sure audio context exists and is running
        if (!this.audioContext) {
            await this.initialize();
        } else if (this.audioContext.state !== 'running') {
            await this.ensureAudioContextRunning();
        }
        signal.throwIfAborted();

        // Get microphone stream
        const constraints = {
            audio: {
                deviceId: deviceId ? { exact: deviceId } : undefined,
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                ...(useRightChannel ? { channelCount: { min: 2 } } : {})
            }
        };
        
        const stream = await requestMicrophoneStream(constraints, signal);
        if (signal.aborted) {
            stream.getTracks().forEach(track => track.stop());
            signal.throwIfAborted();
        }
        this.inputStream = stream;
        
        // Log track information
        const tracks = stream.getAudioTracks();
        
        if (tracks.length === 0) {
            throw new Error('Could not get microphone audio track');
        }
        
        // Create source from stream
        const micSource = this.audioContext.createMediaStreamSource(stream);
        const actualChannelCount = tracks[0].getSettings?.().channelCount ??
            micSource.channelCount;
        if (useRightChannel && (!Number.isFinite(actualChannelCount) || actualChannelCount < 2)) {
            throw new Error(
                'The selected input device does not provide a right channel. Choose a stereo input device or select Left.'
            );
        }
        this.microphone = micSource;
        
        if (!this.microphone) {
            throw new Error('Failed to create microphone source');
        }
        
        // Store the selected input channel
        this.selectedInputChannel = channel;
        
        // Create channel splitter to handle specific channels
        this.channelSplitter = this.audioContext.createChannelSplitter(2);
        this.microphone.connect(this.channelSplitter);
        
        // Create a gain node to route only the selected channel
        this.channelGain = this.audioContext.createGain();
        this.channelGain.channelCount = 1;
        this.channelGain.channelCountMode = 'explicit';
        this.channelGain.channelInterpretation = 'discrete';
        
        // Connect based on channel selection
        if (channel === 'left' || channel === 0) {
            // Route only left channel
            this.channelSplitter.connect(this.channelGain, 0);
        } else if (channel === 'right' || channel === 1) {
            // Route only right channel
            this.channelSplitter.connect(this.channelGain, 1);
        } else {
            // Both channels (mix to mono)
            if (actualChannelCount === 1) {
                this.channelSplitter.connect(this.channelGain, 0);
            } else {
                const leftGain = this.audioContext.createGain();
                const rightGain = this.audioContext.createGain();
                leftGain.gain.value = 0.5;
                rightGain.gain.value = 0.5;
                this.channelSplitter.connect(leftGain, 0);
                this.channelSplitter.connect(rightGain, 1);
                leftGain.connect(this.channelGain);
                rightGain.connect(this.channelGain);
            }
        }
        
        // Connect to analyzer
        this.channelGain.connect(this.analyzer);
        
        // Setup level meter with AudioWorklet
        try {
            const levelMeterNode = await this.createLevelMeterWorkletNode();
            signal.throwIfAborted();
            this.levelMeterNode = levelMeterNode;
            
            // Handle level meter messages
            this.levelMeterNode.port.onmessage = (event) => {
                if (!signal.aborted && event.data.level !== undefined) {
                    this.currentInputLevel = event.data.level;
                }
            };
            
            // Connect channel gain to level meter node
            this.channelGain.connect(this.levelMeterNode);
            
            // Connect to output (necessary for AudioWorkletNode to process)
            this.levelMeterNode.connect(this.audioContext.destination);
        } catch (error) {
            signal.throwIfAborted();
            console.error('Failed to create level meter worklet:', error);
            throw new Error(`Failed to create level meter: ${error.message}`);
        }
        
        return true;
    } catch (error) {
        if (signal.aborted && this.microphoneRequest === request) this.stopMicrophoneInput();
        signal.throwIfAborted();
        console.error('Error starting microphone input:', error);

        // Ensure microphone resources are cleaned up on error
        this.stopMicrophoneInput();
        
        // If there's a permissions error, provide a more user-friendly message
        if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
            if (ios) throw new Error(i18n.t('error:iosMicrophoneAccess'));
            throw new Error('Microphone access is not allowed. Please allow microphone access in your browser settings.');
        }
        if (useRightChannel && error.name === 'OverconstrainedError') {
            throw new Error(
                'The selected input device does not provide a right channel. Choose a stereo input device or select Left.'
            );
        }
        
        throw error;
    }
}

/**
 * Stop microphone input
 */
function stopMicrophoneInput() {
    this.microphoneRequest?.abort();
    this.microphoneRequest = null;
    if (this.nativeMeasurement) {
        this.microphone = null;
        this.currentInputLevel = -100;
        return this.nativeMeasurement.close().catch(error => console.warn('Native measurement device release failed:', error));
    }
    if (isAndroidHost()) {
        if (this.microphone?.native) {
            this.microphone = null;
            return getAndroidBridge().request('measurement.input', { deviceId: -1 }).catch(error => console.warn('Android input release failed:', error));
        }
        return;
    }
    // Disconnect microphone
    if (this.microphone) {
        try {
            this.microphone.disconnect();
        } catch (e) {
            // Ignore disconnection errors
            console.warn('Error disconnecting microphone:', e);
        }
        this.microphone = null;
    }
    
    // Disconnect channel splitter
    if (this.channelSplitter) {
        try {
            this.channelSplitter.disconnect();
        } catch (e) {
            // Ignore disconnection errors
            console.warn('Error disconnecting channel splitter:', e);
        }
        this.channelSplitter = null;
    }
    
    // Disconnect channel gain
    if (this.channelGain) {
        try {
            this.channelGain.disconnect();
        } catch (e) {
            // Ignore disconnection errors
            console.warn('Error disconnecting channel gain:', e);
        }
        this.channelGain = null;
    }
    
    // Disconnect level meter node
    if (this.levelMeterNode) {
        try {
            // Send stop message to the AudioWorklet if it's a worklet node
            if (this.levelMeterNode.port && this.levelMeterNode.port.postMessage) {
                try {
                    this.levelMeterNode.port.postMessage({ message: 'stop' });
                } catch (e) {
                    console.warn('Error sending stop message to level meter worklet:', e);
                }
            }
            this.levelMeterNode.disconnect();
        } catch (e) {
            // Ignore disconnection errors
            console.warn('Error disconnecting level meter node:', e);
        }
        this.levelMeterNode = null;
    }
    
    // Stop all tracks in the input stream
    if (this.inputStream) {
        try {
            this.inputStream.getTracks().forEach(track => track.stop());
        } catch (e) {
            console.warn('Error stopping media tracks:', e);
        }
        this.inputStream = null;
    }
    
    // Reset current input level
    this.currentInputLevel = -100;
    
    return true;
}

/**
 * Create an AudioWorkletNode for level meter
 * @returns {Promise<AudioWorkletNode>} AudioWorkletNode for level meter
 */
async function createLevelMeterWorkletNode() {
    // Ensure AudioContext is running
    if (!this.audioContext) {
        throw new Error('AudioContext is not initialized');
    }
    
    // Make sure AudioContext is in the running state
    await this.ensureAudioContextRunning();
    
    if (!this.audioWorkletSupported) {
        throw new Error('AudioWorklet is not supported in this browser');
    }
    
    try {
        // Check if AudioWorklet module is loaded
        if (!this.audioContext.audioWorklet) {
            throw new Error('AudioWorklet not available in this AudioContext');
        }
        
        // Create level meter AudioWorkletNode
        const levelMeterNode = new AudioWorkletNode(this.audioContext, 'level-meter-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
            channelCountMode: 'explicit',
            channelInterpretation: 'discrete'
        });
        
        return levelMeterNode;
    } catch (error) {
        throw new Error(`Failed to create level meter worklet: ${error.message}`);
    }
}

/**
 * Create an AudioWorkletNode for recording
 * @returns {Promise<AudioWorkletNode>} Created AudioWorkletNode
 */
async function createRecorderWorkletNode() {
    // Ensure AudioContext is running
    if (!this.audioContext) {
        throw new Error('AudioContext is not initialized');
    }
    
    // Make sure AudioContext is in the running state
    await this.ensureAudioContextRunning();
    
    if (!this.audioWorkletSupported) {
        throw new Error('AudioWorklet is not supported in this browser');
    }
    
    try {
        // Check if AudioWorklet module is loaded
        if (!this.audioContext.audioWorklet) {
            throw new Error('AudioWorklet not available in this AudioContext');
        }
        
        // Create recorder AudioWorkletNode
        const recorderNode = new AudioWorkletNode(this.audioContext, 'recorder-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
            channelCountMode: 'explicit',
            channelInterpretation: 'discrete'
        });
        
        // Verify the node was created successfully
        if (!recorderNode) {
            throw new Error('Failed to create recorder node');
        }
        
        return recorderNode;
    } catch (error) {
        throw new Error(`Failed to create recorder node: ${error.message}`);
    }
}

export {
    enumerateDevices,
    startMicrophoneInput,
    refreshNativeInputLevel,
    stopMicrophoneInput,
    createLevelMeterWorkletNode,
    createRecorderWorkletNode
};
