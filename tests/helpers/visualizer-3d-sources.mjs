// A dependency-free stand-in for VisualizerSources that analyzes a synthetic performance.
//
//   const sources = createSyntheticSources({ scenario: 'music' });
//   sources.setLayout(layout);  // items need id, type, and params
//   sources.advance(seconds);   // renders the performance up to this time and delivers the frames due
//
// One stereo signal and one score feed every item, so all displays show the same performance.
// Payloads have the binary format of the DSP kernels, and the displays decode them as usual.
// Displays time their scrolling with performance.now(), so drive that clock with the same time.

const RATE = 48000;
const TICK = RATE / 60;
const RING = 1 << 19;
const BEAT = .5;
const TAU = Math.PI * 2;
const HQ_CELLS = 2048;
const NOTE_HOP = .02;
const RHYTHM_HOP = 512;

const toDb = value => 20 * Math.log10(value);
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const frequencyOf = midi => 440 * 2 ** ((midi - 69) / 12);

function createRandom(seed) {
    return () => {
        seed = seed + 0x6d2b79f5 | 0;
        let value = Math.imul(seed ^ seed >>> 15, 1 | seed);
        value ^= value + Math.imul(value ^ value >>> 7, 61 | value);
        return ((value ^ value >>> 14) >>> 0) / 2 ** 32;
    };
}

// ---- Score ----------------------------------------------------------------------------------

// Harmonics fall with the power `tilt`; the bright start of a note fades within `bright` seconds.
const VOICES = {
    bass: { gain: .15, harmonics: 24, tilt: 1.5, bright: .25, attack: .006, decay: .6, sustain: .45, release: .05 },
    keys: { gain: .1, harmonics: 24, tilt: 1.7, bright: .35, attack: .004, decay: .9, sustain: .25, release: .12, detune: .0015 },
    lead: { gain: .15, harmonics: 18, tilt: 1.9, bright: 2, attack: .03, decay: .5, sustain: .75, release: .1, vibrato: .006 },
    tone: { gain: .3, harmonics: 12, tilt: 1.4, bright: 9, attack: .02, decay: 1, sustain: 1, release: .02 },
    sine: { gain: .3, harmonics: 1, tilt: 1, bright: 1, attack: .02, decay: 1, sustain: 1, release: .02 }
};
const KICK = 0, SNARE = 1, HIHAT = 2, CYMBAL = 3, TOM = 4;
const HIT_SECONDS = [.9, .8, .3, 3, 1.2];
const HIT_BANDS = [0, 1, 2, 2, 0];

const BASS = [33, 29, 36, 31, 33, 29, 38, 28];
const CHORDS = [[57, 60, 64, 67], [53, 57, 60, 64], [55, 60, 64, 67], [55, 59, 62, 67],
    [57, 60, 64, 67], [53, 57, 60, 64], [53, 57, 60, 62], [52, 56, 59, 62]];
// Each bar lists [beat, midi, beats].
const MELODY = [
    [[0, 76, 1.5], [1.5, 74, .5], [2, 72, 1], [3, 74, .5], [3.5, 76, .5]],
    [[0, 77, 1], [1, 76, .5], [1.5, 74, .5], [2, 72, 1.5]],
    [[0, 79, 1.5], [1.5, 76, .5], [2, 72, 1], [3, 76, 1]],
    [[0, 74, 2.5], [3, 71, .5], [3.5, 74, .5]],
    [[0, 81, 1.5], [1.5, 79, .5], [2, 76, 1], [3, 79, .5], [3.5, 81, .5]],
    [[0, 84, 1], [1, 81, 1], [2, 77, 1], [3, 76, 1]],
    [[0, 77, .75], [.75, 76, .75], [1.5, 74, 1], [2.5, 72, .5], [3, 74, 1]],
    [[0, 76, 1], [1, 80, 1], [2, 83, 1.5]]
];

const createNote = (voice, midi, start, length, options) =>
    ({ voice: VOICES[voice], midi, start, length, velocity: 1, pan: () => 0, glide: 0, ...options });

