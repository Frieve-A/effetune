function designerError(message, code) {
    return Object.assign(new Error(message), { code });
}

export function createSpeakerVirtualizerDesigner({ workerFactory } = {}) {
    const worker = workerFactory
        ? workerFactory()
        : new Worker(new URL('./design-worker.js', import.meta.url), { type: 'module' });
    let requestId = 0;
    let pending = null;
    let closed = false;

    const rejectPending = error => {
        pending?.reject(error);
        pending = null;
    };

    const close = error => {
        if (closed) return;
        closed = true;
        rejectPending(error);
        worker.terminate();
    };

    worker.onmessage = event => {
        const message = event.data;
        if (!pending || message?.requestId !== requestId) return;
        if (message.type === 'result') pending.resolve(message);
        else pending.reject(designerError(message.message, message.code || 'design-failed'));
        pending = null;
    };
    worker.onerror = event => {
        close(designerError(event.message || 'Speaker Virtualizer design worker failed.', 'worker-failed'));
    };

    return {
        get closed() { return closed; },
        design(config) {
            if (closed) {
                return Promise.reject(designerError('Speaker Virtualizer designer is closed.', 'designer-closed'));
            }
            rejectPending(designerError('Speaker Virtualizer design was superseded.', 'design-superseded'));
            requestId += 1;
            return new Promise((resolve, reject) => {
                pending = { resolve, reject };
                try {
                    worker.postMessage({ type: 'design', requestId, config });
                } catch (error) {
                    rejectPending(error);
                }
            });
        },
        close() {
            close(designerError('Speaker Virtualizer designer is closed.', 'designer-closed'));
        }
    };
}
