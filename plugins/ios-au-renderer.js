// AUv3 processing runs in the iOS host. A fixed number of batches separates
// capture and playback so the AudioWorklet never waits for the renderer thread.
const iosMIDIResetFlag = 8192;
const iosMIDIDrumFlag = 16384;

class IOSAudioUnitRenderer {
    static frames = 2048;
    static bufferedBatches = 3;

    constructor({ port, id, generation, channels, nativeLatency, frames = IOSAudioUnitRenderer.frames,
        bufferedBatches = IOSAudioUnitRenderer.bufferedBatches, instrument = false }) {
        this.port = port;
        this.id = id;
        this.generation = generation;
        this.channels = channels;
        this.frames = frames;
        this.bufferedBatches = bufferedBatches;
        this.latency = this.frames * this.bufferedBatches + nativeLatency;
        this.capture = new Float32Array(channels * this.frames);
        this.dryStride = this.latency + 1;
        this.dry = new Float32Array(channels * this.dryStride);
        this.inFlight = new Set();
        this.wet = new Map();
        this.offset = 0;
        this.sequence = 0;
        this.dryPosition = 0;
        this.currentWet = null;
        this.nextFrame = null;
        this.instrument = instrument;
        this.midi = [];
        this.heldNotes = new Map();
        this.sustainedNotes = new Map();
        this.channelValues = new Map();
        this.paused = false;
        this.midiGain = 1;
        this.recovery = [];
        this.reset = false;
        this.midiProfile = 0;
        this.midiDrumModes = new Map();
    }

    receive(sequence, buffer) {
        if (!this.inFlight.delete(sequence)) return;
        const deadline = this.sequence - this.bufferedBatches;
        if (sequence < deadline || (sequence === deadline && this.offset !== 0) ||
                !(buffer instanceof ArrayBuffer) || buffer.byteLength !== this.capture.byteLength) return;
        this.wet.set(sequence, new Float32Array(buffer));
    }

    appendMidi(offset, status, data1, data2) {
        if (this.midi.length < 4096) this.midi.push([offset, status, data1, data2]);
    }

    MIDIRecoveryState(offset, includeControls) {
        const recovery = [];
        if (includeControls && this.midiProfile) recovery.push([offset, 0, this.midiProfile, 0]);
        if (includeControls) for (const [channel, mode] of this.midiDrumModes) recovery.push([offset, 1, channel, mode]);
        if (includeControls) for (const [status, data1, data2] of this.channelValues.values()) {
            recovery.push([offset, status, data1, data2]);
        }
        for (const [key, velocity] of this.heldNotes) recovery.push([offset, 0x90 | (key >> 7), key & 127, velocity]);
        for (const [key, velocity] of this.sustainedNotes) {
            recovery.push([offset, 0x90 | (key >> 7), key & 127, velocity], [offset, 0x80 | (key >> 7), key & 127, 0]);
        }
        return recovery;
    }