function composeMusic(bar, start, random) {
    const section = bar % 8;
    const at = beat => start + beat * BEAT + random() * .008;
    const velocity = level => level * (.85 + random() * .15);
    const notes = [], hits = [];
    const hit = (drum, beat, level) => hits.push({ drum, time: at(beat), velocity: velocity(level) });
    for (const [beat, interval, length] of [[0, 0, .9], [1.5, 0, .4], [2, 12, .4], [2.5, 0, .8], [3.5, 7, .4]]) {
        notes.push(createNote('bass', BASS[section] + interval, at(beat), length * BEAT, { velocity: velocity(1) }));
    }
    for (const [beat, length] of [[0, 1.4], [1.5, .9], [2.5, 1.4]]) CHORDS[section].forEach((midi, index) =>
        notes.push(createNote('keys', midi, at(beat), length * BEAT,
            { velocity: velocity(beat ? .75 : 1), pan: () => index * .6 - .9 })));
    for (const [beat, midi, length] of MELODY[section]) {
        notes.push(createNote('lead', midi, at(beat), length * BEAT * .95,
            { velocity: velocity(1), pan: time => .8 * Math.sin(time * .9) }));
    }
    const fill = section % 4 === 3;
    for (const [beat, level] of [[0, 1], [1.75, .6], [2, .95], ...fill ? [] : [[3.25, .5]]]) hit(KICK, beat, level);
    hit(SNARE, 1, .9);
    if (fill) [3, 3.25, 3.5, 3.75].forEach((beat, index) => hit(TOM, beat, .7 + index * .1));
    else hit(SNARE, 3, 1);
    for (let step = 0; step < (fill ? 12 : 16); step++) hit(HIHAT, step / 4, [.9, .35, .65, .4][step % 4]);
    if (section === 0) hit(CYMBAL, 0, 1);
    return { notes, hits };
}

// `seconds` is the length of the section that `compose(index, start, random)` writes.
const SCENARIOS = {
    music: { seconds: 2, beat: true, noise: .018, compose: composeMusic },
    // One octave per second from 27.5 Hz to 14 kHz.
    sweep: { seconds: 9, compose: (index, start) =>
        ({ notes: [createNote('sine', 21, start, 9, { glide: 12 })], hits: [] }) },
    chords: { seconds: 1, beat: true, compose: (index, start) => ({
        notes: [BASS[index % 8] + 12, ...CHORDS[index % 8].map(midi => midi + 12)].map((midi, voice) =>
            createNote('keys', midi, start, .9, { pan: () => voice * .3 - .6 })), hits: [] }) },
    // Each drum in turn, on the beat.
    hits: { seconds: 2.5, beat: true, compose: (index, start) => ({ notes: [],
        hits: [KICK, SNARE, HIHAT, CYMBAL, TOM].map((drum, beat) => ({ drum, time: start + beat * BEAT, velocity: 1 })) }) },
    // Left, center, right, and the anti-phase half of the circle, 45 degrees per second.
    pan: { seconds: 8, compose: (index, start) =>
        ({ notes: [createNote('tone', 57, start, 8, { pan: time => time - start - 1 })], hits: [] }) },
    silence: { seconds: 60, compose: () => ({ notes: [], hits: [] }) }
};

const pitchAt = (note, time) => note.midi + note.glide * (time - note.start) +
    (note.voice.vibrato ? 12 * Math.log2(1 + note.voice.vibrato * Math.sin(TAU * 5.5 * time)) : 0);

function envelopeAt({ voice, start, length, velocity }, time) {
    const age = time - start;
    if (age <= 0) return 0;
    return voice.gain * velocity * (age < voice.attack ? age / voice.attack : 1) *
        (voice.sustain + (1 - voice.sustain) * Math.exp(-age / voice.decay)) *
        (age > length ? Math.exp((length - age) / voice.release) : 1);
}

// ---- Signal ---------------------------------------------------------------------------------

const TABLE = 4096;
const wavetables = new Map();

function wavetable(voice) {
    let tables = wavetables.get(voice);
    if (tables) return tables;
    tables = [voice.tilt, voice.tilt + 1.2].map(tilt => Float32Array.from({ length: TABLE + 1 }, (_, index) => {
        let value = 0;
        for (let h = 1; h <= voice.harmonics; h++) value += Math.sin(TAU * h * index / TABLE + h * h * .7) * h ** -tilt;
        return value;
    }));
    wavetables.set(voice, tables);
    return tables;
}

// Pink noise and its high-passed versions for the drums; all loop with the table.
function createNoise(random) {
    const length = 1 << 17;
    const pink = new Float32Array(length);
    let slow = 0, middle = 0, fast = 0;
    for (let i = 0; i < length; i++) {
        const white = random() * 2 - 1;
        slow = .99765 * slow + white * .099046;
        middle = .963 * middle + white * .2965164;
        fast = .57 * fast + white * 1.0526913;
        pink[i] = (slow + middle + fast + white * .1848) * .2;
    }
    const highPass = (input, frequency) => {
        const amount = 1 - Math.exp(-TAU * frequency / RATE);
        let low = 0;
        return input.map(value => value - (low += (value - low) * amount));
    };
    return { pink, snare: highPass(pink, 900), metal: highPass(highPass(pink, 6000), 6000) };
}

