export const SPEAKER_VIRTUALIZER_LAYOUTS = Object.freeze({
    '2.0': ['L', 'R'],
    '5.1': ['L', 'R', 'C', 'LFE', 'Ls', 'Rs'],
    '5.1.2': ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Ltm', 'Rtm'],
    '5.1.4': ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Ltf', 'Rtf', 'Ltb', 'Rtb'],
    '7.1': ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Lb', 'Rb'],
    '7.1.2': ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Lb', 'Rb', 'Ltm', 'Rtm'],
    '7.1.4': ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Lb', 'Rb', 'Ltf', 'Rtf', 'Ltb', 'Rtb'],
    '7.1.6': ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Lb', 'Rb', 'Ltf', 'Rtf', 'Ltm', 'Rtm', 'Ltb', 'Rtb'],
    '9.1.2': ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Lb', 'Rb', 'Lw', 'Rw', 'Ltm', 'Rtm'],
    '9.1.4': ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Lb', 'Rb', 'Lw', 'Rw', 'Ltf', 'Rtf', 'Ltb', 'Rtb'],
    '9.1.6': ['L', 'R', 'C', 'LFE', 'Ls', 'Rs', 'Lb', 'Rb', 'Lw', 'Rw', 'Ltf', 'Rtf', 'Ltm', 'Rtm', 'Ltb', 'Rtb']
});

export const SURROUND_ANGLES = Object.freeze([90, 100, 110, 120]);
export const REAR_ANGLES = Object.freeze([120, 135, 150]);
export const HEIGHT_ANGLES = Object.freeze([30, 45, 60]);

export function surroundDefault(layout) {
    return layout === '2.0' ? null : layout.startsWith('5.') ? 110 : 90;
}

export function layoutSpeakerDirection(speaker, config) {
    if (speaker === 'C') return [0, 0];
    const role = speaker.slice(1);
    const angle = { '': config.sa, s: config.su, b: config.ra, w: 60, tf: 45, tm: 90, tb: 135 }[role];
    return [speaker[0] === 'L' ? angle : -angle, role.startsWith('t') ? config.ha : 0];
}

export function layoutRouting(layout) {
    const channels = SPEAKER_VIRTUALIZER_LAYOUTS[layout];
    let lm = 0, cm = 0;
    for (const [index, speaker] of channels.entries()) {
        if (speaker !== 'LFE' && speaker.startsWith('L')) lm |= 1 << index;
        else if (speaker === 'C') cm |= 1 << index;
    }
    return { lc: channels.length, li: channels.indexOf('LFE'), lm, cm };
}
