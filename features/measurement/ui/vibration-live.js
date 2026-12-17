import { createLinearTicks } from './analysis-axis-ticks.js';

const windowSeconds = 0.25;

// Remove gravity on each axis before combining the motion. Twice the mean
// square gives the squared peak amplitude of a sine, as in the result chart.
function levelDb(rows, first, end) {
    const count = end - first;
    if (count < 2) return null;
    let energy = 0;
    for (let axis = 1; axis <= 3; axis++) {
        let mean = 0;
        for (let i = first; i < end; i++) {
            const delta = rows[i][axis] - mean;
            mean += delta / (i - first + 1);
            energy += delta * (rows[i][axis] - mean);
        }
    }
    return 10 * Math.log10(2 * energy / count);
}

export function createVibrationMonitor(panel, canvas, value) {
    const levels = [];
    let first = 0;
    let min = -80, max = 0;
    return (rows, total) => {
        if (!rows.length) return;
        const last = Math.min(rows.at(-1)[0], total);
        // Bin by sample time, independently of bridge deliveries and UI refreshes.
        while ((levels.length + 1) * windowSeconds <= last) {
            const until = (levels.length + 1) * windowSeconds;
            let end = first;
            while (rows[end][0] < until) end++;
            const db = levelDb(rows, first, end);
            levels.push(db);
            first = end;
            if (Number.isFinite(db)) {
                min = Math.min(min, 20 * Math.floor(db / 20));
                max = Math.max(max, 20 * Math.ceil(db / 20));
            }
        }
        if (!levels.length) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        panel.hidden = false;
        const current = levels.at(-1);
        value.textContent = Number.isFinite(current) ? `${current.toFixed(1)} dB` : '—';
        draw(canvas, ctx, levels, total, min, max);
    };
}

function draw(canvas, ctx, levels, total, min, max) {
    const { width, height } = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(width * dpr), h = Math.round(height * dpr);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const left = 42, right = width - 16, top = 14, bottom = height - 26;
    const x = seconds => left + (right - left) * seconds / total;
    const y = db => bottom - (bottom - top) * (Math.max(db, min) - min) / (max - min);
    ctx.font = '12px Arial';
    ctx.fillStyle = window.ThemePalette?.get('graph-label') ?? '';
    ctx.strokeStyle = window.ThemePalette?.get('graph-grid') ?? '';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.textAlign = 'right';
    for (let db = min; db <= max; db += 20) {
        ctx.moveTo(left, y(db));
        ctx.lineTo(right, y(db));
        ctx.fillText(db === min ? `≤${db}` : String(db), left - 5, y(db) + 4);
    }
    ctx.textAlign = 'center';
    for (const { value } of createLinearTicks(0, total, (right - left) / 44).ticks) {
        ctx.moveTo(x(value), top);
        ctx.lineTo(x(value), bottom);
        ctx.fillText(`${value} s`, x(value), bottom + 17);
    }
    ctx.stroke();

    ctx.strokeStyle = window.ThemePalette?.get('accent') ?? '';
    ctx.lineWidth = 2;
    ctx.beginPath();
    levels.forEach((db, i) => {
        if (db === null) return;
        if (i === 0 || levels[i - 1] === null) ctx.moveTo(x(i * windowSeconds), y(db));
        ctx.lineTo(x((i + 1) * windowSeconds), y(db));
    });
    ctx.stroke();
}