class Performance {
    constructor(scenario, seed) {
        this.scenario = SCENARIOS[scenario];
        this.random = createRandom(seed);
        this.noise = createNoise(this.random);
        this.left = new Float32Array(RING);
        this.right = new Float32Array(RING);
        this.mono = new Float32Array(RING);
        this.end = 0;
        this.sections = 0;
        this.notes = [];
        this.hits = [];
        this.onsets = [];
    }

    render() {
        const { left, right, mono, scenario } = this;
        const first = this.end, end = first + TICK, time = first / RATE;
        while (this.sections * scenario.seconds <= end / RATE) {
            const { notes, hits } = scenario.compose(this.sections, this.sections++ * scenario.seconds, this.random);
            this.notes = this.notes.filter(note => note.start + note.length > time - 1).concat(notes);
            this.hits = this.hits.filter(hit => hit.time + HIT_SECONDS[hit.drum] > time).concat(hits);
            // A performance without drums is heard as one onset per chord.
            const onsets = hits.length ? hits : notes.slice(0, 1).map(note => ({ drum: SNARE, time: note.start, velocity: .8 }));
            this.onsets.push(...onsets.toSorted((a, b) => a.time - b.time));
        }
        const { pink } = this.noise, room = scenario.noise ?? 0;
        for (let i = first; i < end; i++) {
            left[i & RING - 1] = pink[i & 0x1ffff] * room;
            right[i & RING - 1] = pink[i + 50000 & 0x1ffff] * room;
        }
        for (const note of this.notes) this.renderNote(note, first, end);
        for (const hit of this.hits) this.renderHit(hit, first, end);
        for (let i = first; i < end; i++) mono[i & RING - 1] = (left[i & RING - 1] + right[i & RING - 1]) / 2;
        this.end = end;
    }

    renderNote(note, first, end) {
        const { voice, start, length, glide } = note;
        if (start * RATE > end || (start + length + voice.release * 7) * RATE < first) return;
        const [bright, dull] = wavetable(voice);
        const angle = (note.pan(first / RATE) + 1) * Math.PI / 4;
        const gainLeft = Math.cos(angle), gainRight = Math.sin(angle);
        const base = frequencyOf(note.midi), glideRate = glide * Math.LN2 / 12;
        const { detune = 0, vibrato = 0 } = voice;
        const read = (cycles, mix) => {
            const position = (cycles - Math.floor(cycles)) * TABLE, index = position | 0, part = position - index;
            const low = dull[index] + (dull[index + 1] - dull[index]) * part;
            return low + (bright[index] + (bright[index + 1] - bright[index]) * part - low) * mix;
        };
        for (let i = Math.max(first, Math.ceil(start * RATE)); i < end; i++) {
            const time = i / RATE, age = time - start;
            const level = envelopeAt(note, time), mix = Math.exp(-age / voice.bright);
            const cycles = base * ((glide ? Math.expm1(glideRate * age) / glideRate : age) -
                vibrato * Math.cos(TAU * 5.5 * time) / (TAU * 5.5));
            const value = read(cycles * (1 - detune), mix);
            this.left[i & RING - 1] += value * level * gainLeft;
            this.right[i & RING - 1] += (detune ? read(cycles * (1 + detune), mix) : value) * level * gainRight;
        }
    }

    renderHit({ drum, time, velocity }, first, end) {
        const { snare, metal } = this.noise;
        const start = Math.ceil(time * RATE);
        const last = Math.min(end, start + HIT_SECONDS[drum] * RATE);
        for (let i = Math.max(first, start); i < last; i++) {
            const age = i / RATE - time;
            let left, right;
            if (drum === KICK) {
                left = right = .4 * Math.exp(-age / .13) * Math.sin(TAU * (48 * age + 3.2 * (1 - Math.exp(-age / .025)))) +
                    .5 * snare[i & 0x1ffff] * Math.exp(-age / .004);
            } else if (drum === SNARE) {
                const body = .2 * Math.exp(-age / .06) * Math.sin(TAU * (185 * age + .8 * (1 - Math.exp(-age / .01))));
                const rattle = .5 * Math.exp(-age / .09);
                left = body + snare[i & 0x1ffff] * rattle;
                right = body + (snare[i & 0x1ffff] * .7 + snare[i + 30000 & 0x1ffff] * .3) * rattle;
            } else if (drum === TOM) {
                const body = .32 * Math.exp(-age / .16) * Math.sin(TAU * (95 * age + 1.6 * (1 - Math.exp(-age / .05))));
                left = body * .6; right = body;
            } else {
                const level = drum === HIHAT ? .55 * Math.exp(-age / .035) : .4 * Math.exp(-age / .6);
                left = metal[i & 0x1ffff] * level * (drum === HIHAT ? .55 : 1);
                right = metal[i + (drum === HIHAT ? 0 : 30000) & 0x1ffff] * level;
            }
            this.left[i & RING - 1] += left * velocity;
            this.right[i & RING - 1] += right * velocity;
        }
    }
}

