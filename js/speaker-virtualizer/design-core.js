import { buildIrAssetPayload, IR_ASSET_TOPOLOGY } from '../ir-library/ir-asset-payload.js';
import FFT from '../utils/measurement-dsp/fft.js';
import { minimumPhaseForMagnitude } from '../utils/measurement-dsp/minimum-phase.js';
import { resampleWindowedSinc } from '../utils/measurement-dsp/resample.js';
import { smoothFrequencyResponse } from '../utils/measurement-dsp/smoothing.js';
import {
    HRIR_LEAD_SAMPLES, HRIR_SAMPLE_RATE, SPEAKER_VIRTUALIZER_DEFAULTS,
    SPEAKER_VIRTUALIZER_HEAD_SIZE, SPEAKER_VIRTUALIZER_ROOM_DECAY, SPEAKER_VIRTUALIZER_SAMPLE_RATES, fdFor
} from './config.js';

import { SPEAKER_VIRTUALIZER_LAYOUTS, SURROUND_ANGLES, REAR_ANGLES, HEIGHT_ANGLES, layoutSpeakerDirection } from './layouts.js';

const DIRECT_FFT_SIZE = 4096;
const DIRECT_FRAMES = 896;
const RESAMPLE_GUARD = 96;
const MAX_IR_FRAMES = 131072;
const SPEED_OF_SOUND = 343;
const ROOM_TAIL_START = 1200;
const TONE_REFERENCE_LOW_HZ = 500;
const TONE_REFERENCE_HIGH_HZ = 2000;
const MAX_TONE_GAIN = 10 ** (12 / 20);
const SMOOTHING_SIGMA_OCTAVES = 1 / (6 * Math.sqrt(2 * Math.log(2)));

function designError(message, code) {
    return Object.assign(new Error(message), { code });
}

function numeric(value, range, fallback) {
    return Number.isFinite(value) ? Math.min(range.max, Math.max(range.min, value)) : fallback;
}

function normalizeConfig(candidate, data) {
    const defaults = SPEAKER_VIRTUALIZER_DEFAULTS;
    const sampleRate = candidate.sampleRate ?? HRIR_SAMPLE_RATE;
    if (!SPEAKER_VIRTUALIZER_SAMPLE_RATES.includes(sampleRate)) {
        throw designError('Unsupported design sample rate.', 'unsupported-sample-rate');
    }
    const head = data.heads.find(entry => entry.id === (candidate.hd ?? defaults.hd));
    const angle = candidate.sa ?? defaults.sa;
    if (!head || !data.angles.includes(angle)) {
        throw designError('HRIR data is unavailable for the selected head or angle.', 'hrir-unavailable');
    }
    return {
        sampleRate,
        hd: head.id,
        sa: angle,
        hs: numeric(candidate.hs, SPEAKER_VIRTUALIZER_HEAD_SIZE, defaults.hs),
        tc: numeric(candidate.tc, { min: 0, max: 100 }, defaults.tc),
        rm: numeric(candidate.rm, { min: 0, max: 100 }, defaults.rm),
        rd: numeric(candidate.rd, SPEAKER_VIRTUALIZER_ROOM_DECAY, defaults.rd)
    };
}

function decodeHeadPaths(data, headId, pathCount) {
    const head = data?.heads.find(entry => entry.id === headId);
    if (!head || data.sampleRate !== HRIR_SAMPLE_RATE) {
        throw designError('HRIR data is missing or has the wrong sample rate.', 'hrir-unavailable');
    }
    const bytes = globalThis.atob(head.samples);
    const { taps } = data;
    if (bytes.length !== pathCount * taps * 2 || !(head.scale > 0)) {
        throw designError('HRIR samples could not be decoded.', 'hrir-unavailable');
    }
    return Array.from({ length: pathCount }, (_, pathIndex) => {
        const start = pathIndex * taps * 2;
        return Float64Array.from({ length: taps }, (_, index) => {
            const offset = start + index * 2;
            const bits = bytes.charCodeAt(offset) | bytes.charCodeAt(offset + 1) << 8;
            const sample = bits >= 0x8000 ? bits - 0x10000 : bits;
            return sample * head.scale;
        });
    });
}

