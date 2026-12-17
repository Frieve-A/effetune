const MULTI_CHANNEL_LEVELS_FRAME = 10;
const MULTI_CHANNEL_LEVELS_VERSION = 1;
const MULTI_CHANNEL_LEVELS_HEADER_BYTES = 4;
const MULTI_CHANNEL_LEVELS_RECORD_BYTES = 8;

class MultiChannelPanelPlugin extends PluginBase {
    constructor() {
        super('MultiChannel Panel', 'Control panel for multiple channels');

        // Maximum number of channels
        this.MAX_CHANNELS = 16;

        // Initialize channel parameters with defaults
        this.m = Array(this.MAX_CHANNELS).fill(false); // m1-m16: Mute for each channel
        this.s = Array(this.MAX_CHANNELS).fill(false); // s1-s16: Solo for each channel
        this.p = Array(this.MAX_CHANNELS).fill(false); // p1-p16: Invert polarity independently of links
        this.v = Array(this.MAX_CHANNELS).fill(0.0);   // v1-v16: Volume for each channel (-20 to +10 dB)
        this.d = Array(this.MAX_CHANNELS).fill(0.0);   // d1-d16: Delay for each channel (0-30ms)
        this.l = Array(this.MAX_CHANNELS - 1).fill(false); // l1-l15: Link to next channel

        // Initialize level measurement arrays
        this.levels = Array(this.MAX_CHANNELS).fill(-96);
        this.peakLevels = Array(this.MAX_CHANNELS).fill(-96);
        this.peakHoldTimes = Array(this.MAX_CHANNELS).fill(0);

        // Constants for level meter
        this.PEAK_HOLD_TIME = 1.0; // seconds
        this.FALL_RATE = 20; // dB per second
        this.lastProcessTime = performance.now() / 1000;
        this.animationFrameId = null;
        this.isVisible = true;
        this._dspTelemetryHub = null;
        this._dspTelemetryTapId = null;
        this._dspTelemetryUnsubscribe = null;
        this._boundDspMultiChannelLevelsTelemetry = frame =>
            this.handleDspMultiChannelLevelsTelemetry(frame);

        // Register processor function that measures audio levels over 1/30 second window
        this.registerProcessor(`
            // This function processes audio data for multiple channels.
            // It applies mute, solo, polarity, volume, and delay, and calculates peak levels for metering.

            // If the plugin is disabled, pass through the input data without modification.
            if (!parameters.enabled) return data;

            // Retrieve essential parameters for processing.
            const inputBufferChannelCount = parameters.channelCount; // Number of channels in the input buffer.
            const numChannelsToProcess = inputBufferChannelCount > 16 ? 16 : inputBufferChannelCount; // Process at most 16 channels.
            const blockSize = parameters.blockSize;       // The number of samples in each block per channel.
            const sampleRate = parameters.sampleRate;     // The sample rate of the audio context.
            const peakWindowBins = 32;
            const desiredFramesPerPeakBin = sampleRate / 30 / peakWindowBins;
            const framesPerPeakBin = desiredFramesPerPeakBin > 1 ?
                Math.ceil(desiredFramesPerPeakBin) : 1;

            // Get parameter arrays holding the current state for each channel.
            const muteStates = parameters.m;     // Array of mute states (boolean).
            const soloStates = parameters.s;     // Array of solo states (boolean).
            const phaseStates = parameters.p;    // Array of polarity inversion states (boolean).
            const volumeLevelsDB = parameters.v; // Array of volume levels in dB.
            const delayTimesMs = parameters.d;   // Array of delay times in milliseconds.

            // Initialize or re-initialize delay buffers if necessary.
            // This occurs if buffers don't exist, channel count changes, or the sample rate changes.
            if (!context.delayBuffers ||
                context.delayBuffers.length !== numChannelsToProcess ||
                context.delaySampleRate !== sampleRate) {
                const maxDelayMilliseconds = 30; // Maximum configurable delay.
                // Calculate buffer size based on max delay and sample rate.
                const calculatedMaxDelaySamples = Math.ceil(sampleRate * maxDelayMilliseconds * 0.001);
                const maxDelaySamples = calculatedMaxDelaySamples < 1 ? 1 : calculatedMaxDelaySamples;
                
                context.delayBuffers = Array.from({ length: numChannelsToProcess }, () => new Float32Array(maxDelaySamples));
                context.delayWriteIndices = Array.from({ length: numChannelsToProcess }, () => 0); // Stores the current write position for each delay buffer.
                context.delaySampleRate = sampleRate;
                context.currentGains = new Float64Array(numChannelsToProcess);
                context.targetGains = new Float64Array(numChannelsToProcess);
                context.gainSteps = new Float64Array(numChannelsToProcess);
                context.currentDelays = new Float64Array(numChannelsToProcess);
                context.targetDelays = new Float64Array(numChannelsToProcess);
                context.delaySteps = new Float64Array(numChannelsToProcess);
                context.controlRampRemaining = new Uint32Array(numChannelsToProcess);
                context.controlsInitialized = new Uint8Array(numChannelsToProcess);
            }

            // Fixed time bins preserve the peak window across irregular host block sizes.
            if (!context.peakTrackingInitialized ||
                context.peakBuffers.length !== numChannelsToProcess ||
                context.peakSampleRate !== sampleRate) {
                context.peakBuffers = new Array(numChannelsToProcess)
                    .fill()
                    .map(() => new Float32Array(peakWindowBins));
                context.windowPeaks = new Float32Array(numChannelsToProcess);
                context.currentPeakBin = 0;
                context.currentPeakBinFrames = 0;
                context.framesPerPeakBin = framesPerPeakBin;
                context.peakSampleRate = sampleRate;
                context.peakTrackingInitialized = true;
            }

            // Determine if any channel is currently soloed.
            // This impacts muting logic: if a channel is soloed, all non-soloed channels are muted.
            let isAnyChannelSoloed = false;
            for (let ch = 0; ch < numChannelsToProcess; ch++) {
                if (soloStates[ch]) {
                    isAnyChannelSoloed = true;
                    break;
                }
            }

            // Allocate peak value storage when channel count or block size changes.
            if (!context.currentBlockPeakValues ||
                context.currentBlockPeakValues.length !== numChannelsToProcess ||
                context.currentBlockPeakValuesBlockSize !== blockSize) {
                context.currentBlockPeakValues = new Float32Array(numChannelsToProcess);
                context.currentBlockPeakValuesBlockSize = blockSize;
            }
            const currentBlockPeakValues = context.currentBlockPeakValues;

            // --- Main processing loop for each channel ---
            for (let ch = 0; ch < numChannelsToProcess; ch++) {
                const channelAudioOffset = ch * blockSize; // Offset to the start of the current channel's data in the 'data' array.

                // Get parameters for the current channel.
                const isChannelMuteActive = muteStates[ch];
                const isChannelSoloActive = soloStates[ch];
                const channelVolumeDB = volumeLevelsDB[ch] ?? 0;
                const channelDelayTimeMs = delayTimesMs[ch] ?? 0;

                const gain = Math.pow(10, Math.fround(channelVolumeDB) / 20);
                const targetGain = phaseStates?.[ch] ? -gain : gain;

                // Access the delay buffer and its properties for the current channel.
                const delayBuffer = context.delayBuffers[ch];
                let writeIndex = context.delayWriteIndices[ch];
                const delayBufferLength = delayBuffer.length; // Cache for performance.
                const peakBuffer = context.peakBuffers[ch];
                let peakBin = context.currentPeakBin;
                let peakBinFrames = context.currentPeakBinFrames;
                let windowPeak = context.windowPeaks[ch];

                let targetDelay = Math.fround(channelDelayTimeMs) * sampleRate * 0.001;
                targetDelay = targetDelay < 0 ? 0 : (targetDelay > delayBufferLength ? delayBufferLength : targetDelay);
                const rampFrames = Math.max(1, Math.ceil(sampleRate * 0.005));
                if (!context.controlsInitialized[ch]) {
                    context.currentGains[ch] = context.targetGains[ch] = targetGain;
                    context.currentDelays[ch] = context.targetDelays[ch] = targetDelay;
                    context.controlsInitialized[ch] = 1;
                } else if (context.targetGains[ch] !== targetGain || context.targetDelays[ch] !== targetDelay) {
                    context.targetGains[ch] = targetGain;
                    context.targetDelays[ch] = targetDelay;
                    context.gainSteps[ch] = (targetGain - context.currentGains[ch]) / rampFrames;
                    context.delaySteps[ch] = (targetDelay - context.currentDelays[ch]) / rampFrames;
                    context.controlRampRemaining[ch] = rampFrames;
                }

                // Determine if the current channel should be effectively muted based on solo and mute states.
                const shouldEffectivelyMute = (isAnyChannelSoloed && !isChannelSoloActive) || (!isAnyChannelSoloed && isChannelMuteActive);

                // --- Sample processing loop for the current channel ---
                for (let i = 0; i < blockSize; i++) {
                    if (peakBinFrames >= context.framesPerPeakBin) {
                        peakBin = (peakBin + 1) % peakWindowBins;
                        peakBinFrames = 0;
                        const outgoingPeak = peakBuffer[peakBin];
                        peakBuffer[peakBin] = 0;
                        if (outgoingPeak === windowPeak) {
                            windowPeak = 0;
                            for (let bin = 0; bin < peakWindowBins; bin++) {
                                if (peakBuffer[bin] > windowPeak) windowPeak = peakBuffer[bin];
                            }
                        }
                    }
                    if (context.controlRampRemaining[ch] > 0) {
                        context.currentGains[ch] += context.gainSteps[ch];
                        context.currentDelays[ch] += context.delaySteps[ch];
                        if (--context.controlRampRemaining[ch] === 0) {
                            context.currentGains[ch] = context.targetGains[ch];
                            context.currentDelays[ch] = context.targetDelays[ch];
                        }
                    }
                    const sampleIndex = channelAudioOffset + i;
                    const currentInputSample = data[sampleIndex];
                    const absInputSample = Math.abs(currentInputSample);
                    if (absInputSample > peakBuffer[peakBin]) {
                        peakBuffer[peakBin] = absInputSample;
                        if (peakBuffer[peakBin] > windowPeak) windowPeak = peakBuffer[peakBin];
                    }
                    ++peakBinFrames;
                    const processed = shouldEffectivelyMute ? 0 : currentInputSample * context.currentGains[ch];
                    const delay = context.currentDelays[ch];
                    const lower = Math.floor(delay);
                    const fraction = delay - lower;
                    const newer = lower === 0 ? processed :
                        delayBuffer[(writeIndex + delayBufferLength - lower) % delayBufferLength];
                    const older = fraction === 0 || lower >= delayBufferLength ? newer :
                        delayBuffer[(writeIndex + delayBufferLength - lower - 1) % delayBufferLength];
                    data[sampleIndex] = newer + (older - newer) * fraction;
                    delayBuffer[writeIndex] = processed;
                    writeIndex = (writeIndex + 1) % delayBufferLength;
                }

                // Store the updated write index for the next processing block.
                context.delayWriteIndices[ch] = writeIndex;
                context.windowPeaks[ch] = windowPeak;
                // Store the window peak value (pre-gain, pre-mute absolute peak) for this channel.
                // The main thread will use this along with the 'muted' status for meter display.
                currentBlockPeakValues[ch] = windowPeak;
            }

            let remainingPeakFrames = blockSize;
            while (remainingPeakFrames > 0) {
                if (context.currentPeakBinFrames >= context.framesPerPeakBin) {
                    context.currentPeakBin = (context.currentPeakBin + 1) % peakWindowBins;
                    context.currentPeakBinFrames = 0;
                }
                const availablePeakFrames =
                    context.framesPerPeakBin - context.currentPeakBinFrames;
                const peakSegmentFrames = remainingPeakFrames < availablePeakFrames ?
                    remainingPeakFrames : availablePeakFrames;
                context.currentPeakBinFrames += peakSegmentFrames;
                remainingPeakFrames -= peakSegmentFrames;
            }

            // Prepare measurement data to be sent to the main thread for UI updates.
            const channelMeasurements = new Array(numChannelsToProcess);
            for (let ch = 0; ch < numChannelsToProcess; ch++) {
                const isChannelEffectivelyMuted = (isAnyChannelSoloed && !soloStates[ch]) || (!isAnyChannelSoloed && muteStates[ch]);
                channelMeasurements[ch] = {
                    peak: currentBlockPeakValues[ch], // Raw peak of the input signal for this block.
                    muted: isChannelEffectivelyMuted  // Effective mute state for this channel.
                };
            }

            // Attach measurements to the output data.
            // The original code included 'time: time', but 'time' is not defined in this scope.
            // If timing information is needed, 'currentTime' (from AudioWorkletGlobalScope) should be used.
            data.measurements = {
                channels: channelMeasurements
            };

            return data; // Return the processed audio data.
        `);
    }

