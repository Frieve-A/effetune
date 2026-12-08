import { getAndroidBridge, holdAndroidScreenOn, isAndroidHost } from '../android/bridge.js';
import { getIOSBridge, holdIOSScreenOn, isIOSHost } from '../ios/bridge.js';

export function isMobileHost(windowRef = globalThis.window) {
    return isAndroidHost(windowRef) || isIOSHost(windowRef);
}

export function getMobileBridge(windowRef = globalThis.window) {
    return isIOSHost(windowRef) ? getIOSBridge(windowRef) : getAndroidBridge();
}

export function holdMobileScreenOn() {
    return isIOSHost() ? holdIOSScreenOn() : holdAndroidScreenOn();
}

export async function withMobileScreenOn(work) {
    const release = holdMobileScreenOn();
    try {
        return await work();
    } finally {
        release();
    }
}
