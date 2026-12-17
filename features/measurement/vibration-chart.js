import i18n from './i18n.js';
import { measurementKind } from './measurement-model.js';
import { createGraphGeometry } from './graph-geometry.js';
import { chartReadoutLegend, drawLogFrequencyChart } from './speaker-distortion-chart.js';
import { measurementTitle } from './speaker-distortion-figures.js';
import { copySvgChart } from './ui/graph-image-copy.js';

const t = (key, params) => i18n.t(`analysis:${key}`, params);
const byId = id => document.getElementById(id);
const db = value => 20 * Math.log10(value);
const currentColor = '--sdc-l0';
const otherColor = '--sdc-l6';

export function comparisonChoices(record, saved) {
    const choices = saved.filter(item => item.id !== record.id && measurementKind(item) === 'vibration')
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    return { choices, initial: choices.find(item => item.vibration.source === record.vibration.source)?.id ?? '' };
}

export function vibrationHints({ states, aligned, source }) {
    if (states.filter(state => state === 'measured').length >= states.length / 3) return [];
    const hints = ['vibrationWeak'];
    if (!aligned) hints.unshift('vibrationCheck');
    if (source === 'browser') hints.push('vibrationAndroidTip');
    return hints;
}

function reading(v, i) {
    if (v.states[i] === 'unavailable') return null;
    const below = v.states[i] === 'below';
    const amplitude = below ? v.limits[i] : v.amplitudes[i];
    if (amplitude === 0) return null;
    // A limit is already a bound. For a measured amplitude estimate how far
    // one detection limit of noise could move the reading in dB.
    return { below, level: db(amplitude), noise: below ? 0 : db(1 + v.limits[i] / amplitude) };
}

export function compareVibration(now, other) {
    const counts = { lower: 0, higher: 0, same: 0 };
    const bands = [];
    const differences = now.frequencies.map((x, i) => {
        if (x !== other.frequencies[i]) return null;
        const a = reading(now, i), b = reading(other, i);
        if (!a || !b || (a.below && b.below)) return null;
        const y = a.level - b.level;
        const uncertainty = Math.hypot(now.repeatabilityDb ?? 0, other.repeatabilityDb ?? 0, a.noise, b.noise);
        const bound = a.below || b.below;
        // An upper bound only proves a change when the measured vibration exceeds it.
        if ((a.below && y >= -uncertainty) || (b.below && y <= uncertainty)) return null;
        if (Math.abs(y) <= uncertainty) {
            counts.same++;
            return { x, y: 0, marker: 'same' };
        }
        if (y < 0) {
            counts.lower++;
            if (bands.at(-1)?.end === i - 1) bands.at(-1).end = i;
            else bands.push({ start: i, end: i });
        } else counts.higher++;
        return { x, y, marker: bound ? (y < 0 ? 'down' : 'up') : null };
    });
    const lowerBands = bands.map(({ start, end }) => start === end ? `${now.frequencies[start]} Hz`
        : `${now.frequencies[start]}–${now.frequencies[end]} Hz`);
    const caution = now.source !== other.source || !now.aligned || !other.aligned
        || Math.max(now.sampleRate, other.sampleRate) > 1.2 * Math.min(now.sampleRate, other.sampleRate);
    return { differences, counts, lowerBands, caution };
}

function levelSeries(v, label, color) {
    return [
        { text: t(label), color, width: 2.5, points: v.frequencies.map((x, i) => {
            const value = reading(v, i);
            return value && { x, y: value.level, marker: value.below ? 'down' : null };
        }) },
        { text: `${t(label)} · ${t('vibrationLimit')}`, color, width: 1, dash: '3 3',
            points: v.frequencies.map((x, i) => v.limits[i] > 0 ? { x, y: db(v.limits[i]) } : null) }
    ];
}

function drawMarker(svg, geometry, { x, y, marker }, color) {
    const same = marker === 'same';
    const node = svg.ownerDocument.createElementNS(svg.namespaceURI, same ? 'circle' : 'polygon');
    node.setAttribute('transform', `translate(${geometry.frequencyToX(x)} ${geometry.valueToY(y)})`);
    if (same) {
        node.setAttribute('r', 3.5);
        node.setAttribute('fill', 'var(--sdc-bg)');
        node.setAttribute('stroke', `var(${color})`);
        node.setAttribute('stroke-width', 2);
    } else {
        node.setAttribute('points', marker === 'down' ? '-4,-3 4,-3 0,4' : '-4,3 4,3 0,-4');
        node.setAttribute('fill', `var(${color})`);
    }
    svg.appendChild(node);
}