    // Get current parameters
    _hasExtendedParameters() {
        return [this.m, this.s, this.p, this.v, this.d].some(values => values.slice(8).some(Boolean)) ||
            this.l.slice(7).some(Boolean);
    }

    _updateChannelVisibility() {
        if (!this.channelContainers) return;
        const expanded = this.getChannelCountForUI() > 8 ||
            (this._actualChannelCount || 0) > 8 || this._hasExtendedParameters();
        for (let channel = 8; channel < this.channelContainers.length; channel++) {
            this.channelContainers[channel].hidden = !expanded;
        }
        if (this.linkButtons?.[7]) this.linkButtons[7].hidden = !expanded;
    }

    getParameters() {
        this.ensureDspTelemetrySubscription();
        const channels = this._hasExtendedParameters() ? 16 : 8;
        return {
            type: this.constructor.name,
            m: this.m.slice(0, channels),      // Mute states
            s: this.s.slice(0, channels),      // Solo states
            p: this.p.slice(0, channels),      // Polarity inversion states
            v: this.v.slice(0, channels),      // Volume values
            d: this.d.slice(0, channels),      // Delay values
            l: this.l.slice(0, channels - 1),      // Link states
            enabled: this.enabled
        };
    }

    // Preserve the original preset format when no channel is inverted.
    getSerializableParameters() {
        const params = super.getSerializableParameters();
        if (!params.p.some(Boolean)) delete params.p;
        return params;
    }

