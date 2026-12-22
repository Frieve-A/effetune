export const HRIR_SAMPLE_RATE = 48000;
export const HRIR_LEAD_SAMPLES = 160;
export const SPEAKER_VIRTUALIZER_SAMPLE_RATES = Object.freeze([
    44100, 48000, 88200, 96000, 176400, 192000
]);

export const SPEAKER_VIRTUALIZER_HEAD_SIZE = Object.freeze({ min: 80, max: 120, step: 1 });
export const SPEAKER_VIRTUALIZER_ROOM_DECAY = Object.freeze({ min: 100, max: 500, step: 10 });
export const SPEAKER_VIRTUALIZER_DEFAULTS = Object.freeze({
    ly: '2.0', hd: 'ku100', sa: 30, su: 110, ra: 135, ha: 45, lg: 0,
    hs: 100, tc: 50, rm: 0, rd: 250
});

export function fdFor(sampleRate) {
    return Math.round(HRIR_LEAD_SAMPLES * sampleRate / HRIR_SAMPLE_RATE);
}