// ---- Analysis -------------------------------------------------------------------------------

const twiddles = new Map();

// Hann-windowed power spectrum of the last `size` samples; a full-scale sine reads 1.
function powerSpectrum(signal, end, size) {
    const real = new Float64Array(size), imaginary = new Float64Array(size);
    let table = twiddles.get(size);
    if (!table) twiddles.set(size, table = Float64Array.from({ length: size }, (_, i) => Math.cos(TAU * i / size)));
    for (let i = 0, reversed = 0; i < size; i++) {
        real[reversed] = signal[end - size + i & RING - 1] * (.5 - .5 * table[i]);
        let bit = size >> 1;
        for (; reversed & bit; bit >>= 1) reversed ^= bit;
        reversed |= bit;
    }
    for (let span = 2; span <= size; span *= 2) {
        const half = span / 2, step = size / span;
        for (let k = 0; k < half; k++) {
            const cosine = table[k * step], sine = -table[(k * step + size * .75) % size];
            for (let a = k; a < size; a += span) {
                const b = a + half;
                const re = real[b] * cosine - imaginary[b] * sine, im = real[b] * sine + imaginary[b] * cosine;
                real[b] = real[a] - re; imaginary[b] = imaginary[a] - im;
                real[a] += re; imaginary[a] += im;
            }
        }
    }
    const scale = 16 / size ** 2;
    return Float64Array.from({ length: size / 2 + 1 }, (_, i) => (real[i] ** 2 + imaginary[i] ** 2) * scale);
}

// Strongest power between two bin positions, interpolated where the bins are wider than the range.
function strongest(power, low, high) {
    const at = position => {
        const index = Math.min(position | 0, power.length - 2), part = position - index;
        return power[index] + (power[index + 1] - power[index]) * part;
    };
    let value = Math.max(at(low), at(high));
    for (let i = Math.ceil(low); i <= high; i++) value = Math.max(value, power[i]);
    return value;
}

// Constant-resolution cells: a long window for low frequencies fades into a short one.
function logSpectrum(signal, end, points) {
    const size = 2 ** points;
    const long = powerSpectrum(signal, end, size * 4), short = powerSpectrum(signal, end, size);
    const low = Math.min(32 * RATE / size, RATE / 32), high = Math.min(64 * RATE / size, RATE / 16);
    const width = Math.exp(Math.log(2000) / 4094);
    const cells = new Float32Array(HQ_CELLS).fill(-240);
    for (let i = 0; i < HQ_CELLS; i++) {
        const frequency = 20 * Math.exp(i * Math.log(2000) / (HQ_CELLS - 1));
        if (frequency * width > RATE / 2) break;
        const blend = clamp((frequency - low) / (high - low), 0, 1);
        const read = (power, bin) => strongest(power, frequency / width / bin, frequency * width / bin);
        const power = (blend < 1 ? (1 - blend) * read(long, RATE / size / 4) : 0) + (blend > 0 ? blend * read(short, RATE / size) : 0);
        cells[i] = Math.max(-240, 10 * Math.log10(power + 1e-24));
    }
    return cells;
}

function createPayload(bytes) {
    const view = new DataView(new ArrayBuffer(bytes));
    return {
        view,
        u8: (offset, value) => view.setUint8(offset, value),
        u16: (offset, value) => view.setUint16(offset, value, true),
        u32: (offset, value) => view.setUint32(offset, value, true),
        f32: (offset, value) => view.setFloat32(offset, value, true),
        f64: (offset, value) => view.setFloat64(offset, value, true),
        floats(offset, values) { for (const value of values) { view.setFloat32(offset, value, true); offset += 4; } }
    };
}

// Each analyzer is created per item, starts at the sample `begin`, and returns publish(performance, send),
// which is called at 60 Hz.