export function decodeSpeakerVirtualizerHead(data, headId) {
    const paths = decodeHeadPaths(data, headId, data.angles.length * 4);
    return new Map(data.angles.map((angle, index) => [angle, paths.slice(index * 4, index * 4 + 4)]));
}

export function findHrirOnset(samples) {
    // Quiet precursors in the measured responses can cross an amplitude
    // threshold before the wavefront. Use a fraction of total energy instead.
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    if (energy === 0) throw designError('The head response contains no signal.', 'hrir-unavailable');
    const threshold = energy * 0.15;
    let accumulated = 0;
    for (let index = 0; index < samples.length; index += 1) {
        const sampleEnergy = samples[index] * samples[index];
        if (accumulated + sampleEnergy >= threshold) {
            return index - 0.5 + (threshold - accumulated) / sampleEnergy;
        }
        accumulated += sampleEnergy;
    }
    return samples.length - 1;
}

function magnitudeOf(spectrum) {
    return spectrum.real.map((real, bin) => Math.hypot(real, spectrum.imag[bin]));
}

function spectrumFromMagnitude(magnitude, phase, delay = 0) {
    const half = magnitude.length - 1;
    const real = new Float64Array(half + 1);
    const imag = new Float64Array(half + 1);
    for (let bin = 0; bin <= half; bin += 1) {
        const angle = phase[bin] - Math.PI * bin * delay / half;
        real[bin] = magnitude[bin] * Math.cos(angle);
        imag[bin] = magnitude[bin] * Math.sin(angle);
    }
    imag[0] = 0;
    imag[half] = 0;
    return { real, imag };
}

function createDirectSpectra(hrirs, headSize, fft, referencePaths = [0, 0, 3, 3]) {
    const onsets = hrirs.map(findHrirOnset);
    return hrirs.map((hrir, path) => {
        const ipsilateral = referencePaths[path];
        const relativeDelay = (onsets[path] - onsets[ipsilateral]) * headSize / 100;
        const magnitude = magnitudeOf(fft.realTransform(hrir));
        const phase = minimumPhaseForMagnitude(magnitude, fft);
        const minimumPhase = spectrumFromMagnitude(magnitude, phase);
        const reconstructedOnset = findHrirOnset(fft.inverseRealTransform(minimumPhase.real, minimumPhase.imag));
        return spectrumFromMagnitude(magnitude, phase, HRIR_LEAD_SAMPLES + relativeDelay - reconstructedOnset);
    });
}

function centerEarPower(spectra) {
    const [ll, lr, rl, rr] = spectra;
    return ll.real.map((left, bin) => (
        (left + rl.real[bin]) ** 2 + (ll.imag[bin] + rl.imag[bin]) ** 2 +
        (lr.real[bin] + rr.real[bin]) ** 2 + (lr.imag[bin] + rr.imag[bin]) ** 2
    ) / 2);
}

function midBandPower(power) {
    const binSize = HRIR_SAMPLE_RATE / (2 * (power.length - 1));
    const firstBin = Math.ceil(TONE_REFERENCE_LOW_HZ / binSize);
    const lastBin = Math.floor(TONE_REFERENCE_HIGH_HZ / binSize);
    let sum = 0;
    for (let bin = firstBin; bin <= lastBin; bin += 1) sum += power[bin];
    return sum / (lastBin - firstBin + 1);
}

function stereoPinkNoisePower(spectra, fftSize) {
    // Equal parts shared and independent noise give an L/R correlation of 0.5.
    // Weight by 1/f so each octave contributes equally to the input power.
    const shared = centerEarPower(spectra);
    const binHz = HRIR_SAMPLE_RATE / fftSize;
    const last = Math.floor(16000 / binHz);
    let power = 0;
    let weight = 0;
    for (let bin = Math.ceil(40 / binHz); bin <= last; bin++) {
        let independent = 0;
        for (const { real, imag } of spectra) {
            independent += real[bin] ** 2 + imag[bin] ** 2;
        }
        power += (shared[bin] + independent / 2) / (2 * bin);
        weight += 1 / bin;
    }
    return power / weight;
}

