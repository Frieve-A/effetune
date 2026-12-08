import { getIOSBridge, isIOSHost } from './bridge.js';

const sessions = new WeakMap();

export function listenForIOSAudioInterruptions(bridge, getPlayerState, isHidden, resume) {
    let interrupted;
    return bridge.on('audio.interruption', async state => {
        if (!Number.isSafeInteger(state?.id)) return;
        if (state.began) {
            const player = getPlayerState();
            interrupted = { id: state.id, track: player?.isPlaying ? player.currentTrack : null };
            return;
        }
        const previous = interrupted;
        if (!previous || previous.id !== state.id) return;
        interrupted = null;
        if (!state.shouldResume) return;
        const playingInterruptedTrack = () => {
            const player = getPlayerState();
            return previous.track != null && player?.isPlaying && player.currentTrack === previous.track;
        };
        if (isHidden() && !playingInterruptedTrack()) return;
        try {
            if (await bridge.request('audio.resumeAfterInterruption', { id: state.id }) && !interrupted) {
                const background = Boolean(playingInterruptedTrack());
                if (!isHidden() || background) resume(background);
            }
        } catch (error) {
            console.warn('The interrupted iOS audio session could not be reactivated:', error);
        }
    });
}

// AVAudioSession input identifiers are native port UIDs. WebKit uses opaque
// getUserMedia identifiers, so the native host selects the preferred port.
export function setIOSAudioInput(inputId, windowRef = globalThis.window) {
    if (!isIOSHost(windowRef)) return Promise.resolve();
    let session = sessions.get(windowRef);
    if (!session) {
        session = { pending: Promise.resolve(), capture: null, inputId: null };
        sessions.set(windowRef, session);
    }
    const operation = session.pending.then(async () => {
        const bridge = getIOSBridge(windowRef);
        const capture = Boolean(inputId);
        if (session.capture !== capture) {
            await bridge.request('audio.configure', { input: capture });
            session.capture = capture;
            session.inputId = null;
        }
        if (capture && session.inputId !== inputId) {
            await bridge.request('audio.selectInput', { id: inputId });
            session.inputId = inputId;
        }
    });
    session.pending = operation.catch(() => {});
    return operation;
}