function spectrumAnalyzer({ pt = 12, gainDb = 0, hq }, begin) {
    const size = 2 ** pt, hop = hq ? Math.max(size / 2, RATE / 30) : size / 2;
    let count = Math.floor(begin / hop), peaks = null;
    return (performance, send) => {
        while ((count + 1) * hop <= performance.end) {
            const end = ++count * hop;
            const floor = hq ? -240 : -145;
            const current = (hq ? logSpectrum(performance.mono, end, pt)
                : Float32Array.from(powerSpectrum(performance.mono, end, size), power => 10 * Math.log10(power + 1e-24)))
                .map(level => clamp(level + gainDb, floor, 0));
            peaks = peaks ? peaks.map((peak, i) => Math.max(peak - 20 * hop / RATE, current[i])) : current;
            const header = hq ? 48 : 12;
            const payload = createPayload(header + current.length * 8);
            payload.f32(0, RATE);
            if (hq) {
                payload.u16(4, pt);
                payload.u32(8, hop); payload.u32(12, 1);
                payload.u32(16, end); payload.u32(24, count);
                payload.u32(28, HQ_CELLS); payload.f32(32, 20); payload.f32(36, 40000);
                payload.u32(44, Math.floor(Math.log(RATE / 40) / Math.log(2000) * (HQ_CELLS - 1)) + 1);
            } else {
                payload.u32(4, current.length); payload.u16(8, pt);
            }
            payload.floats(header, current);
            payload.floats(header + current.length * 4, peaks);
            send(4, hq ? 2 : 1, payload.view);
        }
    };
}

function scopeAnalyzer({ dt = .01, tm = 'Auto', tl = 0, te = 'Rising' }, begin) {
    const length = Math.max(1, Math.floor(RATE * dt));
    const direction = te === 'Rising' ? 1 : -1;
    let start = null, triggered = false, searched = begin + 1, waiting = begin, odd = false;

    const rangeOf = (signal, first, end) => {
        const range = { minimum: Infinity, maximum: -Infinity, minimumAt: 0, maximumAt: 0 };
        for (let i = first; i < end; i++) {
            const value = signal[i & RING - 1];
            if (value < range.minimum) { range.minimum = value; range.minimumAt = i - first; }
            if (value > range.maximum) { range.maximum = value; range.maximumAt = i - first; }
        }
        return range;
    };
    const createCapture = (bytes, count, encoding, flags) => {
        const payload = createPayload(bytes);
        payload.f32(0, RATE); payload.u32(4, length);
        payload.u16(12, count); payload.u8(14, encoding); payload.u8(15, flags);
        return payload;
    };
    const capture = signal => {
        const flags = triggered ? 1 : 0;
        if (length <= 2048) {
            const payload = createCapture(16 + length * 4, 0, 0, flags);
            for (let i = 0; i < length; i++) payload.f32(16 + i * 4, signal[start + i & RING - 1]);
            return [2, payload.view];
        }
        const envelope = length > 65536, count = envelope ? 4096 : 512;
        const payload = createCapture(envelope ? 28 + count * 8 : 16 + count * 18, count, envelope ? 2 : 1, flags);
        for (let bucket = 0; bucket < count; bucket++) {
            const first = start + Math.floor(bucket * length / count), end = start + Math.floor((bucket + 1) * length / count);
            const range = rangeOf(signal, first, end);
            if (envelope) payload.floats(28 + bucket * 8, [range.minimum, range.maximum]);
            else {
                const offset = 16 + bucket * 18;
                payload.floats(offset, [signal[first & RING - 1], range.minimum, range.maximum, signal[end - 1 & RING - 1]]);
                payload.u8(offset + 16, range.minimumAt); payload.u8(offset + 17, range.maximumAt);
            }
        }
        return [envelope ? 3 : 2, payload.view];
    };
    const roll = (signal, end) => {
        const size = Math.ceil(length / 4096);
        const first = Math.floor(Math.max(0, end - length - RATE / 10) / size), last = Math.floor((end - 1) / size);
        const payload = createCapture(28 + (last - first + 1) * 8, last - first + 1, 2, 2);
        payload.u32(16, size); payload.u32(20, end);
        for (let bucket = first; bucket <= last; bucket++) {
            const range = rangeOf(signal, bucket * size, Math.min(end, (bucket + 1) * size));
            payload.floats(28 + (bucket - first) * 8, [range.minimum, range.maximum]);
        }
        return [3, payload.view];
    };

    return ({ mono, end }, send) => {
        if (tm === 'Off') {
            start = end - length;
            send(3, ...length > 2048 ? roll(mono, end) : capture(mono));
            return;
        }
        for (; start === null && searched < end; searched++) {
            if ((mono[searched - 1 & RING - 1] - tl) * direction < 0 && (mono[searched & RING - 1] - tl) * direction >= 0) {
                start = searched; triggered = true;
            } else if (tm === 'Auto' && searched - waiting > RATE / 10) {
                start = searched; triggered = false;
            }
        }
        odd = !odd;
        if (odd || start === null || end - start < length) return;
        send(3, ...capture(mono));
        start = null;
        searched = waiting = end - TICK;
    };
}

