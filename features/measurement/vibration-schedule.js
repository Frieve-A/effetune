// This is the protocol shared by two independent devices. Never change the order,
// frequencies or durations after release: the player and recorder may differ in version.
// Extend the same run to nearly 400 Hz while avoiding multiples of 25 and 30 Hz,
// where common sensor rates cannot resolve both quadratures of the test tone.
// Each pair contains its frequency (Hz) and start times (seconds) on the two passes.
export const VIBRATION_SCHEDULE = {
    step: 1.5,
    guard: 0.375,
    fade: 0.05,
    silence: { start: 39, duration: 7.5 },
    pairs: [
        [20, 0, 84], [22, 1.5, 82.5], [27, 3, 81], [32, 4.5, 79.5],
        [36, 6, 78], [41, 7.5, 76.5], [46, 9, 75], [52, 10.5, 73.5],
        [57, 12, 72], [64, 13.5, 70.5], [72, 15, 69], [81, 16.5, 67.5],
        [92, 18, 66], [103, 19.5, 64.5], [115, 21, 63], [129, 22.5, 61.5],
        [145, 24, 60], [163, 25.5, 58.5], [183, 27, 57], [205, 28.5, 55.5],
        [223, 30, 54], [252, 31.5, 52.5], [282, 33, 51], [316, 34.5, 49.5],
        [352, 36, 48], [395, 37.5, 46.5]
    ]
};

export const VIBRATION_CYCLE_SECONDS = VIBRATION_SCHEDULE.pairs[0][2] + VIBRATION_SCHEDULE.step;
export const VIBRATION_RECORD_SECONDS = VIBRATION_CYCLE_SECONDS + VIBRATION_SCHEDULE.silence.duration + 1;

// Choose the first complete occurrence of each window, even if recording began mid-step.
export function recordingTime(start, offset) {
    return (start + offset + VIBRATION_CYCLE_SECONDS) % VIBRATION_CYCLE_SECONDS;
}

export function createVibrationPCM(sampleRate) {
    const { pairs, step, fade } = VIBRATION_SCHEDULE;
    const pcm = new Float32Array(Math.round(VIBRATION_CYCLE_SECONDS * sampleRate));
    const ramp = fade * sampleRate;
    for (const [frequency, first, second] of pairs) {
        const omega = 2 * Math.PI * frequency / sampleRate;
        const a = Math.round(first * sampleRate);
        const b = Math.round(second * sampleRate);
        const length = Math.round(step * sampleRate);
        for (let i = 0; i < length; i++) {
            const distance = i < length / 2 ? i : length - 1 - i;
            const gain = distance < ramp ? 0.5 - 0.5 * Math.cos(Math.PI * distance / ramp) : 1;
            pcm[a + i] = pcm[b + i] = gain * Math.sin(omega * i);
        }
    }
    return pcm;
}
