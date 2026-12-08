const ANALOG_METER_FRAME_TYPE = 27;
const ANALOG_METER_TELEMETRY_VERSION = 1;
const ANALOG_METER_MODES = Object.freeze([
    'VU', 'PPM', 'RMS', 'Sample Peak', 'True Peak', 'Loudness', 'Custom'
]);
const ANALOG_METER_LOUDNESS_MODE = 5;
const ANALOG_METER_PPM_SCALES = Object.freeze(['DIN', 'BBC', 'dB']);
const ANALOG_METER_DETECTORS = Object.freeze(['Average Rectified', 'RMS', 'Sample Peak', 'True Peak']);
const ANALOG_METER_DIALS = Object.freeze(['VU', 'DIN', 'BBC', 'dB', 'dBFS']);
const ANALOG_METER_PPM_BBC = 1;
const ANALOG_METER_MAX_CHANNELS = 16;
const ANALOG_METER_MAX_COLUMNS = 4;
const ANALOG_METER_MOBILE_COLUMNS = 2;
const ANALOG_METER_SILENCE_DB = -200;
const ANALOG_METER_ARC_DEGREES = 50;
const ANALOG_METER_DANGER_COLOR = '#b91c1c'; // theme-allow: Fallback before the theme stylesheet resolves.
const ANALOG_METER_DEFAULTS = Object.freeze({
    md: 'VU', it: 0.3, at: 5, rt: 1.5, rl: -14, rg: 40, sc: 0, ph: 1, ln: 0, tg: -23, ls: 0,
    de: 'Average Rectified', nr: 300, os: 1.25, dc: 0
});
// Each system preset is a complete record: keys it does not name keep their defaults.
const analogMeterPreset = (id, label, params) =>
    Object.freeze({ id, label, params: Object.freeze({ ...ANALOG_METER_DEFAULTS, ...params }) });
const ANALOG_METER_SYSTEM_PRESETS = Object.freeze([
    analogMeterPreset('studio-vu', 'Studio VU (-18 dBFS)', { rl: -18 }),
    analogMeterPreset('smpte-vu', 'SMPTE VU (-20 dBFS)', { rl: -20 }),
    analogMeterPreset('hot-vu', 'Hot VU (-14 dBFS)', { rl: -14 }),
    analogMeterPreset('loud-master-vu', 'Loud Master VU (-8 dBFS)', { rl: -8 }),
    analogMeterPreset('din-ppm', 'DIN PPM', { md: 'PPM', rl: -18, rg: 50, ph: 0 }),
    analogMeterPreset('bbc-ppm', 'BBC PPM', { md: 'PPM', at: 10, rt: 2.33, rl: -18, sc: 1, ph: 0 }),
    analogMeterPreset('nagra-modulometer', 'Nagra Modulometer', { md: 'PPM', at: 7.5, rl: -18, sc: 2, rg: 30, ph: 0 }),
    // RMS dials span rl - rg to 0 dBFS, so these ranges put the bottom at -60 dBFS.
    analogMeterPreset('k-20', 'K-20', { md: 'RMS', rl: -20, rg: 40 }),
    analogMeterPreset('k-14', 'K-14', { md: 'RMS', rl: -14, rg: 46 }),
    analogMeterPreset('k-12', 'K-12', { md: 'RMS', rl: -12, rg: 48 }),
    analogMeterPreset('digital-peak', 'Digital Peak', { md: 'Sample Peak', rg: 60, ph: 2 }),
    analogMeterPreset('true-peak-clip-watch', 'True Peak Clip Watch', { md: 'True Peak', rg: 20, ph: 10 }),
    analogMeterPreset('ebu-r128', 'EBU R128 (-23 LUFS)', { md: 'Loudness' }),
    analogMeterPreset('ebu-r128-wide', 'EBU R128 +18 Scale', { md: 'Loudness', ls: 1 }),
    analogMeterPreset('tv-24-lkfs', 'TV (-24 LKFS)', { md: 'Loudness', tg: -24 }),
    analogMeterPreset('streaming-14-lufs', 'Streaming (-14 LUFS)', { md: 'Loudness', tg: -14, ln: 1 }),
    analogMeterPreset('streaming-16-lufs', 'Streaming (-16 LUFS)', { md: 'Loudness', tg: -16, ln: 1 }),
    analogMeterPreset('bouncy-vu', 'Bouncy VU', { md: 'Custom', os: 15 }),
    analogMeterPreset('slow-rms', 'Slow RMS', { md: 'Custom', de: 'RMS', it: 3, nr: 1000, os: 0, dc: 3, rl: -18, rg: 42 }),
    analogMeterPreset('fast-peak', 'Fast Peak', { md: 'Custom', de: 'True Peak', rt: 0.5, nr: 10, os: 0, dc: 4, rg: 40 })
]);
// Modes in which each parameter can change the reading or the display.
const ANALOG_METER_ACTIVE_MODES = Object.freeze({
    it: ['RMS', 'Custom'],
    at: ['PPM'],
    rt: ['PPM', 'Sample Peak', 'True Peak', 'Custom'],
    rl: ['VU', 'PPM', 'RMS', 'Custom'],
    rg: ['PPM', 'RMS', 'Sample Peak', 'True Peak', 'Custom'],
    sc: ['PPM'],
    ph: ['PPM', 'RMS', 'Sample Peak', 'True Peak', 'Custom'],
    ln: ['Loudness'],
    tg: ['Loudness'],
    ls: ['Loudness'],
    de: ['Custom'], nr: ['Custom'], os: ['Custom'], dc: ['Custom']
});

function isAnalogMeterParameterActive(key, params) {
    if (params.md === 'Custom') {
        if (key === 'it') return params.de === 'RMS';
        if (key === 'rt') return params.de === 'Sample Peak' || params.de === 'True Peak';
        if (key === 'rl') return params.dc !== 4;
        if (key === 'rg') return params.dc === 1 || params.dc === 3 || params.dc === 4;
    }
    // The BBC dial has fixed marks 1 to 7, so Range has nothing to set there.
    if (key === 'rg' && params.md === 'PPM' && params.sc === ANALOG_METER_PPM_BBC) return false;
    return ANALOG_METER_ACTIVE_MODES[key].includes(params.md);
}

function isAnalogMeterParameterVisible(key, params) {
    // Custom keeps every applicable control in place while detector and dial choices disable it.
    return params.md === 'Custom' ? ANALOG_METER_ACTIVE_MODES[key].includes('Custom')
        : isAnalogMeterParameterActive(key, params);
}

function analogMeterLinearTicks(min, max, step, extra = [], unlabeled = []) {
    const values = new Set(extra);
    for (let value = Math.ceil(min / step) * step; value <= max + 1e-9; value += step) values.add(value);
    return [...values].filter(value => value >= min - 1e-9 && value <= max + 1e-9)
        .sort((a, b) => a - b)
        .map(value => ({ value, label: unlabeled.includes(value) ? '' : String(value) }));
}

function analogMeterSigned(value) {
    return `${value > 0 ? '+' : ''}${value.toFixed(1)}`;
}