function stereoAnalyzer({ gainDb = 0 }) {
    const gain = 10 ** (gainDb / 20);
    const envelope = new Float32Array(360);
    return ({ left, right, end }, send) => {
        const payload = createPayload(8 + TICK * 8 + 360 * 4 + 16);
        payload.f32(0, RATE); payload.u16(4, TICK);
        const decay = 10 ** (-1 / RATE);
        for (let direction = 0; direction < 360; direction++) envelope[direction] *= decay ** TICK;
        let powerLeft = 0, powerRight = 0, cross = 0, peakLeft = 0, peakRight = 0;
        for (let i = 0; i < TICK; i++) {
            const l = left[end - TICK + i & RING - 1] * gain, r = right[end - TICK + i & RING - 1] * gain;
            const x = r - l, y = l + r;
            payload.floats(8 + i * 8, [x, y]);
            const direction = (Math.round(-Math.atan2(y, x) * 360 / TAU) + 360) % 360;
            envelope[direction] = Math.max(envelope[direction], Math.hypot(x, y) * decay ** (TICK - 1 - i));
            powerLeft += l * l; powerRight += r * r; cross += l * r;
            peakLeft = Math.max(peakLeft, Math.abs(l)); peakRight = Math.max(peakRight, Math.abs(r));
        }
        const power = powerLeft + powerRight;
        payload.floats(8 + TICK * 8, envelope);
        payload.floats(8 + TICK * 8 + 1440, [powerLeft * powerRight ? clamp(cross / Math.sqrt(powerLeft * powerRight), -1, 1) : 0,
            power ? (powerRight - powerLeft) / power : 0, peakLeft, peakRight]);
        send(6, 2, payload.view);
    };
}

function notesAnalyzer(params, begin) {
    let count = Math.floor(begin / RATE / NOTE_HOP);
    // Later looks at a frame are more certain than the first one, as in the real detector.
    const detect = (notes, time, certainty) => {
        const levels = new Float32Array(440), volumes = new Float32Array(440).fill(-120), cents = new Float32Array(88);
        for (const note of notes) {
            const age = time - note.start;
            if (age < 0 || age > note.length + .04) continue;
            const pitch = pitchAt(note, time), key = Math.round(pitch) - 21;
            if (key < 0 || key > 87) continue;
            const offset = (pitch - key - 21) * 100;
            const index = key * 5 + 2 + clamp(Math.round(offset / 20), -2, 2);
            const first = .58 + .3 * (1 - Math.exp(-age / .1)) + .06 * Math.sin(time * 7 + note.midi);
            const level = age > note.length ? .3 * (1 - certainty) : first + (.95 - first) * certainty;
            if (level <= levels[index]) continue;
            levels[index] = level;
            volumes.fill(toDb(envelopeAt(note, time) + 1e-6), key * 5, key * 5 + 5);
            cents[key] = offset;
        }
        return { levels, volumes, cents };
    };
    return ({ notes, end }, send) => {
        while ((count + 1) * NOTE_HOP * RATE <= end) {
            const time = ++count * NOTE_HOP;
            const { levels, volumes, cents } = detect(notes, time, 0);
            const payload = createPayload(9192);
            payload.f32(0, RATE); payload.f32(4, time);
            payload.u16(8, 440); payload.u16(10, 21);
            payload.f32(12, NOTE_HOP); payload.u32(16, count);
            payload.u32(20, 5); payload.u32(24, 1);
            payload.floats(32, levels); payload.floats(1792, volumes); payload.floats(8840, cents);
            for (const [age, ageOffset, offset, certainty] of [[8, 28, 3552, 1], [2, 5312, 5316, .4], [4, 7076, 7080, .7]]) {
                if (count <= age) continue;
                payload.u32(ageOffset, age);
                payload.floats(offset, detect(notes, time - age * NOTE_HOP, certainty).levels);
            }
            send(24, 6, payload.view);
        }
    };
}

// Tempogram peaks at multiples of the beat: [BPM, height].
const TEMPO_PEAKS = [[40, .25], [60, .55], [80, .3], [120, 1], [160, .3], [180, .2], [240, .65], [360, .15]];

