import { designSpeakerVirtualizer } from './design-core.js';
import { HRIR_DATA } from './hrir-data.generated.js';

globalThis.onmessage = event => {
    const request = event.data;
    if (request?.type !== 'design') return;
    try {
        const result = designSpeakerVirtualizer(request.config, HRIR_DATA);
        globalThis.postMessage({ type: 'result', requestId: request.requestId, ...result }, [result.payload]);
    } catch (error) {
        globalThis.postMessage({
            type: 'error',
            requestId: request.requestId,
            code: error?.code || 'design-failed',
            message: error?.message || 'Speaker Virtualizer filter design failed.'
        });
    }
};