// Maps detector dB readings onto the dial of each mode (plan section 2.4).
function analogMeterScale(mode, params = ANALOG_METER_DEFAULTS) {
    let style = mode === 'PPM' ? `PPM ${ANALOG_METER_PPM_SCALES[params.sc]}` : mode;
    if (mode === 'Custom') {
        style = ['VU', 'PPM DIN', 'PPM BBC', 'RMS',
            params.de === 'True Peak' ? 'True Peak' : 'Sample Peak'][params.dc];
    }
    const rl = params.rl;
    const rg = params.rg;
    const base = { reference: null, redFrom: null, toLabel: db => db, position: null };
    let scale;
    if (style === 'VU') {
        const full = 10 ** (3 / 20);
        scale = {
            ...base, unit: 'VU', min: -20, max: 3, reference: 0, redFrom: 0,
            toLabel: db => db - rl,
            // A VU dial is linear in voltage.
            position: vu => 10 ** (vu / 20) / full,
            ticks: [-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3]
                .map(value => ({ value, label: value === -1 || value === 1 ? '' : String(value) })),
            format: vu => `${analogMeterSigned(vu)} VU`
        };
    } else if (style === 'PPM dB') {
        scale = {
            ...base, unit: 'dB', min: -rg, max: 5, reference: 0, redFrom: 0,
            toLabel: db => db - rl,
            ticks: analogMeterLinearTicks(-rg, 5, rg > 30 ? 10 : 5, [0, 5]),
            format: value => `${analogMeterSigned(value)} dB`
        };
    } else if (style === 'PPM DIN') {
        scale = {
            ...base, unit: 'dB', min: -rg, max: 5, reference: -9, redFrom: 0,
            toLabel: db => db - (rl + 9),
            ticks: analogMeterLinearTicks(-rg, 5, 10, [-9, -5, 0, 5], [-10]),
            format: value => `${analogMeterSigned(value)} dB`
        };
    } else if (style === 'PPM BBC') {
        scale = {
            ...base, unit: '', min: 1, max: 7, reference: 4, redFrom: 6,
            // Marks 2 to 7 are 4 dB apart and mark 1 is 6 dB below mark 2.
            toLabel: db => {
                const relative = db - rl;
                return relative >= -8 ? 4 + relative / 4 : 2 + (relative + 8) / 6;
            },
            ticks: [1, 2, 3, 4, 5, 6, 7].map(value => ({ value, label: String(value) })),
            format: mark => `Mark ${mark < 0 ? '0.0' : mark.toFixed(1)}`
        };
    } else if (style === 'RMS') {
        scale = {
            ...base, unit: 'dB', min: -rg, max: -rl, reference: 0,
            toLabel: db => db - rl,
            ticks: analogMeterLinearTicks(-rg, -rl, 10, [0]),
            format: value => `${analogMeterSigned(value)} dB`
        };
    } else if (style === 'Sample Peak' || style === 'True Peak') {
        const unit = style === 'True Peak' ? 'dBTP' : 'dBFS';
        scale = {
            ...base, unit, min: -rg, max: 0,
            ticks: analogMeterLinearTicks(-rg, 0, rg > 30 ? 10 : 5),
            format: value => `${analogMeterSigned(value)} ${unit}`
        };
    } else {
        const wide = params.ls === 1;
        const tg = params.tg;
        const low = wide ? -36 : -18;
        const high = wide ? 18 : 9;
        scale = {
            ...base, unit: 'LUFS', min: tg + low, max: tg + high,
            reference: tg,
            // Ticks are counted from Target so it never collides with a neighbouring mark.
            ticks: analogMeterLinearTicks(low, high, wide ? 6 : 3)
                .map(({ value }) => ({ value: value + tg, label: String(value + tg) })),
            format: value => `${value.toFixed(1)} LUFS`
        };
    }
    const linear = value => (value - scale.min) / (scale.max - scale.min);
    const position = scale.position ?? linear;
    scale.valuePosition = value => {
        const result = position(value);
        return result < 0 ? 0 : (result > 1 ? 1 : result);
    };
    scale.dbPosition = db => scale.valuePosition(scale.toLabel(db));
    scale.readout = db => db <= ANALOG_METER_SILENCE_DB ? '-∞' : scale.format(scale.toLabel(db));
    return scale;
}

// Labels kept on a crowded dial: every other label counted from the reference (0 without one).
function analogMeterSparseLabels(scale) {
    const labeled = scale.ticks.filter(tick => tick.label !== '');
    const anchor = Math.max(0, labeled.findIndex(tick => tick.value === (scale.reference ?? 0)));
    return new Set(labeled.filter((tick, index) => (index - anchor) % 2 === 0));
}

// Deflection is always affine in the electrical scale position. The needle rotates
// at a fixed radius; only the dial changes shape. Its endpoints stay on that circle,
// and its upper arc flattens into the chord between them. Marks are ray/ellipse
// intersections, not ellipse parameter angles, so every mark matches the needle.
function analogMeterGeometry(pivotX, baseY, radius, radians, curvature = 1, offset = 0) {
    const pivotY = baseY + offset;
    const angleAt = position => -radians + 2 * radians * position;
    const chordHeight = radius * Math.cos(radians);
    const centerHeight = (1 - curvature) * chordHeight;
    const dialDistanceAt = position => {
        const angle = angleAt(position);
        const sine = Math.sin(angle), cosine = Math.cos(angle);
        if (curvature === 0) return chordHeight / cosine;
        const coefficient = cosine * cosine + curvature * curvature * sine * sine;
        const discriminant = coefficient * radius * radius - centerHeight * centerHeight * sine * sine;
        return (centerHeight * cosine + curvature * Math.sqrt(discriminant)) / coefficient;
    };
    const needlePoint = (position, distance) => {
        const angle = angleAt(position);
        return [pivotX + Math.sin(angle) * distance, pivotY - Math.cos(angle) * distance];
    };
    const pointAt = (position, distance) => {
        // Existing tick lengths are offsets from the dial, measured along the ray.
        return needlePoint(position, dialDistanceAt(position) + distance - radius);
    };
    return { pivotX, pivotY, angleAt, dialDistanceAt, needlePoint, pointAt };
}

function analogMeterGrid(cellCount, maxColumns = ANALOG_METER_MAX_COLUMNS) {
    const cells = cellCount < 1 ? 1 : cellCount;
    const columns = cells < maxColumns ? cells : maxColumns;
    return { cells, columns, rows: Math.ceil(cells / columns) };
}

function analogMeterAspect(grid) {
    // Each meter cell keeps a 4:3 face so the dial stays legible.
    return `${grid.columns * 4} / ${grid.rows * 3}`;
}

function parseAnalogMeterFrame(frame) {
    if (frame?.frameType !== ANALOG_METER_FRAME_TYPE ||
        frame.formatVersion !== ANALOG_METER_TELEMETRY_VERSION) return null;
    const payload = frame.payload;
    if (!payload || typeof payload.getFloat32 !== 'function' || payload.byteLength < 4) return null;
    const mode = payload.getUint8(0);
    const channelCount = payload.getUint8(1);
    const flags = payload.getUint16(2, true);
    if (mode >= ANALOG_METER_MODES.length || channelCount < 1 ||
        channelCount > ANALOG_METER_MAX_CHANNELS || flags > 3) return null;
    const loudness = mode === ANALOG_METER_LOUDNESS_MODE;
    if (payload.byteLength !== 4 + 8 * channelCount + (loudness ? 24 : 0)) return null;
    const channels = [];
    for (let channel = 0; channel < channelCount; channel++) {
        const needleDb = payload.getFloat32(4 + 8 * channel, true);
        const maxDb = payload.getFloat32(8 + 8 * channel, true);
        if (!Number.isFinite(needleDb) || !Number.isFinite(maxDb)) return null;
        channels.push({ needleDb, maxDb });
    }
    let program = null;
    if (loudness) {
        const offset = 4 + 8 * channelCount;
        const values = [];
        for (let index = 0; index < 6; index++) {
            const value = payload.getFloat32(offset + 4 * index, true);
            if (!Number.isFinite(value)) return null;
            values.push(value);
        }
        const [momentary, shortTerm, integrated, lra, maxTruePeak, integratedSeconds] = values;
        program = { momentary, shortTerm, integrated, lra, maxTruePeak, integratedSeconds };
    }
    return {
        mode,
        channelCount,
        integratedValid: (flags & 1) !== 0,
        lraValid: (flags & 2) !== 0,
        channels,
        program
    };
}

// Holds the highest detector reading for holdSeconds, then follows the detector again.
// The over time is recorded regardless of Peak Hold so the lamp works with a hold of 0.
function updateAnalogMeterHold(state, db, nowMs, holdSeconds) {
    if (!(holdSeconds > 0) || !Number.isFinite(state.db) || db >= state.db ||
        nowMs - state.time >= holdSeconds * 1000) {
        state.db = db;
        state.time = nowMs;
    }
    if (db > 0) state.overTime = nowMs;
    return state;
}

// The over lamp stays lit for the Peak Hold time, or for 1 second when Peak Hold is 0.
function isAnalogMeterOverLit(state, nowMs, holdSeconds) {
    const litMs = (holdSeconds > 0 ? holdSeconds : 1) * 1000;
    return state?.overTime != null && nowMs - state.overTime < litMs;
}