    setSerializedParameters(params) {
        super.setSerializedParameters({ p: [], ...params });
    }

    setParameters(params) {
        // Aggregate arrays replace the whole field; omitted upper entries are defaults.
        // Scalar edits and absent fields retain their existing state.
        for (const key of ['m', 's', 'p', 'v', 'd', 'l']) {
            if (Array.isArray(params[key])) {
                const length = key === 'l' ? this.MAX_CHANNELS - 1 : this.MAX_CHANNELS;
                this[key] = Array(length).fill(key === 'v' || key === 'd' ? 0 : false);
            }
        }

        // Update channel settings
        for (let i = 0; i < this.MAX_CHANNELS; i++) {
            const muteParam = params[`m${i + 1}`] !== undefined ? params[`m${i + 1}`] : params.m?.[i];
            if (muteParam !== undefined) {
                this.m[i] = !!muteParam; // Convert to boolean
            }

            const soloParam = params[`s${i + 1}`] !== undefined ? params[`s${i + 1}`] : params.s?.[i];
            if (soloParam !== undefined) {
                this.s[i] = !!soloParam; // Convert to boolean
            }

            const phaseParam = params[`p${i + 1}`] ?? params.p?.[i];
            if (phaseParam !== undefined) {
                this.p[i] = !!phaseParam;
            }

            const volParam = params[`v${i + 1}`] !== undefined ? params[`v${i + 1}`] : params.v?.[i];
            if (volParam !== undefined) {
                const value = this.clampVolume(volParam);
                if (value !== null) {
                    this.v[i] = value;
                }
            }

            const delayParam = params[`d${i + 1}`] !== undefined ? params[`d${i + 1}`] : params.d?.[i];
            if (delayParam !== undefined) {
                const value = this.clampDelay(delayParam);
                if (value !== null) {
                    this.d[i] = value;
                }
            }
        }

        // Update link states
        for (let i = 0; i < this.MAX_CHANNELS - 1; i++) {
            const linkParam = params[`l${i + 1}`] !== undefined ? params[`l${i + 1}`] : params.l?.[i];
            if (linkParam !== undefined) {
                this.l[i] = !!linkParam; // Convert to boolean
            }
        }

        // Apply link settings to ensure linked channels have consistent parameters
        this.applyLinkSettings();

        this.updateParameters();

        // Update UI if it exists
        this.updateUIControls();
    }

    // Apply link settings to ensure linked channels have consistent parameters
    applyLinkSettings() {
        // Process each channel to find linked groups
        for (let ch = 0; ch < this.MAX_CHANNELS; ch++) {
            const linkedGroup = this.findLinkedGroup(ch);

            // If this is the first channel in a linked group, propagate its settings to all linked channels
            if (linkedGroup.length > 1 && linkedGroup[0] === ch) {
                for (let i = 1; i < linkedGroup.length; i++) {
                    const linkedChannel = linkedGroup[i];
                    this.m[linkedChannel] = this.m[ch];
                    this.s[linkedChannel] = this.s[ch];
                    this.v[linkedChannel] = this.v[ch];
                    this.d[linkedChannel] = this.d[ch];
                }
            }
        }
    }

    _styleChannelButton(button, active, role) {
        const backgrounds = { mute: 'var(--et-danger)', solo: 'var(--et-success)', link: 'var(--et-accent)' };
        button.style.backgroundColor = active ? backgrounds[role] : '';
        button.style.color = active ? (role === 'link' ? 'var(--et-on-accent)' : 'var(--et-on-status)') : '';
    }

    // Polarity belongs to the individual speaker, including in a linked group.
    _syncPhaseButton(channel) {
        this.phaseButtons?.[channel]?.setAttribute('aria-pressed', this.p[channel]);
    }