function createToneCorrection(spectra, amount, fft) {
    if (amount === 0) return null;
    const power = centerEarPower(spectra);
    const referencePower = midBandPower(power);
    const binSize = HRIR_SAMPLE_RATE / fft.size;
    const response = Array.from(power.subarray(1), (value, index) => [(index + 1) * binSize, value]);
    const smoothedPower = smoothFrequencyResponse(response, SMOOTHING_SIGMA_OCTAVES);
    const magnitude = power.map((_, bin) => {
        const target = Math.sqrt(referencePower / Math.max(1e-12, smoothedPower[Math.max(0, bin - 1)][1]));
        return Math.min(MAX_TONE_GAIN, target) ** (amount / 100);
    });
    return spectrumFromMagnitude(magnitude, minimumPhaseForMagnitude(magnitude, fft));
}

function renderDirect(spectra, correction, fft) {
    return spectra.map(({ real, imag }) => {
        if (correction) {
            for (let bin = 0; bin < real.length; bin += 1) {
                const correctedReal = real[bin] * correction.real[bin] - imag[bin] * correction.imag[bin];
                imag[bin] = real[bin] * correction.imag[bin] + imag[bin] * correction.real[bin];
                real[bin] = correctedReal;
            }
        }
        const response = fft.inverseRealTransform(real, imag).slice(0, DIRECT_FRAMES);
        // Window the fractional-delay tails well away from the direct wavefront.
        for (let index = 0; index < 64; index += 1) {
            response[index] *= 0.5 - 0.5 * Math.cos(Math.PI * index / 64);
        }
        for (let offset = 0; offset < 128; offset += 1) {
            response[DIRECT_FRAMES - 1 - offset] *= 0.5 - 0.5 * Math.cos(Math.PI * offset / 128);
        }
        return response;
    });
}

function reflectionPaths(angle, height = 0) {
    const azimuth = angle * Math.PI / 180;
    const elevation = height * Math.PI / 180;
    const distance = 1.5;
    const horizontal = distance * Math.cos(elevation);
    const x = horizontal * Math.sin(azimuth);
    const y = horizontal * Math.cos(azimuth);
    const z = distance * Math.sin(elevation);
    // Ear-height speakers in a room with a 2.7 m ceiling, 4.7 m width
    // and a wall 1.9 m behind the listener. Each virtual image adds one echo.
    return [
        [x, y, -2.4 - z, 0.28], [x, y, 3 - z, 0.22],
        [4.7 - x, y, z, 0.33], [-4.7 - x, y, z, 0.33],
        [x, -3.8 - y, z, 0.27]
    ].map(([imageX, imageY, imageZ, reflection]) => {
        const length = Math.hypot(imageX, imageY, imageZ);
        return {
            angle: Math.atan2(imageX, imageY) * 180 / Math.PI,
            height: Math.atan2(imageZ, Math.hypot(imageX, imageY)) * 180 / Math.PI,
            delay: Math.round((length - distance) * HRIR_SAMPLE_RATE / SPEED_OF_SOUND),
            gain: reflection * distance / length
        };
    });
}

function addReflections(output, config, angles, getDirect) {
    for (let input = 0; input < 2; input += 1) {
        for (const reflection of reflectionPaths(input === 0 ? config.sa : -config.sa)) {
            const bearing = Math.abs(reflection.angle);
            const nearestAngle = angles.reduce((nearest, angle) =>
                Math.abs(bearing - angle) < Math.abs(bearing - nearest) ? angle : nearest);
            const hrirs = getDirect(nearestAngle);
            const firstPath = reflection.angle >= 0 ? 0 : 2;
            const gain = reflection.gain * config.rm / 100;
            for (let ear = 0; ear < 2; ear += 1) {
                const channel = output[2 * input + ear];
                const response = hrirs[firstPath + ear];
                for (let index = 0; index < response.length; index += 1) {
                    channel[reflection.delay + index] += response[index] * gain;
                }
            }
        }
    }
}

function createRoomColor(hrirs) {
    const fft = new FFT(512);
    const power = new Float64Array(fft.size / 2 + 1);
    for (const paths of hrirs.values()) {
        for (const path of paths) {
            const { real, imag } = fft.realTransform(path);
            for (let bin = 0; bin < power.length; bin += 1) {
                power[bin] += real[bin] ** 2 + imag[bin] ** 2;
            }
        }
    }
    const magnitude = power.map(value => Math.sqrt(value / (4 * hrirs.size)));
    const { real, imag } = spectrumFromMagnitude(magnitude, minimumPhaseForMagnitude(magnitude, fft));
    const color = fft.inverseRealTransform(real, imag).slice(0, 64);
    for (let index = 48; index < color.length; index += 1) {
        color[index] *= 0.5 + 0.5 * Math.cos(Math.PI * (index - 48) / 15);
    }
    const norm = Math.sqrt(color.reduce((energy, sample) => energy + sample * sample, 0));
    return color.map(value => value / norm);
}