function rhythmAnalyzer({ dm = 'band' }, begin) {
    const drums = dm === 'drums', hop = RHYTHM_HOP / RATE;
    let nextOnset = 0, nextBeat = Math.ceil(begin / RATE / BEAT), committed = nextBeat;
    return ({ onsets, end, scenario }, send) => {
        const now = end / RATE;
        const payload = createPayload(2024);
        const writeTime = (offset, time, unit = hop) => {
            const position = time / unit;
            payload.u32(offset, Math.floor(position)); payload.f32(offset + 4, position % 1);
        };
        const beats = [], hits = [];
        payload.f32(0, RATE); payload.u32(4, 1); payload.u32(8, RHYTHM_HOP);
        payload.u32(12, Math.floor(now / hop)); payload.f32(16, now);
        payload.u32(36, 1); payload.u32(1496, drums ? 1 : 0);
        if (scenario.beat) {
            for (; onsets[nextOnset]?.time <= now - .03; nextOnset++) {
                if (onsets[nextOnset].time * RATE >= begin) hits.push(onsets[nextOnset]);
            }
            for (; nextBeat * BEAT <= now; nextBeat++) beats.push({ index: nextBeat, flags: 2 });
            // Beats become final one second after they sound.
            for (; committed * BEAT <= now - 1; committed++) beats.push({ index: committed, flags: 5 });
            const anchor = Math.max(0, committed - 1);
            payload.u32(32, 1); payload.f32(40, .85 + .05 * Math.sin(now)); payload.f32(44, BEAT);
            writeTime(48, anchor * BEAT); payload.u32(56, anchor); payload.f32(60, 60 / BEAT);
            payload.floats(64, Array.from({ length: 192 }, (_, bin) => TEMPO_PEAKS.reduce((level, [bpm, height], index) =>
                Math.max(level, height * (.88 + .12 * Math.sin(now * (1 + index * .3))) *
                    Math.exp(-(((bin - 48 * Math.log2(bpm / 30)) / 2.5) ** 2))), .06 + .04 * Math.sin(bin * .7 + now))));
            payload.u32(1344, 1); payload.f32(1348, BEAT);
            writeTime(1352, nextBeat * BEAT); payload.u32(1360, nextBeat);
        }
        const events = drums ? beats : [...beats, ...hits];
        payload.u32(28, events.length); payload.u32(1500, drums ? hits.length : 0);
        const writeEvent = (offset, { time, drum, velocity, index, flags = 0 }) => {
            const beat = index ?? Math.floor(time / BEAT);
            if (index === undefined && drums) writeTime(offset, time, 256 / 24000);
            else writeTime(offset, time ?? index * BEAT);
            payload.u32(offset + 8, 1); payload.u32(offset + 12, beat);
            payload.f32(offset + 16, index === undefined ? time / BEAT - beat : 0); payload.f32(offset + 20, BEAT);
            const strength = index === undefined ? .35 + .6 * velocity : 1;
            payload.f32(offset + 24, index === undefined && drums ? Math.log(strength / (1 - strength)) : strength);
            payload.u8(offset + 28, index !== undefined ? 0 : drums ? drum : HIT_BANDS[drum]); payload.u8(offset + 29, flags);
        };
        events.forEach((event, slot) => writeEvent(832 + slot * 32, event));
        if (drums) hits.forEach((event, slot) => writeEvent(1512 + slot * 32, event));
        if (scenario.beat) {
            // The committed beats and the pending ones up to the next beat fill the unused event slots.
            const pending = nextBeat + 1 - committed, history = Math.min(committed, 8);
            const header = (events.length < (drums ? hits.length : 0) ? 1344 : 2024) - 32;
            payload.u32(header, 0x31334c54); payload.u32(header + 4, 1); payload.f64(header + 8, now);
            payload.u32(header + 16, committed); payload.u32(header + 20, pending); payload.u32(header + 24, history);
            const writeBeat = (offset, index) => {
                payload.f64(offset, index * BEAT); payload.f32(offset + 8, BEAT); payload.u32(offset + 12, index + 1);
            };
            const tail = header - pending * 16;
            for (let i = 0; i < pending; i++) writeBeat(tail + i * 16, committed + i);
            for (let i = 0; i < history; i++) {
                writeBeat(tail - (history - i) * 32, committed - history + i);
                payload.u32(tail - (history - i) * 32 + 16, 1);
            }
        }
        send(28, 5, payload.view);
    };
}