    updateUIControls() {
        this._updateChannelVisibility();
        if (!this.muteButtons || !this.soloButtons) return;

        for (let ch = 0; ch < this.MAX_CHANNELS; ch++) {
            this._syncPhaseButton(ch);
            // Find the linked group this channel belongs to
            const linkedGroup = this.findLinkedGroup(ch);

            // If this is the first channel in its group, no need to update
            if (linkedGroup.length > 0 && linkedGroup[0] !== ch) {
                // This channel is linked to an earlier channel, update controls
                const sourceChannel = linkedGroup[0];

                // Update button states but don't trigger setParameter calls
                if (this.muteButtons[ch]) {
                    this._styleChannelButton(this.muteButtons[ch], this.m[sourceChannel], 'mute');
                }

                if (this.soloButtons[ch]) {
                    this._styleChannelButton(this.soloButtons[ch], this.s[sourceChannel], 'solo');
                }
            }
        }
    }

    // Push the whole model back into the hand-built channel controls.
    _syncChannelControls() {
        this._updateChannelVisibility();
        if (typeof document === 'undefined') return;
        // Tested per element, so one control being held still lets every other channel track.
        const heldByUser = el => this.isHeldByUser(el);
        for (let ch = 0; ch < this.MAX_CHANNELS; ch++) {
            if (this.muteButtons && this.muteButtons[ch]) {
                this._styleChannelButton(this.muteButtons[ch], this.m[ch], 'mute');
            }

            if (this.soloButtons && this.soloButtons[ch]) {
                this._styleChannelButton(this.soloButtons[ch], this.s[ch], 'solo');
            }

            this._syncPhaseButton(ch);

            if (this.linkButtons && this.linkButtons[ch]) {
                this._styleChannelButton(this.linkButtons[ch], this.l[ch], 'link');
            }

            const volSlider = document.getElementById(`${this.id}-${this.name}-v${ch + 1}-slider`);
            const volInput = document.getElementById(`${this.id}-${this.name}-v${ch + 1}-input`);
            const delaySlider = document.getElementById(`${this.id}-${this.name}-d${ch + 1}-slider`);
            const delayInput = document.getElementById(`${this.id}-${this.name}-d${ch + 1}-input`);

            if (volSlider && !heldByUser(volSlider)) {
                volSlider.value = this.v[ch];
                window.uiManager?.refreshRangeFillStyling?.(volSlider);
            }
            if (volInput && !heldByUser(volInput)) volInput.value = this.v[ch];
            if (delaySlider && !heldByUser(delaySlider)) {
                delaySlider.value = this.d[ch];
                window.uiManager?.refreshRangeFillStyling?.(delaySlider);
            }
            if (delayInput && !heldByUser(delayInput)) delayInput.value = this.d[ch];
        }
    }

    // Find all channels linked to the specified channel
    findLinkedGroup(channel) {
        const group = [channel];

        // Find earlier channels that might be linked to this one
        for (let i = 0; i < channel; i++) {
            let allLinked = true;
            for (let j = i; j < channel; j++) {
                if (!this.l[j]) {
                    allLinked = false;
                    break;
                }
            }

            if (allLinked) {
                // This earlier channel is linked to the target
                return [i, ...group];
            }
        }

        // Find later channels linked to this one
        let currentChannel = channel;
        while (currentChannel < this.MAX_CHANNELS - 1 && this.l[currentChannel]) {
            group.push(currentChannel + 1);
            currentChannel++;
        }

        return group;
    }

    // Convenience setters
    setMute(channel, state) {
        if (channel >= 0 && channel < this.MAX_CHANNELS) {
            // Find linked channels first
            const linkedGroup = this.findLinkedGroup(channel);

            // Set mute state for the primary channel
            this.m[channel] = state;

            // Apply to all linked channels
            for (const linkedChannel of linkedGroup) {
                if (linkedChannel !== channel) {
                    this.m[linkedChannel] = state;
                    if (this.muteButtons && this.muteButtons[linkedChannel]) {
                        this._styleChannelButton(this.muteButtons[linkedChannel], state, 'mute');
                    }
                }
            }

            // Update processor parameters after all changes
            this.updateParameters();

            // Update UI
            if (this.muteButtons && this.muteButtons[channel]) {
                this._styleChannelButton(this.muteButtons[channel], state, 'mute');
            }
        }
    }

    setSolo(channel, state) {
        if (channel >= 0 && channel < this.MAX_CHANNELS) {
            // Find linked channels first
            const linkedGroup = this.findLinkedGroup(channel);

            // Set solo state for the primary channel
            this.s[channel] = state;

            // Apply to all linked channels
            for (const linkedChannel of linkedGroup) {
                if (linkedChannel !== channel) {
                    this.s[linkedChannel] = state;
                    if (this.soloButtons && this.soloButtons[linkedChannel]) {
                        this._styleChannelButton(this.soloButtons[linkedChannel], state, 'solo');
                    }
                }
            }

            // Update processor parameters after all changes
            this.updateParameters();

            // Update UI
            if (this.soloButtons && this.soloButtons[channel]) {
                this._styleChannelButton(this.soloButtons[channel], state, 'solo');
            }
        }
    }

    parseFiniteNumber(value) {
        const numValue = typeof value === 'number' ? value : parseFloat(value);
        return Number.isFinite(numValue) ? numValue : null;
    }

    clampVolume(value) {
        const numValue = this.parseFiniteNumber(value);
        if (numValue === null) return null;
        return numValue < -20 ? -20 : (numValue > 10 ? 10 : numValue);
    }

    clampDelay(value) {
        const numValue = this.parseFiniteNumber(value);
        if (numValue === null) return null;
        return numValue < 0 ? 0 : (numValue > 30 ? 30 : numValue);
    }

    syncVolumeControl(channel, value) {
        const slider = document.getElementById(`${this.id}-${this.name}-v${channel + 1}-slider`);
        const input = document.getElementById(`${this.id}-${this.name}-v${channel + 1}-input`);
        if (slider) slider.value = value;
        if (input) input.value = value;
    }