function createNoise(seed, length) {
    let state = seed;
    return Float64Array.from({ length }, () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return ((state >>> 0) / 0x80000000 - 1) * Math.sqrt(3);
    });
}

function addDiffuseTail(output, direct, hrirs, config, frames) {
    const color = createRoomColor(hrirs);
    const envelope = Float64Array.from({ length: frames }, (_, index) => {
        const fadeIn = Math.min(1, index / 288);
        const fadeOut = Math.min(1, (frames - 1 - index) / 128);
        return fadeIn * fadeOut * 10 ** (-3 * index / frames);
    });
    const directEnergy = direct.reduce((total, path) =>
        total + path.reduce((energy, sample) => energy + sample * sample, 0), 0) / 4;
    const envelopeEnergy = envelope.reduce((energy, value) => energy + value * value, 0);
    const gain = 0.5 * config.rm / 100 * Math.sqrt(directEnergy / envelopeEnergy);
    const seeds = [0x40c7f2a1, 0xa83799e3, 0x280b912b, 0x63d84f21];
    for (let path = 0; path < 4; path += 1) {
        const whiteNoise = createNoise(seeds[path], frames + color.length - 1);
        for (let index = 0; index < frames; index += 1) {
            let coloredSample = 0;
            for (let tap = 0; tap < color.length; tap += 1) {
                coloredSample += whiteNoise[index + color.length - 1 - tap] * color[tap];
            }
            output[path][ROOM_TAIL_START + index] += coloredSample * gain * envelope[index];
        }
    }
}

function nextPowerOfTwo(value) {
    return 2 ** Math.ceil(Math.log2(value));
}

function placeResponse(samples, offset, taps, gain) {
    const channel = new Float32Array(taps);
    const end = Math.min(samples.length, taps - offset);
    for (let index = Math.max(0, -offset); index < end; index += 1) {
        channel[index + offset] = samples[index] * gain;
    }
    return channel;
}

export function designSpeakerVirtualizer(candidate, data, multichannelData) {
    if (candidate.ly && candidate.ly !== '2.0') return designMultichannel(candidate, data, multichannelData);
    const config = normalizeConfig(candidate, data);
    const hrirs = decodeSpeakerVirtualizerHead(data, config.hd);
    const fft = new FFT(DIRECT_FFT_SIZE);
    const spectra = createDirectSpectra(hrirs.get(config.sa), config.hs, fft);
    const correction = createToneCorrection(spectra, config.tc, fft);
    const direct = renderDirect(spectra, correction, fft);
    const tailFrames = config.rm > 0 ? Math.round(config.rd * HRIR_SAMPLE_RATE / 1000) : 0;
    const frames = (tailFrames ? ROOM_TAIL_START + tailFrames : DIRECT_FRAMES) + RESAMPLE_GUARD;
    const taps = nextPowerOfTwo(Math.round(frames * config.sampleRate / HRIR_SAMPLE_RATE));
    if (taps > MAX_IR_FRAMES) {
        throw designError('The speaker virtualizer filter exceeds the maximum length.', 'filter-too-long');
    }
    const output = direct.map(response => {
        const channel = new Float64Array(frames);
        channel.set(response);
        return channel;
    });
    if (tailFrames) {
        const directByAngle = new Map([[config.sa, direct]]);
        addReflections(output, config, data.angles, angle => {
            if (!directByAngle.has(angle)) {
                directByAngle.set(angle, renderDirect(createDirectSpectra(hrirs.get(angle), config.hs, fft), correction, fft));
            }
            return directByAngle.get(angle);
        });
        addDiffuseTail(output, direct, hrirs, config, tailFrames);
    }
    const normalizationFft = frames <= fft.size ? fft : new FFT(nextPowerOfTwo(frames));
    const power = stereoPinkNoisePower(output.map(path => normalizationFft.realTransform(path)), normalizationFft.size);
    if (!(power > 1e-12)) throw designError('The head response has no usable level.', 'hrir-unavailable');
    // The sinc resampler preserves the waveform amplitude. Scale the tap sum
    // with the inverse rate ratio to preserve the filter's frequency response.
    const gain = HRIR_SAMPLE_RATE / config.sampleRate / Math.sqrt(power);
    const resampled = output.map(path => resampleWindowedSinc(path, HRIR_SAMPLE_RATE, config.sampleRate));
    const offsets = [0, 3].map(path => {
        const reference = tailFrames
            ? resampleWindowedSinc(direct[path], HRIR_SAMPLE_RATE, config.sampleRate)
            : resampled[path];
        // The resampler's bandwidth changes the sampled energy crossing. A
        // common integer shift fixes this without changing interaural timing.
        return fdFor(config.sampleRate) - Math.round(findHrirOnset(reference));
    });
    const channels = resampled.map((path, pathIndex) =>
        placeResponse(path, offsets[pathIndex < 2 ? 0 : 1], taps, gain));
    const payload = buildIrAssetPayload({ channels, sampleRate: config.sampleRate, topology: IR_ASSET_TOPOLOGY.trueStereo });
    return { payload, taps, config };
}