// The analyzer and the display class of each item type; 3D types read the data of their 2D base.
const ANALYZERS = {
    spectrum: ['SpectrumAnalyzerPlugin', 'parseDspSpectrumTelemetryFrame',
        (params, begin, type) => spectrumAnalyzer({ ...params, hq: type === 'spectrum-3d' || params.sc === 'log-hq' }, begin)],
    // Chroma Spiral chooses its own resolution, which is 13 points at 48 kHz.
    chroma: ['ChromaSpiralPlugin', null, (params, begin) => spectrumAnalyzer({ pt: 13, hq: true }, begin)],
    oscilloscope: ['OscilloscopePlugin', 'parseDspScopeTelemetryFrame', scopeAnalyzer],
    stereo: ['StereoMeterPlugin', 'parseDspStereoFieldTelemetryFrame', stereoAnalyzer],
    notes: ['NoteSpectrogramPlugin', 'parseTelemetryFrame', notesAnalyzer],
    'rhythm-analyzer': ['RhythmAnalyzerPlugin', 'parseTelemetryFrame', rhythmAnalyzer]
};
const BASES = { 'tonnetz-3d': 'notes', 'rhythm-3d': 'rhythm-analyzer' };
const BANDS = { bass: [20, 150], mid: [150, 2000], treble: [2000, 20000] };

class SyntheticSources {
    constructor(scenario, seed) {
        this.performance = new Performance(scenario, seed);
        this.items = new Map();
        this.subscribers = new Map();
        this.references = { level: -60, bass: -60, mid: -60, treble: -60 };
        this.producer = {};
        this.audioManager = null;
        this.getMidiPresentation = () => null;
    }

    setLayout(layout) {
        const items = new Map();
        for (const { id, type, params = {} } of layout?.items ?? []) {
            const analyzer = ANALYZERS[BASES[type] ?? type.replace(/-3d$/, '')];
            if (!analyzer) continue;
            const key = JSON.stringify([type, params]);
            const existing = this.items.get(id);
            items.set(id, existing?.key === key ? existing : { key, analyzer, publish: analyzer[2](params, this.performance.end, type),
                identity: {}, sequence: 0, frame: null });
        }
        this.items = items;
    }

    // Moves the performance forward to `time` seconds.
    advance(time) {
        while (this.performance.end + TICK <= time * RATE + .5) {
            this.performance.render();
            for (const [id, item] of this.items) {
                item.publish(this.performance, (frameType, formatVersion, payload) =>
                    this.deliver(id, item, { frameType, formatVersion, sequence: item.sequence++, flags: 0, payload }));
            }
        }
    }

    deliver(id, item, frame) {
        const delivered = Object.freeze({ ...frame, source: item.identity });
        const [type, parse] = item.analyzer;
        item.frame = globalThis[type]?.prototype[parse]?.(delivered) ?? item.frame;
        for (const callback of this.subscribers.get(id) ?? []) callback(delivered, this.producer);
    }

    subscribeItem(id, callback) {
        const callbacks = this.subscribers.get(id) ?? new Set();
        this.subscribers.set(id, callbacks.add(callback));
        return () => callbacks.delete(callback);
    }

    getFrame(id) { return this.items.get(id)?.frame ?? null; }

    isCurrentSource(id, identity) { return !!identity && this.items.get(id)?.identity === identity; }

    getModulators() {
        const { mono, left, right, end, scenario } = this.performance;
        const power = powerSpectrum(mono, end, 4096), bin = RATE / 4096;
        const sum = ([low, high]) => power.slice(Math.ceil(low / bin), Math.ceil(high / bin)).reduce((total, value) => total + value, 0);
        const values = {};
        for (const [name, range] of [['level', [20, 20000]], ...Object.entries(BANDS)]) {
            const level = 10 * Math.log10(sum(range) / 3 + 1e-24);
            this.references[name] = Math.max(this.references[name], level);
            values[name] = clamp(1 + (level - this.references[name]) / 24, 0, 1);
        }
        let powerLeft = 0, powerRight = 0, cross = 0;
        for (let i = end - TICK; i < end; i++) {
            const l = left[i & RING - 1], r = right[i & RING - 1];
            powerLeft += l * l; powerRight += r * r; cross += l * r;
        }
        values.beat = scenario.beat ? (1 - end / RATE / BEAT % 1) ** 2 : 0;
        values.width = powerLeft * powerRight ? clamp(1 - Math.abs(cross) / Math.sqrt(powerLeft * powerRight), 0, 1) : 0;
        return values;
    }

    getTelemetryLeadSeconds() { return 0; }
    getSoundFontMixer() { return null; }
    getMidiEventList() { return null; }
    getStatus() { return 'ready'; }
    setVisible() {}
    dispose() { this.items.clear(); this.subscribers.clear(); }
}

// Scenarios: music, sweep, chords, hits, pan, silence. The same seed repeats the same performance.
export function createSyntheticSources({ scenario = 'music', seed = 1 } = {}) {
    return new SyntheticSources(scenario, seed);
}