    syncDelayControl(channel, value) {
        const slider = document.getElementById(`${this.id}-${this.name}-d${channel + 1}-slider`);
        const input = document.getElementById(`${this.id}-${this.name}-d${channel + 1}-input`);
        if (slider) slider.value = value;
        if (input) input.value = value;
    }
    setVolume(channel, value) {
        const clampedValue = this.clampVolume(value);
        if (channel >= 0 && channel < this.MAX_CHANNELS && clampedValue !== null) {
            // Find linked channels first
            const linkedGroup = this.findLinkedGroup(channel);

            // Set volume for the primary channel
            this.v[channel] = clampedValue;
            this.syncVolumeControl(channel, clampedValue);

            // Apply to all linked channels
            for (const linkedChannel of linkedGroup) {
                if (linkedChannel !== channel) {
                    this.v[linkedChannel] = clampedValue;
                    this.syncVolumeControl(linkedChannel, clampedValue);
                }
            }

            // Update processor parameters after all changes
            this.updateParameters();
        }
    }

    setDelay(channel, value) {
        const clampedValue = this.clampDelay(value);
        if (channel >= 0 && channel < this.MAX_CHANNELS && clampedValue !== null) {
            // Find linked channels first
            const linkedGroup = this.findLinkedGroup(channel);

            // Set delay for the primary channel
            this.d[channel] = clampedValue;
            this.syncDelayControl(channel, clampedValue);

            // Apply to all linked channels
            for (const linkedChannel of linkedGroup) {
                if (linkedChannel !== channel) {
                    this.d[linkedChannel] = clampedValue;
                    this.syncDelayControl(linkedChannel, clampedValue);
                }
            }

            // Update processor parameters after all changes
            this.updateParameters();
        }
    }

    setLink(channel, state) {
        if (channel >= 0 && channel < this.MAX_CHANNELS - 1) {
            // Set link state
            this.l[channel] = state;

            if (state) {
                // When linking, synchronize the values from the current channel to the next
                this.m[channel + 1] = this.m[channel];
                this.s[channel + 1] = this.s[channel];
                this.v[channel + 1] = this.v[channel];
                this.d[channel + 1] = this.d[channel];

                // Update UI elements
                if (this.muteButtons && this.muteButtons[channel + 1]) {
                    this._styleChannelButton(this.muteButtons[channel + 1], this.m[channel], 'mute');
                }

                if (this.soloButtons && this.soloButtons[channel + 1]) {
                    this._styleChannelButton(this.soloButtons[channel + 1], this.s[channel], 'solo');
                }

                // Update sliders and inputs
                const volSlider = document.getElementById(`${this.id}-${this.name}-v${channel + 2}-slider`);
                const volInput = document.getElementById(`${this.id}-${this.name}-v${channel + 2}-input`);
                const delaySlider = document.getElementById(`${this.id}-${this.name}-d${channel + 2}-slider`);
                const delayInput = document.getElementById(`${this.id}-${this.name}-d${channel + 2}-input`);

                if (volSlider) volSlider.value = this.v[channel];
                if (volInput) volInput.value = this.v[channel];
                if (delaySlider) delaySlider.value = this.d[channel];
                if (delayInput) delayInput.value = this.d[channel];
            }

            // Update link button UI
            if (this.linkButtons && this.linkButtons[channel]) {
                this._styleChannelButton(this.linkButtons[channel], state, 'link');
            }

            // Update parameters to ensure consistency in audio processing
            this.updateParameters();
        }
    }

    // Convert amplitude to dB
    amplitudeToDB(amplitude) {
        // Use a small epsilon to prevent log10(0) which is -Infinity.
        const epsilon = 1e-8; 
        return 20 * Math.log10(amplitude < epsilon ? epsilon : amplitude);
    }

    _setupMessageHandler() {
        super._setupMessageHandler();
        this.ensureDspTelemetrySubscription?.();
    }

    ensureDspTelemetrySubscription() {
        const hub = window.dspTelemetryHub;
        const tapId = this.id;
        const validTapId = Number.isInteger(tapId) && tapId >= 0 && tapId <= 0xffffffff;
        const validHub = hub && typeof hub.subscribe === 'function';
        if (!validTapId || !validHub) {
            if (this._dspTelemetryUnsubscribe &&
                (hub !== this._dspTelemetryHub || tapId !== this._dspTelemetryTapId)) {
                this.disposeDspTelemetrySubscription();
            }
            return false;
        }
        if (this._dspTelemetryUnsubscribe &&
            hub === this._dspTelemetryHub && tapId === this._dspTelemetryTapId) {
            return true;
        }
        this.disposeDspTelemetrySubscription();
        try {
            const unsubscribe = hub.subscribe(
                tapId,
                MULTI_CHANNEL_LEVELS_FRAME,
                this._boundDspMultiChannelLevelsTelemetry
            );
            if (typeof unsubscribe !== 'function') {
                hub.unsubscribe?.(
                    tapId,
                    MULTI_CHANNEL_LEVELS_FRAME,
                    this._boundDspMultiChannelLevelsTelemetry
                );
                return false;
            }
            this._dspTelemetryHub = hub;
            this._dspTelemetryTapId = tapId;
            this._dspTelemetryUnsubscribe = unsubscribe;
            return true;
        } catch (error) {
            return false;
        }
    }

    disposeDspTelemetrySubscription() {
        const unsubscribe = this._dspTelemetryUnsubscribe;
        this._dspTelemetryHub = null;
        this._dspTelemetryTapId = null;
        this._dspTelemetryUnsubscribe = null;
        if (!unsubscribe) return;
        try {
            unsubscribe();
        } catch (error) {
            // Ignore stale telemetry subscription cleanup failures.
        }
    }