function formatAnalogMeterDuration(seconds) {
    const total = Math.floor(seconds > 0 ? seconds : 0);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    const rest = String(total % 60).padStart(2, '0');
    return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

// Serialized into the worklet and the offline processor. Keep the detector response and
// measurement windows aligned with dsp/plugins/analyzer/analog_meter/kernel.cpp.
function createAnalogMeterProcessor(rate, count, mode, detector, modeIndex) {
    const custom = mode === 'Custom';
    const rms = mode === 'RMS' || (custom && detector === 'RMS');
    const loudness = mode === 'Loudness';
    const truePeak = mode === 'True Peak' || (custom && detector === 'True Peak') || loudness;
    const rectifiedNeedle = mode === 'VU' || (custom && detector === 'Average Rectified');
    const db = (value, power = false) => {
        const result = power ? 10 * Math.log10(value) - 0.691 : 20 * Math.log10(value);
        return result > -240 ? result : -240;
    };
    function bessel(x) {
        let sum = 1, term = 1;
        for (let k = 1; k < 40; k++) {
            term *= (x / (2 * k)) ** 2;
            sum += term;
        }
        return sum;
    }
    // Phase zero is the delayed sample; the other phases use a 16-tap Kaiser-windowed sinc.
    const factor = truePeak && rate < 176400 ? (rate < 88200 ? 4 : 2) : 1;
    const phases = Array.from({ length: factor - 1 }, (_, phase) => {
        const taps = new Float64Array(16);
        let sum = 0;
        for (let k = 0; k < 16; k++) {
            const u = k - 8 + (phase + 1) / factor;
            const value = Math.sin(Math.PI * u) / (Math.PI * u) * bessel(6 * Math.sqrt(1 - (u / 8) ** 2));
            taps[15 - k] = value;
            sum += value;
        }
        return taps.map(value => value / sum);
    });
    function samplePeak(ch, sample) {
        if (!phases.length) return sample < 0 ? -sample : sample;
        const pos = ch.peakPosition;
        ch.history[pos] = ch.history[pos + 16] = sample;
        ch.peakPosition = (pos + 1) & 15;
        const center = ch.history[pos + 8];
        let peak = center < 0 ? -center : center;
        for (let phase = 0; phase < phases.length; phase++) {
            const taps = phases[phase];
            let value = 0;
            for (let k = 0; k < 16; k++) value += taps[k] * ch.history[pos + 1 + k];
            if (value < 0) value = -value;
            if (value > peak) peak = value;
        }
        return peak;
    }
    // The two BS.1770 K-weighting stages are designed for the host's sample rate.
    function weightingStage(shelf) {
        const k = Math.tan(Math.PI * (shelf ? 1681.974450955533 : 38.13547087602444) / rate);
        const kq = k / (shelf ? 0.7071752369554196 : 0.5003270373238773);
        const kk = k * k;
        const a0 = 1 + kq + kk;
        const vh = 10 ** (3.999843853973347 / 20);
        const vb = vh ** 0.4996667741545416;
        const b0 = shelf ? (vh + vb * kq + kk) / a0 : 1;
        const b1 = shelf ? 2 * (kk - vh) / a0 : -2;
        const b2 = shelf ? (vh - vb * kq + kk) / a0 : 1;
        const a1 = 2 * (kk - 1) / a0;
        const a2 = (1 - kq + kk) / a0;
        let z1 = 0, z2 = 0;
        return sample => {
            const y = b0 * sample + z1;
            z1 = b1 * sample - a1 * y + z2;
            z2 = b2 * sample - a2 * y;
            return y;
        };
    }
    const channels = Array.from({ length: count }, () => ({
        level: 0, previous: 0, maximum: 0, detected: 0, sum: 0,
        peakPosition: 0, history: phases.length ? new Float32Array(32) : null,
        bucketPosition: 0, bucketIndex: 0, buckets: rms ? new Float64Array(128) : null,
        highpass: loudness ? weightingStage(false) : null, shelf: loudness ? weightingStage(true) : null,
        windows: loudness ? new Float64Array(300) : null, momentary: 0, shortTerm: 0
    }));
    // The histogram stores only a bounded number of bins, even for multi-hour programs.
    function gatedHistory(range) {
        const counts = new Float64Array(10000), powers = new Float64Array(10000);
        const binOf = lufs => {
            const index = Math.floor((lufs + 70) * 100);
            return index < 0 ? 0 : index > 9999 ? 9999 : index;
        };
        let sum = 0, observations = 0, lastBin = 0, result = null;
        return power => {
            const lufs = db(power, true);
            if (lufs < -70) return result;
            const bin = binOf(lufs);
            counts[bin]++;
            powers[bin] += power;
            sum += power;
            observations++;
            if (bin > lastBin) lastBin = bin;
            const gate = binOf(db(sum / observations, true) - (range ? 20 : 10));
            let n = 0, gatedPower = 0;
            for (let i = gate; i <= lastBin; i++) {
                n += counts[i];
                gatedPower += powers[i];
            }
            if (range) {
                const lowRank = Math.round((n - 1) * 0.1), highRank = Math.round((n - 1) * 0.95);
                let low = -1, seen = 0;
                for (let i = gate; i <= lastBin; i++) {
                    seen += counts[i];
                    if (low < 0 && seen > lowRank) low = i;
                    if (seen > highRank) { result = (i - low) / 100; break; }
                }
            } else {
                result = db(gatedPower / n, true);
            }
            return result;
        };
    }
    const integratedHistory = loudness ? gatedHistory(false) : null;
    const rangeHistory = loudness ? gatedHistory(true) : null;
    const blockLength = Math.round(rate / 10);
    let blockPosition = 0, subBlock = 0, windowIndex = 0, blocks = 0;
    let momentary = 0, shortTerm = 0, integrated = null, lra = null, maxTruePeak = 0;
    function completeWindow() {
        momentary = shortTerm = 0;
        for (let c = 0; c < count; c++) {
            const ch = channels[c];
            ch.windows[windowIndex] = ch.sum;
            ch.sum = 0;
            let recent = 0, total = 0;
            for (let i = 0; i < 40; i++) recent += ch.windows[(windowIndex + 300 - i) % 300];
            for (let i = 0; i < 300; i++) total += ch.windows[i];
            ch.momentary = recent / (4 * blockLength);
            ch.shortTerm = total / (30 * blockLength);
            const weight = count !== 6 ? 1 : (c === 3 ? 0 : c >= 4 ? 1.41 : 1);
            momentary += weight * ch.momentary;
            shortTerm += weight * ch.shortTerm;
        }
        windowIndex = (windowIndex + 1) % 300;
        if (++subBlock === 10) {
            subBlock = blockPosition = 0;
            blocks++;
            if (blocks >= 4) integrated = integratedHistory(momentary);
            if (blocks >= 30) lra = rangeHistory(shortTerm);
        }
    }
    function processLoudness(data, frames) {
        for (let offset = 0; offset < frames;) {
            const remaining = Math.floor((subBlock + 1) * blockLength / 10) - blockPosition;
            const length = remaining < frames - offset ? remaining : frames - offset;
            for (let c = 0; c < count; c++) {
                const ch = channels[c], start = c * frames + offset;
                for (let i = start; i < start + length; i++) {
                    const sample = data[i];
                    const weighted = ch.shelf(ch.highpass(sample));
                    ch.sum += weighted * weighted;
                    const peak = samplePeak(ch, sample);
                    if (peak > maxTruePeak) maxTruePeak = peak;
                }
            }
            offset += length;
            blockPosition += length;
            if (length === remaining) completeWindow();
        }
    }
    let response, overshoot, integration, attack, release;
    let a1, a2, gain, bucketLength, ppmHold, ppmRise, decay;
    function configure(p) {
        if ((rectifiedNeedle || custom) && (response !== p.nr || overshoot !== p.os)) {
            response = p.nr;
            overshoot = p.os;
            let damping = 0.81271698642867751, normalized = 4.0535737687598132;
            if (custom) {
                const log = Math.log(overshoot / 100);
                damping = overshoot ? -log / Math.hypot(Math.PI, log) : 1;
                const frequency = Math.sqrt(1 - damping * damping);
                let low = 0, high = damping === 1 ? 16 : Math.PI / frequency;
                for (let i = 0; i < 64; i++) {
                    const t = (low + high) / 2;
                    const residual = damping === 1 ? (1 + t) * Math.exp(-t)
                        : Math.exp(-damping * t) * (Math.cos(frequency * t) + damping / frequency * Math.sin(frequency * t));
                    if (residual > 0.01) low = t; else high = t;
                }
                normalized = (low + high) / 2;
            }
            const angularStep = normalized / ((custom ? response / 1000 : 0.3) * rate);
            const radius = Math.exp(-damping * angularStep);
            a1 = -2 * radius * Math.cos(angularStep * Math.sqrt(1 - damping * damping));
            a2 = radius * radius;
            gain = 1 + a1 + a2;
        }
        if (rms && integration !== p.it) {
            integration = p.it;
            bucketLength = Math.round(Math.fround(integration) * rate / 128) || 1;
            for (const ch of channels) {
                ch.buckets.fill(0);
                ch.bucketIndex = ch.bucketPosition = ch.sum = 0;
            }
        }
        if (release !== p.rt || attack !== p.at) {
            release = p.rt;
            attack = p.at;
            decay = 10 ** (-1 / (release * rate));
            ppmHold = Math.exp(-1 / (5 * (attack / 1000) * rate));
            ppmRise = 1 - Math.exp(-1 / (1.0222396 * (attack / 1000) * rate));
        }
    }
    function processLevels(data, frames) {
        for (let c = 0; c < count; c++) {
            const ch = channels[c];
            for (let i = c * frames, end = i + frames; i < end; i++) {
                const sample = data[i], abs = sample < 0 ? -sample : sample;
                let needleInput = ch.detected;
                if (rectifiedNeedle) {
                    needleInput = abs * (Math.PI / 2);
                } else if (rms) {
                    ch.sum += sample * sample;
                    if (++ch.bucketPosition === bucketLength) {
                        ch.buckets[ch.bucketIndex] = ch.sum;
                        ch.bucketIndex = (ch.bucketIndex + 1) & 127;
                        ch.bucketPosition = ch.sum = 0;
                        let total = 0;
                        for (let j = 0; j < 128; j++) total += ch.buckets[j];
                        ch.detected = Math.sqrt(2 * total / (128 * bucketLength));
                        if (!custom) ch.level = ch.detected;
                    }
                } else if (mode === 'PPM') {
                    const hold = ch.detected * ppmHold;
                    ch.detected = abs > hold ? abs : hold;
                    if (ch.detected > ch.level) {
                        ch.level += ppmRise * (ch.detected - ch.level);
                    } else {
                        const fallen = ch.level * decay;
                        ch.level = fallen > ch.detected ? fallen : ch.detected;
                    }
                } else {
                    const peak = truePeak ? samplePeak(ch, sample) : abs;
                    const fallen = ch.detected * decay;
                    ch.detected = peak > fallen ? peak : fallen;
                    needleInput = ch.detected;
                    if (!custom) ch.level = ch.detected;
                }
                if (rectifiedNeedle || custom) {
                    const next = gain * needleInput - a1 * ch.level - a2 * ch.previous;
                    ch.previous = ch.level;
                    ch.level = next;
                }
                if (ch.level > ch.maximum) ch.maximum = ch.level;
            }
            if (Math.abs(ch.level) < 1e-20 && Math.abs(ch.previous) < 1e-20) ch.level = ch.previous = 0;
            if (ch.detected < 1e-20) ch.detected = 0;
        }
    }
    let sinceReading = 0;
    function process(data, p) {
        if (loudness) {
            processLoudness(data, p.blockSize);
        } else {
            configure(p);
            processLevels(data, p.blockSize);
        }
        sinceReading += p.blockSize;
        if (sinceReading >= rate / 60) {
            sinceReading %= rate / 60;
            data.measurements = {
                mode: modeIndex, channelCount: count, integratedValid: integrated !== null, lraValid: lra !== null,
                channels: channels.map(ch => {
                    const needleDb = loudness ? db(ch.momentary, true) : db(ch.level);
                    const maxDb = loudness ? db(ch.shortTerm, true) : db(ch.maximum);
                    ch.maximum = ch.level;
                    return { needleDb, maxDb };
                }),
                program: loudness ? {
                    momentary: db(momentary, true), shortTerm: db(shortTerm, true),
                    integrated: integrated ?? 0, lra: lra ?? 0,
                    maxTruePeak: db(maxTruePeak), integratedSeconds: blocks / 10
                } : null
            };
        }
        return data;
    }
    return { rate, count, mode, detector, process };
}

class AnalogMeterPlugin extends PluginBase {
    static MODES = ANALOG_METER_MODES;
    static scale = analogMeterScale;
    static sparseLabels = analogMeterSparseLabels;
    static geometry = analogMeterGeometry;
    static grid = analogMeterGrid;
    static aspect = analogMeterAspect;
    static parseTelemetryFrame = parseAnalogMeterFrame;
    static updateHold = updateAnalogMeterHold;
    static isOverLit = isAnalogMeterOverLit;
    static isParameterActive = isAnalogMeterParameterActive;
    static isParameterVisible = isAnalogMeterParameterVisible;
    static usesVuDial = params => analogMeterScale(params.md, params).unit === 'VU';

    static getSystemPresetGroups() {
        return [{ label: '', presets: ANALOG_METER_SYSTEM_PRESETS.map(preset => ({ ...preset })) }];
    }

    constructor() {
        super('Analog Meter', 'Classic needle meter with VU, PPM, peak, and loudness ballistics');
        Object.assign(this, ANALOG_METER_DEFAULTS);
        // Stopped intervals are excluded from the measurement by design, so power-state
        // transitions must not reset the kernel: Integrated, LRA, maximum True Peak, the
        // needle, and the windows carry over and resume from where processing stopped.
        this.temporalCapability = 'stateless';
        this.initializeDisplayState();

        this._dspTelemetryHub = null;
        this._dspTelemetryTapId = null;
        this._dspTelemetryUnsubscribe = null;
        this._boundTelemetry = frame => this.handleTelemetry(frame);

        this.canvas = null;
        this.canvasCtx = null;
        this.graphContainer = null;
        this.observer = null;
        this.resizeGraphDisposer = null;
        this.isVisible = false;
        this.animationFrameId = null;

        this.registerProcessor(`
            const { sampleRate, channelCount, md, de } = parameters;
            if (parameters.enabled === false || !channelCount || channelCount > ${ANALOG_METER_MAX_CHANNELS}) return data;
            let meter = context.analogMeter;
            if (!meter || meter.rate !== sampleRate || meter.count !== channelCount ||
                meter.mode !== md || (md === 'Custom' && meter.detector !== de)) {
                const modes = ${JSON.stringify(ANALOG_METER_MODES)};
                meter = context.analogMeter = (${createAnalogMeterProcessor})(sampleRate, channelCount, md, de, modes.indexOf(md));
            }
            return meter.process(data, parameters);
        `);
    }

    // Display state only; the Visualizer item host shares it on an uninitialized instance
    // and keeps the parameters it has already applied (plan section 2.4).
    initializeDisplayState() {
        this.channelCount = 2;
        this.reading = null;
        this.holds = [];
        this.resetButton = null;
        this.parameterRows = {};
        this.graphDpr = 1;
    }

    reset() {
        this.setParameters({ ...ANALOG_METER_DEFAULTS });
    }

    getParameters() {
        this.ensureDspTelemetrySubscription();
        return {
            type: this.constructor.name,
            enabled: this.enabled,
            md: this.md,
            it: this.it,
            at: this.at,
            rt: this.rt,
            rl: this.rl,
            rg: this.rg,
            sc: this.sc,
            ph: this.ph,
            ln: this.ln,
            tg: this.tg,
            ls: this.ls,
            de: this.de,
            nr: this.nr,
            os: this.os,
            dc: this.dc
        };
    }

    setParameters(params = {}) {
        if (params.enabled !== undefined) this.enabled = params.enabled !== false;
        let modeChanged = false;
        if (ANALOG_METER_MODES.includes(params.md) && params.md !== this.md) {
            this.md = params.md;
            this.clearReading();
            modeChanged = true;
        }
        if (params.it !== undefined) this.it = this.parseFiniteNumber(params.it, 0.05, 3, this.it);
        if (params.at !== undefined) this.at = this.parseFiniteNumber(params.at, 1, 20, this.at);
        if (params.rt !== undefined) this.rt = this.parseFiniteNumber(params.rt, 0.1, 5, this.rt);
        if (params.rl !== undefined) this.rl = this.parseFiniteNumber(params.rl, -30, 0, this.rl);
        if (params.rg !== undefined) this.rg = this.parseFiniteNumber(params.rg, 20, 60, this.rg);
        if (params.ph !== undefined) this.ph = this.parseFiniteNumber(params.ph, 0, 10, this.ph);
        if (params.tg !== undefined) this.tg = this.parseFiniteNumber(params.tg, -36, -10, this.tg);
        if (params.nr !== undefined) this.nr = this.parseFiniteNumber(params.nr, 1, 3000, this.nr);
        if (params.os !== undefined) this.os = this.parseFiniteNumber(params.os, 0, 25, this.os);
        const detectorChanged = ANALOG_METER_DETECTORS.includes(params.de) && params.de !== this.de;
        if (detectorChanged) {
            this.de = params.de;
            this.clearReading();
        }
        for (const key of ['ln', 'ls']) {
            const value = params[key] === undefined ? null : Number(params[key]);
            if (value === 0 || value === 1) this[key] = value;
        }
        const scaleValue = params.sc === undefined ? null : Number(params.sc);
        const scaleChanged = Number.isInteger(scaleValue) && scaleValue >= 0 &&
            scaleValue < ANALOG_METER_PPM_SCALES.length && scaleValue !== this.sc;
        if (scaleChanged) this.sc = scaleValue;
        const dialValue = params.dc === undefined ? null : Number(params.dc);
        const dialChanged = Number.isInteger(dialValue) && dialValue >= 0 &&
            dialValue < ANALOG_METER_DIALS.length && dialValue !== this.dc;
        if (dialChanged) this.dc = dialValue;
        if (modeChanged) this.updateGraphLayout();
        if (modeChanged || scaleChanged || detectorChanged || dialChanged) this.syncControlStates();
        this.drawGraph();
        this.updateParameters();
    }

    clearReading() {
        this.reading = null;
        this.holds = [];
    }

    // Resets this instance's processing state in the live audio host.
    resetMeasurement() {
        if (this.audioHostActive !== false) window.audioManager?.resetPluginState?.(this.id);
        this.clearReading();
        this.drawGraph();
    }

    _setupMessageHandler() {
        super._setupMessageHandler();
        this.ensureDspTelemetrySubscription();
    }

    onMessage(message) {
        this.ensureDspTelemetrySubscription();
        if (message?.type === 'processBuffer' && this.enabled && this._sectionEnabled) {
            this.applyReading(message.measurements);
        }
        super.onMessage(message);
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
        if (this._dspTelemetryUnsubscribe && hub === this._dspTelemetryHub &&
            tapId === this._dspTelemetryTapId) {
            return true;
        }
        this.disposeDspTelemetrySubscription();
        try {
            const unsubscribe = hub.subscribe(tapId, ANALOG_METER_FRAME_TYPE, this._boundTelemetry);
            if (typeof unsubscribe !== 'function') {
                hub.unsubscribe?.(tapId, ANALOG_METER_FRAME_TYPE, this._boundTelemetry);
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

    handleTelemetry(frame) {
        if (!frame || !this.enabled || !this._sectionEnabled) return;
        this.applyReading(parseAnalogMeterFrame(frame));
    }

    // The Visualizer drives a two-channel scratch; a single selected channel arrives twice.
    handleVisualizerTelemetry(frame) {
        const reading = parseAnalogMeterFrame(frame);
        if (reading && this.displayOptions?.channelLabels?.length === 1) {
            reading.channels.length = 1;
            reading.channelCount = 1;
            const program = reading.program;
            if (program) {
                // Summing the duplicated channel raises the program loudness by 3.01 dB.
                const doubled = 10 * Math.log10(2);
                program.momentary -= doubled;
                program.shortTerm -= doubled;
                program.integrated -= doubled;
            }
        }
        this.applyReading(reading);
    }

    applyReading(reading) {
        // Frames still in flight from the previous mode are dropped.
        if (!reading || ANALOG_METER_MODES[reading.mode] !== this.md) return;
        if (reading.channelCount !== this.channelCount) {
            this.channelCount = reading.channelCount;
            this.holds = [];
            this.updateGraphLayout();
        }
        if (ANALOG_METER_ACTIVE_MODES.ph.includes(this.md)) {
            const now = performance.now();
            reading.channels.forEach((channel, index) => {
                this.holds[index] = updateAnalogMeterHold(
                    this.holds[index] ?? { db: NaN, time: now, overTime: null },
                    channel.maxDb, now, this.ph
                );
            });
        }
        this.reading = reading;
    }

    cellCount() {
        return this.channelCount + (this.md === 'Loudness' ? 1 : 0);
    }

    updateGraphLayout() {
        const container = this.graphContainer;
        if (!container) return;
        const cells = this.cellCount();
        const desktop = analogMeterGrid(cells);
        container.style.aspectRatio = analogMeterAspect(desktop);
        container.style.maxWidth = `${desktop.columns * 320 < 1024 ? desktop.columns * 320 : 1024}px`;
        const mobile = analogMeterAspect(analogMeterGrid(cells, ANALOG_METER_MOBILE_COLUMNS));
        if (typeof container.style.setProperty === 'function') {
            container.style.setProperty('--mobile-aspect-ratio', mobile);
        } else {
            container.style['--mobile-aspect-ratio'] = mobile;
        }
    }

    syncControlStates() {
        if (this.resetButton) this.resetButton.style.display = this.md === 'Loudness' ? '' : 'none';
        for (const [key, row] of Object.entries(this.parameterRows)) {
            const disabled = this.md === 'Custom' && !isAnalogMeterParameterActive(key, this);
            row.style.display = isAnalogMeterParameterVisible(key, this) ? '' : 'none';
            row.classList.toggle('parameter-disabled', disabled);
            for (const input of row.querySelectorAll('input, select')) input.disabled = disabled;
        }
    }

    createUI() {
        this.ensureDspTelemetrySubscription();
        this.observer?.disconnect();
        this.resizeGraphDisposer?.();
        this.resizeGraphDisposer = null;
        const container = document.createElement('div');
        container.className = 'plugin-parameter-ui';
        const rows = this.parameterRows = {};
        // Two columns on desktop, one on mobile (css/effetune.css and css/effetune-mobile.css).
        const parameters = document.createElement('div');
        parameters.className = 'analyzer-parameters';
        parameters.appendChild(this.createSelectControl(
            'Mode', ANALOG_METER_MODES, this.md, value => this.setParameters({ md: value }), 'md'
        ));
        rows.de = this.createRadioGroup('Detector', ANALOG_METER_DETECTORS,
            this.de, value => this.setParameters({ de: value }), 'de');
        rows.it = this.createParameterControl(
            'Integration', 0.05, 3, 0.01, this.it, value => this.setParameters({ it: value }), 's', 'it');
        rows.at = this.createParameterControl(
            'Attack', 1, 20, 0.1, this.at, value => this.setParameters({ at: value }), 'ms', 'at');
        rows.rt = this.createParameterControl(
            'Release', 0.1, 5, 0.01, this.rt, value => this.setParameters({ rt: value }), 's', 'rt');
        rows.nr = this.createParameterControl(
            'Needle Response', 1, 3000, 1, this.nr, value => this.setParameters({ nr: value }), 'ms', 'nr', null, true);
        rows.os = this.createParameterControl(
            'Overshoot', 0, 25, 0.05, this.os, value => this.setParameters({ os: value }), '%', 'os');
        rows.dc = this.createRadioGroup('Dial',
            ANALOG_METER_DIALS.map((label, index) => ({ value: String(index), label })),
            String(this.dc), value => this.setParameters({ dc: value }), 'dc');
        rows.rl = this.createParameterControl(
            'Reference', -30, 0, 1, this.rl, value => this.setParameters({ rl: value }), 'dBFS', 'rl');
        rows.rg = this.createParameterControl(
            'Range', 20, 60, 1, this.rg, value => this.setParameters({ rg: value }), 'dB', 'rg');
        rows.sc = this.createRadioGroup('PPM Scale',
            ANALOG_METER_PPM_SCALES.map((label, index) => ({ value: String(index), label })),
            String(this.sc), value => this.setParameters({ sc: value }), 'sc');
        rows.ph = this.createParameterControl(
            'Peak Hold', 0, 10, 0.1, this.ph, value => this.setParameters({ ph: value }), 's', 'ph');
        rows.ln = this.createRadioGroup('Needle',
            [{ value: '0', label: 'Momentary' }, { value: '1', label: 'Short-term' }],
            String(this.ln), value => this.setParameters({ ln: value }), 'ln');
        rows.tg = this.createParameterControl(
            'Target', -36, -10, 1, this.tg, value => this.setParameters({ tg: value }), 'LUFS', 'tg');
        rows.ls = this.createRadioGroup('Scale',
            [{ value: '0', label: 'EBU +9' }, { value: '1', label: 'EBU +18' }],
            String(this.ls), value => this.setParameters({ ls: value }), 'ls');
        for (const row of Object.values(rows)) parameters.appendChild(row);
        container.appendChild(parameters);

        const graph = this.createResponsiveGraph({
            className: 'local-audio-only',
            maxWidth: 1024,
            aspectRatio: analogMeterAspect(analogMeterGrid(this.cellCount())),
            mobileAspectRatio: analogMeterAspect(analogMeterGrid(this.cellCount(), ANALOG_METER_MOBILE_COLUMNS)),
            onResize: ({ canvas, dpr }) => {
                this.canvas = canvas;
                this.graphDpr = dpr;
                this.canvasCtx = canvas.getContext('2d', { alpha: false });
                this.drawGraph();
            }
        });
        this.canvas = graph.canvas;
        this.canvasCtx = this.canvas.getContext('2d', { alpha: false });
        this.graphContainer = graph.container;
        this.graphContainer.style.marginInline = 'auto';
        this.resizeGraphDisposer = graph.dispose;
        this.canvas.setAttribute('aria-label', 'Analog meter readings');
        container.appendChild(graph.container);
        this.updateGraphLayout();

        // Placed in normal flow right below the graph (S-12), so it stays next to the
        // Loudness program meter's Integrated/LRA/max True Peak readouts drawn there,
        // instead of floating over the common effect header like the shared Analyzer
        // reset button class does.
        const resetButton = document.createElement('button');
        resetButton.className = 'analog-meter-reset-button local-audio-only';
        resetButton.setAttribute('data-parameter-control', 'view');
        resetButton.textContent = 'Reset';
        resetButton.title = 'Restart the Integrated, LRA, and maximum True Peak measurement';
        resetButton.addEventListener('click', () => this.resetMeasurement());
        this.resetButton = resetButton;
        container.appendChild(resetButton);

        this.registerUIRefresh?.(() => this.syncControlStates());
        this.syncControlStates();

        if (typeof IntersectionObserver === 'function') {
            this.observer = new IntersectionObserver(this.handleIntersect.bind(this));
            this.observer.observe(this.canvas);
        } else {
            this.drawGraph();
        }
        return container;
    }

    handleIntersect(entries) {
        entries.forEach(entry => {
            this.isVisible = entry.isIntersecting;
            if (this.isVisible) {
                if (this.canRunAnimation()) this.startAnimation();
                else this.renderPowerUiOnce(() => this.drawGraph());
            } else {
                this.stopAnimation();
            }
        });
    }

    startAnimation() {
        if (this.animationFrameId !== null || !this.enabled || !this._sectionEnabled) return;
        const animate = () => {
            if (!this.isVisible) {
                this.stopAnimation();
                return;
            }
            this.drawGraph();
            this.animationFrameId = this.requestPowerAnimationFrame(animate, 'analyzer');
        };
        animate();
    }

    stopAnimation() {
        if (this.animationFrameId === null) return;
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.animationFrameId);
        this.animationFrameId = null;
    }

    _displayPalette() {
        const read = name => window.ThemePalette?.get(name) ?? '';
        return {
            background: read('graph-bg-deep'),
            grid: read('graph-grid-soft'),
            label: read('graph-label-soft'),
            text: read('text-primary'),
            danger: read('danger') || ANALOG_METER_DANGER_COLOR
        };
    }

    drawGraph() {
        if (!this.canvas || !this.canvasCtx) return;
        const context = this.canvasCtx;
        const palette = this._displayPalette();
        const width = this.canvas.width;
        const height = this.canvas.height;
        context.fillStyle = palette.background;
        context.fillRect(0, 0, width, height);
        const cells = this.cellCount();
        // Follow whichever aspect ratio the current layout applied to the container.
        this.drawMeterCells(context, palette, width, height,
            [analogMeterGrid(cells), analogMeterGrid(cells, ANALOG_METER_MOBILE_COLUMNS)]);
    }

    // Visualizer item: drawn with the host's theme colors, palette, and flip transform (plan section 2.4).
    drawVisualizerMeter() {
        const canvas = this.canvas;
        const context = this.ctx;
        if (!canvas || !context) return;
        const options = this.displayOptions || {};
        const theme = role => options.themePalette?.get(role) ?? '';
        const palette = {
            grid: theme('graph-grid-soft'),
            label: theme('graph-label'),
            text: theme('text-primary'),
            danger: ANALOG_METER_DANGER_COLOR
        };
        context.clearRect(0, 0, canvas.width, canvas.height);
        const cells = this.cellCount();
        const grids = Array.from({ length: cells }, (_, index) => analogMeterGrid(cells, index + 1));
        // The host options supply textContext, drawSignal, needleColor, showAxes, and showAxisNumbers.
        this.drawMeterCells(context, palette, canvas.width, canvas.height, grids, {
            ...options,
            // Visualizer meters sit directly on the scene without the outer frame.
            showFrame: false,
            // Like the other Visualizer graphs, text uses the base label size in graph pixels,
            // independent of the item's size.
            fontSize: () => 12 * (this.graphDpr || 1)
        });
    }

    // Lays the meters out on the candidate grid closest to the canvas aspect ratio.
    drawMeterCells(context, palette, width, height, grids, options = {}) {
        const actual = width / (height || 1);
        const distance = candidate => Math.abs(candidate.columns * 4 / (candidate.rows * 3) - actual);
        let grid = grids[0];
        for (const candidate of grids) if (distance(candidate) < distance(grid)) grid = candidate;
        const cellWidth = width / grid.columns;
        const cellHeight = height / grid.rows;
        const scale = analogMeterScale(this.md, this);
        const loudness = this.md === 'Loudness';
        const now = performance.now();
        for (let cell = 0; cell < grid.cells; cell++) {
            const x = (cell % grid.columns) * cellWidth;
            const y = Math.floor(cell / grid.columns) * cellHeight;
            const channel = loudness ? cell - 1 : cell;
            this.drawCell(context, palette, scale, x, y, cellWidth, cellHeight, channel, now, options);
        }
    }

    cellReading(channel) {
        const reading = this.reading;
        const loudness = this.md === 'Loudness';
        if (channel < 0) {
            const program = reading?.program;
            return program ? (this.ln === 1 ? program.shortTerm : program.momentary) : null;
        }
        const values = reading?.channels[channel];
        if (!values) return null;
        return loudness && this.ln === 1 ? values.maxDb : values.needleDb;
    }

    cellTitle(channel) {
        if (channel >= 0) {
            // The Visualizer names the input channels its scratch channels were taken from.
            const number = this.displayOptions?.channelLabels?.[channel] ?? channel + 1;
            return this.md === 'Loudness' ? `Ch ${number} (reference)` : `Ch ${number}`;
        }
        // BS.1770 defines channel weights for mono, stereo, and 5.1 only.
        const standard = this.channelCount === 1 || this.channelCount === 2 || this.channelCount === 6;
        return standard ? 'Program' : 'Program (reference)';
    }

    // options: showAxes (frame, dial, and ticks), showFrame (false hides only the frame), showAxisNumbers (all text), textContext,
    // drawSignal and needleColor for the needle and hub, and fontSize(width, height).
    drawCell(context, palette, scale, x, y, width, height, channel, now, options = {}) {
        const appearance = options.meterAppearance;
        if (!appearance) {
            this.drawCellContent(context, palette, scale, x, y, width, height, channel, now, options);
            return;
        }
        const dpr = this.graphDpr || 1;
        const border = appearance.faceBorderWidth * dpr;
        const inset = 4 * dpr + border / 2;
        const rx = Math.max(1, width / 2 - inset), ry = Math.max(1, height / 2 - inset);
        const circular = appearance.faceShape === 'circle';
        const faceX = x + width / 2, faceY = y + height / 2;
        const facePath = target => {
            target.beginPath();
            if (appearance.faceShape === 'rectangle') target.rect(faceX - rx, faceY - ry, rx * 2, ry * 2);
            else target.ellipse(faceX, faceY, circular ? Math.min(rx, ry) : rx,
                circular ? Math.min(rx, ry) : ry, 0, 0, 2 * Math.PI);
        };
        const face = target => {
            target.save();
            facePath(target);
            target.globalAlpha = appearance.faceOpacity;
            target.fillStyle = appearance.faceColor;
            target.fill();
            target.restore();
        };
        const clipWindow = target => {
            if (appearance.faceShape === 'rectangle') { target.beginPath(); target.rect(x, y, width, height); }
            else facePath(target);
            target.clip();
        };
        if (appearance.faceOpacity > 0) {
            if (options.drawUnderlay) options.drawUnderlay(context, face);
            else face(context);
        }
        context.save();
        clipWindow(context);
        try {
            const diameter = Math.min(width, height);
            this.drawCellContent(context, palette, scale,
                circular ? faceX - diameter / 2 : x, circular ? faceY - diameter / 2 : y,
                circular ? diameter : width, circular ? diameter : height, channel, now, {
                ...options,
                clipNeedle: clipWindow
            });
            if (appearance.vignette > 0) {
                context.save();
                facePath(context); context.clip();
                context.translate(faceX, faceY);
                context.scale(circular ? Math.min(rx, ry) : rx, circular ? Math.min(rx, ry) : ry);
                const shade = context.createRadialGradient(0, 0, 0.25, 0, 0, appearance.faceShape === 'rectangle' ? Math.SQRT2 : 1);
                shade.addColorStop(0, 'rgba(0,0,0,0)'); // theme-allow: Optical shading darkens every face color independently of the theme.
                shade.addColorStop(1, `rgba(0,0,0,${appearance.vignette})`); // theme-allow: Adjustable optical shading, rather than a UI color role.
                context.fillStyle = shade;
                context.fillRect(-2, -2, 4, 4);
                context.restore();
            }
        } finally { context.restore(); }
        if (border > 0) {
            facePath(context);
            context.strokeStyle = appearance.faceBorderColor;
            context.lineWidth = border;
            context.stroke();
        }
    }

    drawCellContent(context, palette, scale, x, y, width, height, channel, now, options = {}) {
        const axes = options.showAxes !== false;
        const numbers = options.showAxisNumbers !== false;
        const text = options.textContext ?? context;
        const dpr = this.graphDpr || 1;
        const inset = 4 * dpr;
        if (axes && options.showFrame !== false) {
            context.strokeStyle = palette.grid;
            context.lineWidth = dpr;
            context.strokeRect(x + inset, y + inset, width - 2 * inset, height - 2 * inset);
        }

        const fontSize = options.fontSize ? options.fontSize(width, height)
            : Math.max(9, Math.min(14, width / dpr / 22)) * dpr;
        const bottomSpace = 1.8 * fontSize * 1.25;
        const appearance = options.meterAppearance || {};
        const radians = (appearance.dialSweep ?? ANALOG_METER_ARC_DEGREES * 2) * Math.PI / 360;
        const pivotX = x + width / 2;
        const baseY = y + height - inset - bottomSpace;
        const topSpace = fontSize * 3.2;
        // Fit the reference meter once: sweep and dial curvature must not resize
        // the physical needle. Wider sweeps are cropped by the selected window.
        const referenceRadians = ANALOG_METER_ARC_DEGREES * Math.PI / 180;
        const radius = Math.max(8 * dpr, Math.min(
            (width / 2 - inset - fontSize * 1.5) / Math.sin(referenceRadians),
            baseY - (y + inset + topSpace)
        ));
        const { pivotY, pointAt, needlePoint, dialDistanceAt } = analogMeterGeometry(pivotX, baseY, radius, radians,
            appearance.dialCurvature ?? 1, height * (appearance.pivotOffset ?? 0) / 100);
        const dialPath = (from, distance) => {
            context.beginPath();
            for (let step = 0; step <= 64; step++) {
                const position = from + (1 - from) * step / 64;
                // Concentric copies retain the exact ellipse/chord shape of the dial.
                const [px, py] = needlePoint(position, dialDistanceAt(position) * distance / radius);
                if (step === 0) context.moveTo(px, py);
                else context.lineTo(px, py);
            }
        };

        // Dial arc, red zone, and ticks.
        if (axes) {
            context.strokeStyle = palette.label;
            context.lineWidth = dpr;
            dialPath(0, radius);
            context.stroke();
        }
        if (axes && appearance.showRedZone !== false && scale.redFrom !== null) {
            context.strokeStyle = palette.danger;
            context.lineWidth = 3 * dpr;
            dialPath(scale.valuePosition(scale.redFrom), radius + 2 * dpr);
            context.stroke();
        }
        context.font = `${fontSize * 0.85}px Arial`;
        context.textAlign = 'center';
        context.textBaseline = 'bottom';
        // Ruling S-16: thin the labels when adjacent ones would overlap along the label arc.
        const labelRadius = radius + 9 * dpr;
        const labeled = scale.ticks.filter(tick => tick.label !== '');
        let widest = 0;
        let spacing = Infinity;
        for (let i = 0; i < labeled.length; i++) {
            const label = appearance.positiveLabels && labeled[i].value > 0 ? `+${labeled[i].label}` : labeled[i].label;
            const labelWidth = context.measureText(label).width;
            if (labelWidth > widest) widest = labelWidth;
            if (i === 0) continue;
            const [x0, y0] = pointAt(scale.valuePosition(labeled[i - 1].value), labelRadius);
            const [x1, y1] = pointAt(scale.valuePosition(labeled[i].value), labelRadius);
            const arc = Math.hypot(x1 - x0, y1 - y0);
            if (arc < spacing) spacing = arc;
        }
        const kept = spacing < widest + fontSize * 0.3 ? analogMeterSparseLabels(scale) : null;
        for (const tick of scale.ticks) {
            const position = scale.valuePosition(tick.value);
            const major = tick.label !== '';
            const reference = tick.value === scale.reference;
            if (axes) {
                const [x0, y0] = pointAt(position, radius);
                const [x1, y1] = pointAt(position, radius + (major ? 7 : 4) * dpr);
                context.strokeStyle = reference ? palette.text : palette.label;
                context.lineWidth = (reference ? 2 : 1) * dpr;
                context.beginPath();
                context.moveTo(x0, y0);
                context.lineTo(x1, y1);
                context.stroke();
            }
            if (!numbers || !major || (kept && !kept.has(tick))) continue;
            const [labelX, labelY] = pointAt(position, labelRadius);
            context.fillStyle = reference ? palette.text : palette.label;
            text.fillText(appearance.positiveLabels && tick.value > 0 ? `+${tick.label}` : tick.label, labelX, labelY);
        }

        if (scale.unit === 'VU' && appearance.showPercent) {
            context.font = `${fontSize * 0.75}px Arial`;
            context.textBaseline = 'top';
            for (const percent of [0, 20, 40, 60, 80, 100]) {
                const position = percent === 0 ? 0 : scale.valuePosition(20 * Math.log10(percent / 100));
                if (axes) {
                    const [x0, y0] = pointAt(position, radius - 3 * dpr);
                    const [x1, y1] = pointAt(position, radius - 7 * dpr);
                    context.strokeStyle = palette.label;
                    context.lineWidth = dpr;
                    context.beginPath(); context.moveTo(x0, y0); context.lineTo(x1, y1); context.stroke();
                }
                if (numbers) {
                    const [px, py] = pointAt(position, radius - 11 * dpr);
                    context.fillStyle = palette.label;
                    text.fillText(percent === 100 ? '100%' : String(percent), px, py);
                }
            }
        }
        if (numbers && appearance.showSigns) {
            context.font = `bold ${fontSize * 1.4}px Arial`;
            context.textAlign = 'center'; context.textBaseline = 'middle';
            for (const [position, sign] of [[0, '−'], [1, '+']]) {
                const [px, py] = needlePoint(position, dialDistanceAt(position) * 0.7);
                context.fillStyle = position === 1 ? palette.danger : palette.text;
                text.fillText(sign, px, py);
            }
        }

        // Title and unit.
        const holdMode = ANALOG_METER_ACTIVE_MODES.ph.includes(this.md);
        if (numbers) {
            context.fillStyle = palette.text;
            context.font = `bold ${fontSize}px Arial`;
            context.textAlign = 'left';
            context.textBaseline = 'top';
            if (appearance.showChannel !== false) text.fillText(this.cellTitle(channel), x + inset * 2, y + inset * 2);
            context.fillStyle = palette.label;
            context.font = `${fontSize * 0.85}px Arial`;
            context.textAlign = 'right';
            const modeLabel = this.md === 'Loudness' ? (this.ln === 1 ? 'Short-term' : 'Momentary')
                : (this.md === 'PPM' ? `PPM ${ANALOG_METER_PPM_SCALES[this.sc]}` : this.md);
            if (appearance.showMode !== false) text.fillText(modeLabel, x + width - inset * 2 - (holdMode ? fontSize * 1.2 : 0), y + inset * 2);
        }

        // Peak hold and the 0 dBFS over lamp.
        const hold = channel >= 0 ? this.holds[channel] : null;
        if (holdMode) {
            const lampRadius = fontSize * 0.4;
            const lampX = x + width - inset * 2 - lampRadius;
            const lampY = y + inset * 2 + fontSize * 0.5;
            context.beginPath();
            context.arc(lampX, lampY, lampRadius, 0, Math.PI * 2);
            if (isAnalogMeterOverLit(hold, now, this.ph)) {
                context.fillStyle = palette.danger;
                context.fill();
            } else {
                context.strokeStyle = palette.grid;
                context.lineWidth = dpr;
                context.stroke();
            }
            if (this.ph > 0 && hold && Number.isFinite(hold.db) && hold.db > ANALOG_METER_SILENCE_DB) {
                const position = scale.dbPosition(hold.db);
                const [x0, y0] = pointAt(position, radius * 0.86);
                const [x1, y1] = pointAt(position, radius);
                context.strokeStyle = palette.danger;
                context.lineWidth = 3 * dpr;
                context.beginPath();
                context.moveTo(x0, y0);
                context.lineTo(x1, y1);
                context.stroke();
            }
        }

        // The needle shows the received ballistic reading as is.
        const db = this.cellReading(channel);
        const needlePosition = db === null ? 0 : scale.dbPosition(db);
        const [circleX, circleY] = needlePoint(needlePosition, radius);
        const dx = circleX - pivotX, dy = circleY - pivotY;
        const length = (appearance.needleLength ?? 102) / 100;
        const start = length * (appearance.needleStart ?? 0) / 100;
        const tipX = pivotX + dx * length, tipY = pivotY + dy * length;
        const baseX = pivotX + dx * start, baseNeedleY = pivotY + dy * start;
        const needleColor = options.needleColor ? options.needleColor(needlePosition) : palette.text;
        const drawNeedle = target => {
            target.save();
            options.clipNeedle?.(target);
            target.strokeStyle = needleColor;
            target.lineWidth = (appearance.needleWidth ?? 2) * dpr;
            target.fillStyle = needleColor;
            target.beginPath();
            const distance = Math.hypot(dx, dy);
            const nx = -dy / distance, ny = dx / distance;
            const half = target.lineWidth / 2;
            if (appearance.needleTip === 'taper') {
                target.moveTo(baseX + nx * half, baseNeedleY + ny * half);
                target.lineTo(tipX, tipY);
                target.lineTo(baseX - nx * half, baseNeedleY - ny * half);
                target.closePath(); target.fill();
            } else if (appearance.needleTip === 'arrow') {
                const aspect = appearance.arrowAspect ?? 1;
                const head = Math.min((4 + (appearance.needleWidth ?? 2)) * dpr * aspect, distance * (length - start));
                const headWidth = head / aspect;
                const bx = tipX - dx / distance * head, by = tipY - dy / distance * head;
                // Fill the shaft and head together so a thick stroke cannot blunt the tip.
                target.moveTo(baseX + nx * half, baseNeedleY + ny * half);
                target.lineTo(bx + nx * half, by + ny * half);
                target.lineTo(bx + nx * headWidth / 2, by + ny * headWidth / 2);
                target.lineTo(tipX, tipY);
                target.lineTo(bx - nx * headWidth / 2, by - ny * headWidth / 2);
                target.lineTo(bx - nx * half, by - ny * half);
                target.lineTo(baseX - nx * half, baseNeedleY - ny * half);
                target.closePath(); target.fill();
            } else {
                target.moveTo(baseX, baseNeedleY);
                target.lineTo(tipX, tipY); target.stroke();
            }
            const hubSize = appearance.hubSize ?? (appearance.showHub === false ? 0 : 3);
            if (hubSize > 0) {
                target.beginPath(); target.arc(pivotX, pivotY, hubSize * dpr, 0, Math.PI * 2); target.fill();
            }
            target.restore();
        };
        if (options.drawSignal) options.drawSignal(context, drawNeedle);
        else drawNeedle(context);

        // Numeric readings.
        if (!numbers) return;
        context.fillStyle = palette.text;
        context.textAlign = 'right';
        context.textBaseline = 'top';
        context.font = `${fontSize}px monospace`;
        const percent = scale.unit === 'VU' && appearance.readoutUnit === 'percent';
        const suffix = percent ? '%' : scale.unit ? ` ${scale.unit}` : '';
        const reading = db === null ? '---' : percent
            ? `${(db <= ANALOG_METER_SILENCE_DB ? 0 : 100 * 10 ** ((db - this.rl) / 20)).toFixed(1)}%`
            : scale.readout(db);
        const readoutWidth = context.measureText(percent ? '0000.0%' : scale.unit ? `-000.0${suffix}` : 'Mark 00.0').width;
        const missing = reading === '---' || reading === '-∞';
        const suffixWidth = missing ? context.measureText(suffix).width : 0;
        if (appearance.showReadout !== false) {
            const right = pivotX + readoutWidth / 2 - suffixWidth;
            const top = baseY + fontSize * 0.8;
            if (text === context) text.fillText(reading, right, top);
            else text.fillText(reading, right, top, suffixWidth - readoutWidth / 2);
        }
        if (channel >= 0 || !this.reading?.program) return;
        this.drawProgramStats(context, text, palette, x, y + height - inset * 2, width, readoutWidth / 2, fontSize);
    }

    // The program meter keeps the channel meters' dial geometry; its loudness statistics fill the
    // two lower corners beside the readout, below the needle's sweep, as label/value tables.
    drawProgramStats(context, text, palette, x, bottom, width, readoutHalf, fontSize) {
        const values = this.reading.program;
        const lufs = value => value <= ANALOG_METER_SILENCE_DB ? '-∞' : value.toFixed(1);
        const tables = [
            [
                ['M', `${lufs(values.momentary)} LUFS`],
                ['S', `${lufs(values.shortTerm)} LUFS`],
                ['I', `${this.reading.integratedValid ? lufs(values.integrated) : '---'} LUFS`]
            ],
            [
                ['LRA', `${this.reading.lraValid ? values.lra.toFixed(1) : '---'} LU`],
                ['TP', `${lufs(values.maxTruePeak)} dBTP`],
                ['Time', formatAnalogMeterDuration(values.integratedSeconds)]
            ]
        ];
        const margin = 4 * (this.graphDpr || 1) + fontSize * 0.5;
        let size = fontSize * 0.9;
        context.font = `${size}px monospace`;
        const labelWidth = context.measureText('Time').width;
        const valueWidth = context.measureText('-000.0 LUFS').width;
        const gap = size * 0.6;
        const tableWidth = labelWidth + valueWidth + gap;
        const available = width / 2 - margin - readoutHalf - fontSize * 0.6;
        if (available <= 0) return;
        // Narrow cells shrink the tables rather than letting them run into the readout.
        const fit = tableWidth > available ? available / tableWidth : 1;
        size *= fit;
        const scaledWidth = tableWidth * fit;
        const lineHeight = size * 1.3;
        context.font = `${size}px monospace`;
        context.textBaseline = 'bottom';
        tables.forEach((rows, index) => {
            const left = index === 0 ? x + margin : x + width - margin - scaledWidth;
            rows.forEach(([label, value], row) => {
                const lineY = bottom - (rows.length - 1 - row) * lineHeight;
                context.fillStyle = palette.label;
                context.textAlign = 'left';
                text.fillText(label, left, lineY);
                context.fillStyle = palette.text;
                context.textAlign = 'right';
                if (text === context) text.fillText(value, left + scaledWidth, lineY);
                else text.fillText(value, left + scaledWidth, lineY, -valueWidth * fit / 2);
            });
        });
    }

    cleanup() {
        this.stopAnimation();
        this.disposeDspTelemetrySubscription();
        if (this.observer) {
            if (this.canvas) this.observer.unobserve(this.canvas);
            this.observer.disconnect();
        }
        this.resizeGraphDisposer?.();
        this.resizeGraphDisposer = null;
        this.canvas = null;
        this.canvasCtx = null;
        this.graphContainer = null;
        this.resetButton = null;
        this.parameterRows = {};
        this.observer = null;
        super.cleanup();
    }
}

window.AnalogMeterPlugin = AnalogMeterPlugin;
