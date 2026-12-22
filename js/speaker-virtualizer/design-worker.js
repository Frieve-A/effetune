import { designSpeakerVirtualizer } from './design-core.js';
import { HRIR_DATA } from './hrir-data.generated.js';

globalThis.onmessage = async event => {
    const request = event.data;
    if (request?.type !== 'design') return;
    try {
        const multichannel = request.config.ly && request.config.ly !== '2.0'
            ? (await import('./hrir-multichannel-data.generated.js')).MULTICHANNEL_HRIR_DATA
            : undefined;
        const result = designSpeakerVirtualizer(request.config, HRIR_DATA, multichannel);
        const transfers = [result.payload];
        if (result.tailPayload) transfers.push(result.tailPayload);
        globalThis.postMessage({ type: 'result', requestId: request.requestId, ...result }, transfers);
    } catch (error) {
        globalThis.postMessage({
            type: 'error',
            requestId: request.requestId,
            code: error?.code || 'design-failed',
            message: error?.message || 'Speaker Virtualizer filter design failed.'
        });
    }
};
