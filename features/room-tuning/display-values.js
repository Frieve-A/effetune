const precision = {
    dipDb: 1, seatSpreadDb: 1, reflectionDb: 1, decibels: 1,
    rt60: 2, seconds: 2,
    distanceCm: 1, sweetSpotCm: 0, length: 1,
    angle: 0,
    score: 0, weight: 0, frequency: 1, wholeFrequency: 0, delayMs: 1, area: 1
};

export function displayValue(kind, value) {
    return Number.isFinite(value) ? Number(value.toFixed(precision[kind])) || 0 : null;
}

export function displayText(kind, value) {
    return displayValue(kind, value)?.toFixed(precision[kind]) ?? '—';
}

export function displayDelta(kind, before, after) {
    const a = displayValue(kind, before), b = displayValue(kind, after);
    return a === null || b === null ? null : displayValue(kind, b - a);
}

export function displayStep(kind) {
    return 10 ** -precision[kind];
}