    parseDspMultiChannelLevelsTelemetryFrame(frame) {
        if (frame?.frameType !== MULTI_CHANNEL_LEVELS_FRAME ||
            frame.formatVersion !== MULTI_CHANNEL_LEVELS_VERSION) {
            return null;
        }
        const payload = frame.payload;
        if (!payload || typeof payload.getUint8 !== 'function' ||
            typeof payload.getFloat32 !== 'function' ||
            !Number.isInteger(payload.byteLength) ||
            payload.byteLength < MULTI_CHANNEL_LEVELS_HEADER_BYTES) {
            return null;
        }
        const count = payload.getUint8(0);
        const expectedBytes = MULTI_CHANNEL_LEVELS_HEADER_BYTES +
            count * MULTI_CHANNEL_LEVELS_RECORD_BYTES;
        if (count < 1 || count > this.MAX_CHANNELS || payload.byteLength !== expectedBytes ||
            payload.getUint8(1) !== 0 || payload.getUint8(2) !== 0 ||
            payload.getUint8(3) !== 0) {
            return null;
        }
        const channels = new Array(count);
        for (let channel = 0; channel < count; channel++) {
            const offset = MULTI_CHANNEL_LEVELS_HEADER_BYTES +
                channel * MULTI_CHANNEL_LEVELS_RECORD_BYTES;
            const peak = payload.getFloat32(offset, true);
            const muted = payload.getUint8(offset + 4);
            if (!Number.isFinite(peak) || peak < 0 || muted > 1 ||
                payload.getUint8(offset + 5) !== 0 ||
                payload.getUint8(offset + 6) !== 0 ||
                payload.getUint8(offset + 7) !== 0) {
                return null;
            }
            channels[channel] = { peak, muted: muted === 1 };
        }
        return channels;
    }

    handleDspMultiChannelLevelsTelemetry(frame) {
        const channels = this.parseDspMultiChannelLevelsTelemetryFrame(frame);
        if (!channels || !this.enabled || !this._sectionEnabled) return;
        this.process({ measurements: { channels } });
    }

    // Handle messages from audio processor
    onMessage(message) {
        this.ensureDspTelemetrySubscription();
        if (message.type === 'processBuffer') {
            this.process(message);
        }
    }

    process(message) {
        if (!message?.measurements?.channels) {
            return;
        }

        const time = performance.now() / 1000;
        const deltaTime = time - this.lastProcessTime;
        this.lastProcessTime = time;

        // Check if any channel is soloed (This logic is duplicated from the processor, consider centralizing if possible,
        // but for UI state based on its own parameters, this might be acceptable)
        let anySolo = false;
        for (let ch = 0; ch < this.MAX_CHANNELS; ch++) {
            if (this.s[ch]) { // Using this.s from the main thread instance
                anySolo = true;
                break;
            }
        }

        // Update level measurements
        const numChannels = Math.min(message.measurements.channels.length, this.MAX_CHANNELS);
        this._actualChannelCount = numChannels;
        this._updateChannelVisibility();

        for (let ch = 0; ch < numChannels; ch++) {
            const channelPeakRaw = message.measurements.channels[ch].peak; // Raw peak from processor
            const isChannelEffectivelyMuted = message.measurements.channels[ch].muted; // Effective mute state from processor

            // Apply volume adjustment (gain) for metering, reflecting the current fader position.
            // Muting is already factored into 'isChannelEffectivelyMuted' by the processor before sending the peak.
            // However, the UI meter should reflect the level *after* gain and mute.
            // The processor sends raw peak and a mute flag. The UI applies gain to the raw peak if not muted.
            const gain = Math.pow(10, this.v[ch] / 20); // Volume from main thread's state
            const peakAfterGain = isChannelEffectivelyMuted ? 0 : channelPeakRaw * gain;
            const dbLevel = this.amplitudeToDB(peakAfterGain);

            // Update RMS/VU level with fall rate
            const fallingLevel = this.levels[ch] - this.FALL_RATE * deltaTime;
            // Ensure level doesn't fall below -96dB.
            const clampedFallingLevel = Math.max(-96, fallingLevel); 
            this.levels[ch] = Math.max(dbLevel, clampedFallingLevel);

            // Update peak hold
            if (dbLevel > this.peakLevels[ch]) {
                this.peakLevels[ch] = dbLevel;
                this.peakHoldTimes[ch] = time;
            } else if (time > this.peakHoldTimes[ch] + this.PEAK_HOLD_TIME) {
                // If peak hold time has expired, let the peak level fall.
                const fallingPeak = this.peakLevels[ch] - this.FALL_RATE * deltaTime;
                // Peak should not fall below the current RMS/VU level.
                this.peakLevels[ch] = Math.max(fallingPeak, this.levels[ch]); 
            }
        }
    }