function decodeDirections(data, headId, stereoHrirs) {
    const result = new Map();
    for (const [angle, paths] of stereoHrirs) {
        result.set(`${angle},0`, { angle, height: 0, paths: paths.slice(0, 2) });
        result.set(`${-angle},0`, { angle: -angle, height: 0, paths: paths.slice(2) });
    }
    if (!data?.directions) throw designError('Multichannel HRIR data is missing.', 'hrir-unavailable');
    const { directions } = data;
    const paths = decodeHeadPaths(data, headId, directions.length * 2);
    directions.forEach(([angle, height], index) => {
        result.set(`${angle},${height}`, { angle, height, paths: paths.slice(index * 2, index * 2 + 2) });
    });
    return result;
}

function nearestDirection(directions, angle, height) {
    const radians = Math.PI / 180;
    const elevation = height * radians;
    let nearest, best = -Infinity;
    for (const direction of directions.values()) {
        const candidateElevation = direction.height * radians;
        const score = Math.sin(elevation) * Math.sin(candidateElevation) +
            Math.cos(elevation) * Math.cos(candidateElevation) * Math.cos((angle - direction.angle) * radians);
        if (score > best) {
            best = score;
            nearest = direction;
        }
    }
    return nearest;
}

function referencePaths(angle) {
    return angle > 0 ? [0, 0] : angle < 0 ? [1, 1] : [0, 1];
}