    queueMidiEvents(events, flags, count, disabledChannels) {
        const stopNotes = (offset, release, preserve) => {
            this.paused = preserve;
            if (!preserve) {
                this.heldNotes.clear();
                this.sustainedNotes.clear();
            }
            for (let channel = 0; channel < 16; channel++) {
                this.appendMidi(offset, 0xb0 | channel, 64, 0);
                this.appendMidi(offset, 0xb0 | channel, 66, 0);
                this.appendMidi(offset, 0xb0 | channel, release ? 123 : 120, 0);
            }
        };
        if (flags & 1) {
            this.reset = true;
            this.midi.length = 0;
            this.recovery.length = 0;
            this.heldNotes.clear();
            this.sustainedNotes.clear();
            this.channelValues.clear();
            this.midiProfile = 0;
            this.midiDrumModes.clear();
            this.paused = false;
        }
        if (flags & 16) stopNotes(this.offset, false, true);
        if (flags & 128) stopNotes(this.offset, true, false);
        for (let index = 0; index < count; index++) {
            const { status, data1, data2, offsetFrames, flags: mode, noteId } = events[index];
            const offset = Math.min(this.frames - 1, this.offset + offsetFrames);
            if (mode === iosMIDIResetFlag && status === 0 && (noteId === 1 || noteId === 2 || noteId === 3)) {
                this.heldNotes.clear();
                this.sustainedNotes.clear();
                this.channelValues.clear();
                this.midiProfile = noteId;
                this.midiDrumModes.clear();
                this.appendMidi(offset, 0, noteId, 0);
                continue;
            }
            if (mode === iosMIDIDrumFlag && status === 0 && !(disabledChannels & (1 << data1))) {
                this.midiDrumModes.set(data1, data2);
                this.appendMidi(offset, 1, data1, data2);
                continue;
            }
            if (mode === 4 || mode === 32) {
                if (this.paused) {
                    for (const [status, controller, value] of this.channelValues.values()) {
                        if ((status & 0xf0) === 0xb0 && (controller === 64 || controller === 66)) {
                            this.appendMidi(offset, status, controller, value);
                        }
                    }
                }
                this.paused = false;
                for (const [, status, note, velocity] of this.MIDIRecoveryState(offset, false)) this.appendMidi(offset, status, note, velocity);
                continue;
            }
            if (mode === 16 || mode === 128) { stopNotes(offset, mode === 128, mode === 16); continue; }
            if (status < 128 || status >= 240 || disabledChannels & (1 << (status & 15))) continue;
            const kind = status & 0xf0;
            const channel = status & 15;
            const sustainKey = ((0xb0 | channel) << 7) + 64;
            const note = (channel << 7) + data1;
            if (kind === 0x90 && data2 > 0) {
                this.sustainedNotes.delete(note);
                this.heldNotes.set(note, data2);
            }
            else if (kind === 0x80 || kind === 0x90) {
                const velocity = this.heldNotes.get(note);
                if (velocity && this.channelValues.get(sustainKey)?.[2] >= 64) this.sustainedNotes.set(note, velocity);
                this.heldNotes.delete(note);
            }
            else if (kind === 0xb0 || kind === 0xc0 || kind === 0xe0) {
                const key = (status << 7) + (kind === 0xb0 ? data1 : 0);
                if (kind === 0xb0 && (data1 === 120 || data1 === 123)) {
                    for (const held of this.heldNotes.keys()) if ((held >> 7) === channel) {
                        if (data1 === 123 && this.channelValues.get(sustainKey)?.[2] >= 64) {
                            this.sustainedNotes.set(held, this.heldNotes.get(held));
                        }
                        this.heldNotes.delete(held);
                    }
                }
                if (kind === 0xb0 && (data1 === 120 || data1 === 121 || data1 === 64 && data2 < 64)) {
                    for (const held of this.sustainedNotes.keys()) if ((held >> 7) === channel) this.sustainedNotes.delete(held);
                }
                if (kind === 0xb0 && data1 === 121) {
                    for (const [key, [storedStatus]] of this.channelValues) {
                        if (storedStatus === (0xb0 | channel) || storedStatus === (0xe0 | channel)) this.channelValues.delete(key);
                    }
                }
                if (!(kind === 0xb0 && data1 >= 120) &&
                        (this.channelValues.size < 2048 || this.channelValues.has(key))) this.channelValues.set(key, [status, data1, data2]);
            }
            if (!(flags & 2) || (kind !== 0x80 && kind !== 0x90)) this.appendMidi(offset, status, data1, data2);
        }
        return 0;
    }

    process(block, frameCount, firstFrame) {
        if (this.nextFrame !== null && this.nextFrame !== firstFrame) {
            // Bypass, sleep, or a routing transition can skip the worklet's
            // invocation. Audio queued before the gap cannot play afterwards.
            this.wet.clear();
            this.currentWet = null;
            this.dry.fill(0);
            this.offset = 0;
            this.sequence += this.bufferedBatches;
            if (this.instrument) this.recovery = this.paused ? [] : this.MIDIRecoveryState(0, true);
        }
        this.nextFrame = firstFrame + frameCount;
        for (let frame = 0; frame < frameCount; frame++) {
            if (this.offset === 0) {
                const wanted = this.sequence - this.bufferedBatches;
                this.currentWet = this.wet.get(wanted) ?? null;
                this.wet.delete(wanted);
            }
            const dryRead = this.dryPosition + 1 === this.dryStride ? 0 : this.dryPosition + 1;
            for (let channel = 0; channel < this.channels; channel++) {
                const index = channel * frameCount + frame;
                const batchIndex = channel * this.frames + this.offset;
                const dryBase = channel * this.dryStride;
                const sample = block[index];
                this.capture[batchIndex] = sample;
                this.dry[dryBase + this.dryPosition] = sample;
                const drySample = this.dry[dryBase + dryRead];
                const wetSample = this.currentWet?.[batchIndex];
                block[index] = this.instrument ? drySample + (wetSample ?? 0) * this.midiGain : wetSample ?? drySample;
            }
            this.dryPosition = dryRead;
            if (++this.offset === this.frames) {
                const sequence = this.sequence++;
                if (this.inFlight.size < 2) {
                    const buffer = this.capture.slice().buffer;
                    this.inFlight.add(sequence);
                    const midi = this.instrument && [...this.recovery, ...this.midi].slice(0, 4096);
                    this.port.postMessage({ type: 'iosAudioUnitRender', id: this.id, generation: this.generation,
                        sequence, buffer, ...((midi?.length ?? 0) > 0 && { midi }), ...(this.reset && { reset: true }) }, [buffer]);
                    this.recovery.length = 0;
                    this.reset = false;
                } else if (this.instrument) {
                    this.recovery = this.paused ? [] : this.MIDIRecoveryState(0, true);
                }
                this.midi.length = 0;
                this.offset = 0;
            }
        }
    }
}

globalThis.IOSAudioUnitRenderer = IOSAudioUnitRenderer;