    // Create UI
    createUI() {
        const container = document.createElement('div');
        container.className = 'multichannel-panel-ui plugin-parameter-ui';

        // Store UI elements for updates
        this.channelContainers = [];
        this.meterCanvases = [];
        this.meterContexts = [];
        this.linkButtons = [];
        this.muteButtons = [];
        this.soloButtons = [];
        this.phaseButtons = [];

        // Create channel controls
        for (let ch = 0; ch < this.MAX_CHANNELS; ch++) {
            // Channel container
            const channelContainer = document.createElement('div');
            channelContainer.className = 'multichannel-panel-channel-container';
            this.channelContainers.push(channelContainer);

            // Row 1: Channel name and level meter
            const row1 = document.createElement('div');
            row1.className = 'multichannel-panel-channel-row multichannel-panel-channel-header';
            row1.style.alignItems = 'center';

            // Channel label
            const channelLabel = document.createElement('div');
            channelLabel.className = 'multichannel-panel-channel-label';
            channelLabel.textContent = `Ch ${ch + 1}:`;
            row1.appendChild(channelLabel);

            // Level meter
            const meterCanvas = document.createElement('canvas');
            meterCanvas.className = 'multichannel-panel-level-meter';
            meterCanvas.width = 640;
            meterCanvas.height = 32;
            meterCanvas.style.width = '100%';
            meterCanvas.style.height = '32px';
            meterCanvas.style.minHeight = '32px';
            meterCanvas.style.display = 'block';
            this.meterCanvases[ch] = meterCanvas;
            this.meterContexts[ch] = meterCanvas.getContext('2d');
            row1.appendChild(meterCanvas);

            channelContainer.appendChild(row1);

            // Row 2: Controls
            const row2 = document.createElement('div');
            row2.className = 'multichannel-panel-channel-row multichannel-panel-channel-controls';

            // Spacer for channel label alignment
            const channelSpace = document.createElement('div');
            channelSpace.className = 'multichannel-panel-channel-space';
            row2.appendChild(channelSpace);

            // Only show link button for channels 1 through MAX_CHANNELS-1
            if (ch < this.MAX_CHANNELS - 1) {
                const linkButton = document.createElement('button');
                linkButton.className = 'multichannel-panel-link-button';
                linkButton.textContent = '🔗'; // Link symbol
                linkButton.title = `Link Channel ${ch + 1} to Channel ${ch + 2}`;
                linkButton.style.width = '21px';
                linkButton.style.height = '21px';
                this._styleChannelButton(linkButton, this.l[ch], 'link'); // Active color
                linkButton.addEventListener('click', () => {
                    this.setLink(ch, !this.l[ch]);
                    // setLink will update UI, but direct feedback can be good too
                    // linkButton.style.backgroundColor = this.l[ch] ? '#4CAFAF' : ''; 
                });
                this.linkButtons[ch] = linkButton;
                channelSpace.appendChild(linkButton);
            }

            // Control buttons container
            const controlsContainer = document.createElement('div');
            controlsContainer.className = 'multichannel-panel-button-controls';

            // Mute button
            const muteButton = document.createElement('button');
            muteButton.className = 'multichannel-panel-mute-button';
            muteButton.textContent = 'M';
            muteButton.title = `Mute Channel ${ch + 1}`;
            this._styleChannelButton(muteButton, this.m[ch], 'mute'); // Muted color
            muteButton.addEventListener('click', () => {
                this.setMute(ch, !this.m[ch]);
                // setMute will update UI
            });
            this.muteButtons[ch] = muteButton;
            controlsContainer.appendChild(muteButton);

            // Solo button
            const soloButton = document.createElement('button');
            soloButton.className = 'multichannel-panel-solo-button';
            soloButton.textContent = 'S';
            soloButton.title = `Solo Channel ${ch + 1}`;
            this._styleChannelButton(soloButton, this.s[ch], 'solo'); // Soloed color
            soloButton.addEventListener('click', () => {
                this.setSolo(ch, !this.s[ch]);
                 // setSolo will update UI
            });
            this.soloButtons[ch] = soloButton;
            controlsContainer.appendChild(soloButton);

            const phaseButton = document.createElement('button');
            phaseButton.className = 'multichannel-panel-phase-button';
            phaseButton.textContent = 'Ø';
            phaseButton.title = `Invert Polarity for Channel ${ch + 1}`;
            phaseButton.setAttribute('aria-label', phaseButton.title);
            phaseButton.addEventListener('click', () => {
                this.p[ch] = !this.p[ch];
                this._syncPhaseButton(ch);
                this.updateParameters();
            });
            this.phaseButtons[ch] = phaseButton;
            this._syncPhaseButton(ch);
            controlsContainer.appendChild(phaseButton);

            row2.appendChild(controlsContainer);

            // Volume controls
            const volumeLabel = document.createElement('label');
            volumeLabel.textContent = 'Vol (dB):';
            volumeLabel.htmlFor = `${this.id}-${this.name}-v${ch + 1}-slider`;
            row2.appendChild(volumeLabel);

            const volumeSlider = document.createElement('input');
            volumeSlider.type = 'range';
            volumeSlider.id = `${this.id}-${this.name}-v${ch + 1}-slider`;
            volumeSlider.name = `${this.id}-${this.name}-v${ch + 1}-slider`;
            volumeSlider.min = -20;
            volumeSlider.max = 10;
            volumeSlider.step = 0.1;
            volumeSlider.value = this.v[ch];
            volumeSlider.autocomplete = "off";
            volumeSlider.title = `Volume for Channel ${ch + 1}`;
            volumeSlider.addEventListener('input', (e) => {
                const value = parseFloat(e.target.value);
                this.setVolume(ch, value);
                volumeInput.value = this.v[ch]; // Sync input field after clamp
            });
            row2.appendChild(volumeSlider);

            const volumeInput = document.createElement('input');
            volumeInput.type = 'number';
            volumeInput.id = `${this.id}-${this.name}-v${ch + 1}-input`;
            volumeInput.name = `${this.id}-${this.name}-v${ch + 1}-input`;
            volumeInput.min = -20;
            volumeInput.max = 10;
            volumeInput.step = 0.1;
            volumeInput.value = this.v[ch];
            volumeInput.autocomplete = "off";
            volumeInput.title = `Volume for Channel ${ch + 1}`;
            volumeInput.addEventListener('input', (e) => {
                const value = parseFloat(e.target.value);
                this.setVolume(ch, value);
                volumeSlider.value = this.v[ch]; // Sync slider after clamp
                volumeInput.value = this.v[ch];
            });
            row2.appendChild(volumeInput);

            // Delay controls
            const delayLabel = document.createElement('label');
            delayLabel.textContent = 'Delay (ms):';
            delayLabel.htmlFor = `${this.id}-${this.name}-d${ch + 1}-slider`;
            row2.appendChild(delayLabel);

            const delaySlider = document.createElement('input');
            delaySlider.type = 'range';
            delaySlider.id = `${this.id}-${this.name}-d${ch + 1}-slider`;
            delaySlider.name = `${this.id}-${this.name}-d${ch + 1}-slider`;
            delaySlider.min = 0;
            delaySlider.max = 30;
            delaySlider.step = 0.01;
            delaySlider.value = this.d[ch];
            delaySlider.autocomplete = "off";
            delaySlider.title = `Delay for Channel ${ch + 1}`;
            delaySlider.addEventListener('input', (e) => {
                const value = parseFloat(e.target.value);
                this.setDelay(ch, value);
                delayInput.value = this.d[ch]; // Sync input field after clamp
            });
            row2.appendChild(delaySlider);

            const delayInput = document.createElement('input');
            delayInput.type = 'number';
            delayInput.id = `${this.id}-${this.name}-d${ch + 1}-input`;
            delayInput.name = `${this.id}-${this.name}-d${ch + 1}-input`;
            delayInput.min = 0;
            delayInput.max = 30;
            delayInput.step = 0.01;
            delayInput.value = this.d[ch];
            delayInput.autocomplete = "off";
            delayInput.title = `Delay for Channel ${ch + 1}`;
            delayInput.addEventListener('input', (e) => {
                const value = parseFloat(e.target.value);
                this.setDelay(ch, value);
                delaySlider.value = this.d[ch]; // Sync slider after clamp
                delayInput.value = this.d[ch];
            });
            row2.appendChild(delayInput);

            channelContainer.appendChild(row2);
            container.appendChild(channelContainer);
        }

        this._updateChannelVisibility();

        // Start the animation loop for meters
        this.startAnimation();

        // Automation playback and preset recall change the model without touching the
        // DOM, so the parts of the UI this plugin builds by hand are refreshed here.
        this.registerUIRefresh(() => this._syncChannelControls());

        return container;
    }