export function drawVibrationChart(svg, width, height, now, other, differences) {
    const title = t(differences ? 'vibrationDifference' : 'vibrationLevel');
    const series = differences ? [{ text: title, color: currentColor, width: 2.5, points: differences }]
        : [...levelSeries(now, 'vibrationNow', currentColor), ...(other ? levelSeries(other, 'vibrationOther', otherColor) : [])];
    const items = differences ? [{ kind: 'hline', y: 0, color: '--sdc-range' }] : [];
    let yMin = differences ? -5 : Infinity, yMax = differences ? 5 : -Infinity;
    for (const line of series) {
        const points = line.points.map(point => {
            if (!point) return null;
            yMin = Math.min(yMin, point.y);
            yMax = Math.max(yMax, point.y);
            return point.marker ? null : point;
        });
        items.push({ ...line, kind: 'curve', points });
        if (!differences) items.push({ ...line, kind: 'legend', points });
    }
    if (yMin === Infinity) { yMin = -80; yMax = 0; }
    const step = yMax - yMin > 60 ? 20 : yMax - yMin > 25 ? 10 : 5;
    yMin = Math.floor((yMin - 2) / step) * step;
    yMax = Math.ceil((yMax + 2) / step) * step;
    const yTicks = [];
    for (let n = yMin; n <= yMax; n += step) yTicks.push(n);
    const xMin = 18, xMax = 450;
    const xTicks = (width < 450 ? [20, 40, 70, 120, 200, 400] : [20, 30, 40, 50, 70, 100, 150, 200, 300, 400])
        .map(hz => [hz, String(hz)]);
    const chart = drawLogFrequencyChart(svg, {
        width, height, xMin, xMax, xTicks, yMin, yMax, yTicks, xTitle: t('diagAxisFrequency'), yTitle: title
    }, items);
    const plot = chart.plot;
    const geometry = createGraphGeometry({
        width, height, padding: { ...plot, right: width - plot.left - plot.width, bottom: height - plot.top - plot.height },
        minFrequency: xMin, maxFrequency: xMax, minValue: yMin, maxValue: yMax
    });
    for (const line of series) {
        for (const point of line.points) if (point?.marker) drawMarker(svg, geometry, point, line.color);
    }
    // Read only actual steps, including bounds. Interpolation could bridge an unreliable measurement.
    const xs = now.frequencies;
    chart.read = (x, y) => chart.readStep(xs.reduce((best, f, i) => Math.abs(geometry.frequencyToX(f) - x)
        < Math.abs(geometry.frequencyToX(xs[best]) - x) ? i : best, 0), y);
    chart.readStep = (index, y = plot.top) => {
        const rows = series.map(line => {
            const point = line.points[index];
            const row = { color: `var(${line.color})`, label: line.text, value: '—' };
            if (point && point.x === xs[index]) {
                const prefix = point.marker === 'down' ? '≤ ' : point.marker === 'up' ? '≥ ' : '';
                row.value = point.marker === 'same' ? t('vibrationUnchanged') : prefix + window.GraphReadout.format.db(point.y);
                if (!differences && point.marker === 'down') row.note = t('vibrationBelow');
                row.y = chart.yPixel(point.y);
            }
            return row;
        });
        return { cursor: window.GraphReadout.format.frequency(xs[index]), rows, at: { x: geometry.frequencyToX(xs[index]), y } };
    };
    return chart;
}

function graph(id) {
    const svg = byId(id);
    const button = byId(id + 'Copy');
    const status = byId(id + 'Status');
    let chart, heading, description, last;
    let step = 0;
    const readout = window.GraphReadout?.attach({
        mount: svg.parentElement, surface: svg, plot: () => chart?.plot, read: (x, y) => chart?.read(x, y), crosshair: 'x'
    });
    svg.addEventListener('keydown', event => {
        if (!chart || !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        if (event.key === 'Home') step = 0;
        if (event.key === 'End') step = last;
        if (event.key === 'ArrowRight' && step < last) step++;
        if (event.key === 'ArrowLeft' && step > 0) step--;
        const { cursor, rows } = chart.readStep(step);
        status.textContent = [cursor, ...rows.map(row => [row.label, row.note, row.value].filter(Boolean).join(' '))].join(' · ');
    });
    button.addEventListener('click', async () => {
        if (!chart) return;
        button.disabled = true;
        try {
            await copySvgChart(svg, chart, chart.width, chart.height, heading, description);
            status.textContent = t('imageCopied');
        } catch (error) {
            console.error('Graph image copy failed:', error);
            status.textContent = t(error.code === 'unsupported' ? 'imageCopyUnavailable'
                : error.code === 'denied' ? 'imageCopyDenied' : 'imageCopyFailed');
        } finally {
            button.disabled = false;
        }
    });
    return (title, subtitle, now, other, differences) => {
        const { width, height } = svg.getBoundingClientRect();
        if (!width || !height) return;
        if (description !== subtitle) {
            step = 0;
            status.textContent = '';
        }
        heading = title;
        description = subtitle;
        chart = drawVibrationChart(svg, width, height, now, other, differences);
        last = now.frequencies.length - 1;
        readout?.setLegend(chartReadoutLegend(chart));
        readout?.refresh();
    };
}

const recordTitle = record => measurementTitle(record, document.documentElement.lang || 'en', i18n.t('label:untitled'));

export class VibrationPanel {
    constructor() {
        this.level = graph('vibrationLevel');
        this.delta = graph('vibrationDelta');
        this.select = byId('vibrationCompare');
        this.select.addEventListener('change', () => this.draw());
    }

    show(record, saved, title) {
        const { choices, initial } = comparisonChoices(record, saved);
        const selected = this.record?.vibration === record.vibration ? this.select.value : initial;
        this.select.replaceChildren(new Option(t('diagCompareNone'), ''),
            ...choices.map(item => new Option(recordTitle(item), item.id)));
        this.select.value = choices.some(item => item.id === selected) ? selected : '';
        this.record = record;
        this.title = title;
        this.choices = choices;
        byId('vibrationHint').textContent = vibrationHints(record.vibration).map(key => t(key)).join(' ');
        this.draw();
    }

    draw() {
        const now = this.record.vibration;
        const comparison = this.choices.find(item => item.id === this.select.value);
        const other = comparison?.vibration;
        const subtitle = comparison ? this.title + ' − ' + recordTitle(comparison) : this.title;
        byId('vibrationComparison').hidden = !other;
        const change = other && compareVibration(now, other);
        byId('vibrationCaution').hidden = !change?.caution;
        this.level(t('vibrationLevel'), subtitle, now, other);
        if (!other) return;
        const { differences, counts, lowerBands } = change;
        byId('vibrationSummary').textContent = t('vibrationSummary', counts)
            + (lowerBands.length ? ' · ' + t('vibrationBands', { bands: lowerBands.join(', ') }) : '');
        this.delta(t('vibrationDifference'), subtitle, now, other, differences);
    }
}
