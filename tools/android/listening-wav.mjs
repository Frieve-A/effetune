import { open, readFile, unlink } from 'node:fs/promises';

export const RATE = 48000;
export const PILOTS = [850, 1350];
const seconds = 8 * 60;
const pcmGuid = Buffer.from('0100000000001000800000aa00389b71', 'hex');

// Each component is an integer multiple of 50 Hz, so each source second repeats
// its own 20 ms waveform exactly 50 times, including the final stereo sample.
function signalSecond(second, block, output) {
    const frequencies = [...PILOTS, 2100 + 50 * (second % 32), 4200 + 50 * Math.floor(second / 32)];
    for (let frame = 0; frame < RATE / 50; frame++) {
        const phase = 2 * Math.PI * frame / RATE;
        const value = 0.1 * (Math.cos(phase * frequencies[0]) + Math.cos(phase * frequencies[1]))
            + 0.04 * (Math.cos(phase * frequencies[2]) + Math.cos(phase * frequencies[3]));
        const pcm = Math.round(value * 32768);
        block.writeInt16LE(pcm, 4 * frame);
        block.writeInt16LE(pcm, 4 * frame + 2);
    }
    output.fill(block);
}

export async function generateWavs(signalPath, silencePath) {
    const header = Buffer.alloc(44);
    const bytes = RATE * seconds * 4;
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + bytes, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(2, 22);
    header.writeUInt32LE(RATE, 24);
    header.writeUInt32LE(RATE * 4, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(bytes, 40);
    const created = [];
    try {
        try {
            for (const path of [signalPath, silencePath]) created.push({ path, file: await open(path, 'wx') });
            const [signal, silence] = created.map(item => item.file);
            await signal.writeFile(header);
            await silence.writeFile(header);
            await silence.truncate(header.length + bytes);
            const block = Buffer.alloc(4 * RATE / 50);
            const output = Buffer.alloc(4 * RATE);
            for (let second = 0; second < seconds; second++) {
                signalSecond(second, block, output);
                await signal.writeFile(output);
            }
        } finally {
            await Promise.all(created.map(item => item.file.close()));
        }
    } catch (error) {
        await Promise.all(created.map(item => unlink(item.path)));
        throw error;
    }
}

export async function readPcmWav(path) {
    const input = await readFile(path);
    const tag = offset => input.toString('latin1', offset, offset + 4);
    if (input.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Expected a RIFF WAVE recording.');
    const limit = 8 + input.readUInt32LE(4);
    if (limit > input.length) throw new Error('Incomplete RIFF WAVE recording.');
    let format, data;
    for (let p = 12; p < limit;) {
        if (p + 8 > limit) throw new Error('Incomplete WAVE chunk header.');
        const size = input.readUInt32LE(p + 4);
        const first = p + 8;
        if (first + size > limit) throw new Error('Incomplete WAVE chunk.');
        if (tag(p) === 'fmt ') {
            if (format || size < 16) throw new Error('Invalid WAVE format chunk.');
            const encoding = input.readUInt16LE(first);
            const bits = input.readUInt16LE(first + 14);
            const count = input.readUInt16LE(first + 2);
            const sampleRate = input.readUInt32LE(first + 4);
            const stride = input.readUInt16LE(first + 12);
            let validBits = bits;
            if (encoding === 65534 && size >= 40 && input.readUInt16LE(first + 16) >= 22
                && input.subarray(first + 24, first + 40).equals(pcmGuid)) {
                validBits = input.readUInt16LE(first + 18);
            } else if (encoding !== 1) throw new Error('Use an integer PCM WAVE recording.');
            if (![8, 16, 24, 32].includes(bits) || validBits <= 0 || validBits > bits || ![1, 2].includes(count)
                || stride !== count * bits / 8) throw new Error('Use mono or stereo 8-, 16-, 24- or 32-bit integer PCM.');
            if (sampleRate < 12000 || sampleRate > 384000 || sampleRate % 50 !== 0) {
                throw new Error('Use a recording rate with whole 20 ms windows, such as 44100, 48000 or 96000 Hz.');
            }
            format = { count, sampleRate, bits, validBits, stride };
        } else if (tag(p) === 'data') {
            if (data) throw new Error('Expected one WAVE data chunk.');
            data = { first, size };
        }
        p = first + size + (size % 2);
    }
    if (!format || !data || !data.size || data.size % format.stride !== 0) throw new Error('Expected complete PCM sample frames.');
    const { count, sampleRate, bits, validBits, stride } = format;
    const frames = data.size / stride;
    const channels = Array.from({ length: count }, () => new Float32Array(frames));
    const width = bits / 8, padding = 2 ** (bits - validBits), rail = 2 ** (validBits - 1);
    let p = data.first;
    for (let frame = 0; frame < frames; frame++) {
        for (let ch = 0; ch < count; ch++, p += width) {
            const raw = bits === 8 ? input[p] - 128 : input.readIntLE(p, width);
            const value = Math.floor(raw / padding);
            // Reserve ±1 for exact integer rails, even when 32-bit samples round to float32.
            const scaled = Math.max(-1 + 2 ** -24, Math.min(1 - 2 ** -24, value / rail));
            channels[ch][frame] = value === rail - 1 ? 1 : value === -rail ? -1 : scaled;
        }
    }
    return { sampleRate, channels, frames };
}