    syncMeterCanvasSize(canvas) {
        const rect = canvas.getBoundingClientRect?.() || { width: canvas.clientWidth || 0, height: canvas.clientHeight || 0 };
        const cssWidth = canvas.clientWidth || rect.width || 320;
        const cssHeight = canvas.clientHeight || rect.height || 32;
        const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? window.devicePixelRatio : 1;
        const targetWidth = Math.round(cssWidth * dpr);
        const targetHeight = Math.round(cssHeight * dpr);
        if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
            canvas.width = targetWidth;
            canvas.height = targetHeight;
        }
        return dpr;
    }

    startAnimation() {
        if (this.animationFrameId) return; // Animation already running

        const animate = () => {
            if (!this.isVisible) { // Stop if UI is not visible
                this.stopAnimation();
                return;
            }
            this.updateMeters();
            this.animationFrameId = this.requestPowerAnimationFrame(animate);
        };
        animate();
    }

    stopAnimation() {
        if (this.animationFrameId) {
            cancelAnimationFrame(this.animationFrameId);
            this.animationFrameId = null;
        }
    }

    updateMeters() {
        // Update all meter canvases
        for (let ch = 0; ch < this.MAX_CHANNELS; ch++) {
            if (!this.meterContexts[ch]) continue;

            const canvas = this.meterCanvases[ch];
            const ctx = this.meterContexts[ch];
            const dpr = this.syncMeterCanvasSize(canvas);
            const width = canvas.width;
            const height = canvas.height;

            // Clear canvas
            ctx.clearRect(0, 0, width, height);
            ctx.fillStyle = (window.ThemePalette?.get('graph-bg-deep') ?? ''); // Background color
            ctx.fillRect(0, 0, width, height);

            // Define meter constants
            const dbRange = 96; // e.g., -96dB to 0dB
            const dbMin = -96;  // Minimum dB value for the meter

            // Get current level and peak level for the channel
            const currentLevelDb = this.levels[ch];
            const peakLevelDb = this.peakLevels[ch];

            // Create gradient for the RMS/VU level bar
            const gradient = ctx.createLinearGradient(0, 0, width, 0);
            // Green up to -12dB
            gradient.addColorStop(0, '#008000'); // Dark green // theme-allow: Fixed signal-level or self-painted colormap color.
            gradient.addColorStop(Math.max(0, ((-12) - dbMin) / dbRange), '#008000'); // theme-allow: Fixed signal-level or self-painted colormap color.
            // Yellow from -12dB to -6dB
            gradient.addColorStop(Math.max(0, ((-12) - dbMin) / dbRange), '#808000'); // Dark yellow // theme-allow: Fixed signal-level or self-painted colormap color.
            gradient.addColorStop(Math.max(0, ((-6) - dbMin) / dbRange), '#808000'); // theme-allow: Fixed signal-level or self-painted colormap color.
            // Red from -6dB to 0dB (and above, though 0dB is typically max for digital)
            gradient.addColorStop(Math.max(0, ((-6) - dbMin) / dbRange), '#800000'); // Dark red // theme-allow: Fixed signal-level or self-painted colormap color.
            gradient.addColorStop(1, '#800000'); // theme-allow: Fixed signal-level or self-painted colormap color.

            // Draw RMS/VU level bar
            const levelWidthRatio = (currentLevelDb - dbMin) / dbRange;
            const levelMeterWidth = Math.max(0, Math.min(1, levelWidthRatio)) * width;
            ctx.fillStyle = gradient;
            ctx.fillRect(0, 0, levelMeterWidth, height);

            // Draw peak hold indicator
            const peakPositionRatio = (peakLevelDb - dbMin) / dbRange;
            const peakMeterPositionX = Math.max(0, Math.min(1, peakPositionRatio)) * width;
            ctx.fillStyle = (window.ThemePalette?.get('text-primary') ?? ''); // White color for peak indicator
            ctx.fillRect(peakMeterPositionX - 1, 0, 2, height); // 2px wide peak line

            // Draw grid lines and labels
            ctx.strokeStyle = (window.ThemePalette?.get('graph-grid-soft') ?? ''); // Light grid lines
            ctx.fillStyle = (window.ThemePalette?.get('graph-label-soft') ?? '');   // Light text color
            ctx.font = `${Math.round(10 * dpr)}px Arial`;
            ctx.textAlign = 'center';

            for (let db = dbMin; db <= 0; db += 3) { // Grid line every 3dB
                const xPos = ((db - dbMin) / dbRange) * width;

                // Draw grid line
                ctx.beginPath();
                ctx.moveTo(xPos, 0);
                ctx.lineTo(xPos, height);
                ctx.stroke();

                // Draw label every 12dB (excluding 0dB and min dB for clarity if too cluttered)
                if (db % 12 === 0 && db !== 0 && db !== dbMin) {
                    ctx.fillText(db.toString(), xPos, height - 6 * dpr);
                }
            }

            // Display peak level value as text
            ctx.fillStyle = (window.ThemePalette?.get('text-primary') ?? '');
            ctx.font = `${Math.round(12 * dpr)}px Arial`;
            ctx.textAlign = 'right';
            ctx.textBaseline = 'middle';
            const peakText = peakLevelDb.toFixed(1) + ' dB';
            ctx.fillText(peakText, width - 10 * dpr, height / 2 + 1 * dpr);
        }
    }

    cleanup() {
        this.disposeDspTelemetrySubscription();
        this.stopAnimation();
        // Any other cleanup (e.g., removing event listeners from global objects if any)
        super.cleanup();
    }
}

// Register the plugin (assuming this is for a specific plugin system)
window.MultiChannelPanelPlugin = MultiChannelPanelPlugin;
