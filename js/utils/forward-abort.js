// A short-lived operation can also stop independently of its parent.
export function forwardAbort(signal, controller) {
    const abort = () => controller.abort(signal.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    return () => signal?.removeEventListener('abort', abort);
}
