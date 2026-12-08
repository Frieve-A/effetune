export const IOS_ORIGIN = 'http://127.0.0.1:18765';

const APP_PAGES = new Set([
    '/effetune.html', '/features/measurement/measurement.html', '/features/effetune_bench.html',
    '/features/room-tuning/room-tuning.html'
]);

export function isIOSHost(windowRef = globalThis.window) {
    return windowRef?.location?.origin === IOS_ORIGIN &&
        APP_PAGES.has(windowRef.location.pathname) &&
        typeof windowRef.webkit?.messageHandlers?.effetuneIOS?.postMessage === 'function';
}

export class IOSBridge {
    constructor(windowRef = globalThis.window) {
        if (!isIOSHost(windowRef)) throw new Error('iOS host is unavailable');
        this.window = windowRef;
    }

    async request(command, payload = {}) {
        try {
            return await this.window.webkit.messageHandlers.effetuneIOS.postMessage({ command, payload });
        } catch (cause) {
            const error = new Error('The iOS operation could not be completed', { cause });
            error.code = typeof cause === 'string' ? cause : cause?.message;
            if (error.code === 'cancelled') error.name = 'AbortError';
            throw error;
        }
    }

    on(event, listener) {
        const handle = ({ detail }) => {
            if (detail?.event === event) listener(detail.data);
        };
        this.window.addEventListener('effetune-ios', handle);
        return () => this.window.removeEventListener('effetune-ios', handle);
    }
}

let bridge;
export function getIOSBridge(windowRef = globalThis.window) {
    if (windowRef !== globalThis.window) return new IOSBridge(windowRef);
    if (!bridge || bridge.window !== windowRef) bridge = new IOSBridge(windowRef);
    return bridge;
}

let screenUsers = 0;
export function holdIOSScreenOn() {
    if (!isIOSHost()) return () => {};
    const host = getIOSBridge();
    const update = enabled => {
        void host.request('window.keepScreenOn', { enabled }).catch(error =>
            console.warn('Unable to change the iOS screen timeout behavior:', error));
    };
    if (++screenUsers === 1) update(true);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        if (--screenUsers === 0) update(false);
    };
}