function designMultichannel(candidate, data, multichannelData) {
    const config = normalizeConfig(candidate, data);
    const layout = SPEAKER_VIRTUALIZER_LAYOUTS[candidate.ly];
    if (!Array.isArray(layout)) throw designError('Unsupported speaker layout.', 'invalid-layout');
    config.ly = candidate.ly;
    config.su = SURROUND_ANGLES.includes(candidate.su) ? candidate.su : SPEAKER_VIRTUALIZER_DEFAULTS.su;
    config.ra = REAR_ANGLES.includes(candidate.ra) ? candidate.ra : SPEAKER_VIRTUALIZER_DEFAULTS.ra;
    config.ha = HEIGHT_ANGLES.includes(candidate.ha) ? candidate.ha : SPEAKER_VIRTUALIZER_DEFAULTS.ha;
    const speakers = layout.filter(speaker => speaker !== 'LFE').map(speaker => ({
        inputSlot: layout.indexOf(speaker), direction: layoutSpeakerDirection(speaker, config)
    }));
    const hrirs = decodeSpeakerVirtualizerHead(data, config.hd);
    const directions = decodeDirections(multichannelData, config.hd, hrirs);
    const fft = new FFT(DIRECT_FFT_SIZE);
    const spectra = createDirectSpectra(hrirs.get(config.sa), config.hs, fft);
    const correction = createToneCorrection(spectra, config.tc, fft);
    const front = renderDirect(spectra, correction, fft);
    const directByDirection = new Map([[`${config.sa},0`, front.slice(0, 2)], [`${-config.sa},0`, front.slice(2)]]);
    const getDirect = (angle, height) => {
        const key = `${angle},${height}`;
        if (!directByDirection.has(key)) {
            const { paths } = directions.get(key);
            directByDirection.set(key, renderDirect(createDirectSpectra(paths, config.hs, fft, referencePaths(angle)), correction, fft));
        }
        return directByDirection.get(key);
    };
    const tailFrames = config.rm > 0 ? Math.round(config.rd * HRIR_SAMPLE_RATE / 1000) : 0;
    const roomPaths = tailFrames ? speakers.map(({ direction }) => reflectionPaths(...direction)) : [];
    const latestReflection = roomPaths.flat().reduce((delay, reflection) => Math.max(delay, reflection.delay), 0);
    const earlyFrames = DIRECT_FRAMES + latestReflection + RESAMPLE_GUARD;
    const taps = nextPowerOfTwo(Math.round(earlyFrames * config.sampleRate / HRIR_SAMPLE_RATE));
    const direct = speakers.map(({ direction }) => getDirect(...direction));
    const output = direct.map(pair => pair.map(response => {
        const channel = new Float64Array(earlyFrames);
        channel.set(response);
        return channel;
    }));
    roomPaths.forEach((reflections, speaker) => {
        for (const reflection of reflections) {
            const { angle, height } = nearestDirection(directions, reflection.angle, reflection.height);
            const hrirs = getDirect(angle, height);
            const gain = reflection.gain * config.rm / 100;
            for (let ear = 0; ear < 2; ear++) {
                for (let index = 0; index < hrirs[ear].length; index++) {
                    output[speaker][ear][reflection.delay + index] += hrirs[ear][index] * gain;
                }
            }
        }
    });
    const frames = tailFrames ? ROOM_TAIL_START + tailFrames + RESAMPLE_GUARD : earlyFrames;
    const tail = tailFrames ? Array.from({ length: 4 }, () => new Float64Array(frames)) : null;
    if (tail) addDiffuseTail(tail, front, hrirs, config, tailFrames);
    const normalizationFft = frames <= fft.size ? fft : new FFT(nextPowerOfTwo(frames));
    const frontForNormalization = output.slice(0, 2).flat().map((channel, index) => {
        if (!tail) return channel;
        return tail[index].map((sample, i) => sample + (channel[i] ?? 0));
    });
    const power = stereoPinkNoisePower(frontForNormalization.map(path => normalizationFft.realTransform(path)), normalizationFft.size);
    if (!(power > 1e-12)) throw designError('The head response has no usable level.', 'hrir-unavailable');
    const gain = HRIR_SAMPLE_RATE / config.sampleRate / Math.sqrt(power);
    const offsets = direct.map((pair, speaker) => referencePaths(speakers[speaker].direction[0]).map(ear =>
        fdFor(config.sampleRate) - Math.round(findHrirOnset(resampleWindowedSinc(pair[ear], HRIR_SAMPLE_RATE, config.sampleRate)))));
    const render = (path, offset, taps) => placeResponse(
        resampleWindowedSinc(path, HRIR_SAMPLE_RATE, config.sampleRate), offset, taps, gain);
    const channels = [0, 1].flatMap(ear => output.map((pair, index) => render(pair[ear], offsets[index][ear], taps)));
    const paths = speakers.flatMap(({ inputSlot }, index) => [0, 1].map(ear => ({
        inputSlot, outputSlot: ear, irChannel: ear * speakers.length + index
    })));
    const payload = buildIrAssetPayload({ channels, sampleRate: config.sampleRate, topology: IR_ASSET_TOPOLOGY.matrix, paths });
    const tailTaps = tail ? nextPowerOfTwo(Math.round(frames * config.sampleRate / HRIR_SAMPLE_RATE)) : 0;
    const tailPayload = tail && buildIrAssetPayload({
        channels: tail.map((path, index) => render(path, offsets[index < 2 ? 0 : 1][index % 2], tailTaps)),
        sampleRate: config.sampleRate, topology: IR_ASSET_TOPOLOGY.trueStereo
    });
    // LFE uses the average DC gain of the center speaker, with no HRTF or room tail.
    const center = direct[2].map((path, ear) => render(path, offsets[2][ear], taps));
    const lfeGain = center.reduce((sum, channel) => sum + Math.abs(channel.reduce((sum, sample) => sum + sample, 0)), 0) / 2;
    return { payload, taps, tailPayload, tailTaps, config, lfeGain };
}
