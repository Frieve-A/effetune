export function getBrowserAPI(win = globalThis.window) {
    return win?.electronAPI?.browser ?? null;
}
