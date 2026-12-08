import { getIOSPluginHost } from '../ios/plugin-host.js';
import { sampleStreamSupply } from '../sfz/sample-stream-supply.js';

const WORKER_URL = new URL('./analysis-worker.js', import.meta.url);

function abortError() {
    return new DOMException('Pipeline render was cancelled', 'AbortError');
}

export function linkSampleProviders(factories) {
    const { port1, port2 } = new MessageChannel();
    const pending = new Map(), providers = new Map();
    let current = true, sequence = 0;
    const request = (type, _replyType, payload, transfer = []) => new Promise(resolve => {
        const requestId = ++sequence;
        pending.set(requestId, resolve);
        port1.postMessage({ type, ...payload, requestId }, transfer);
    });
    port1.onmessage = async ({ data }) => {
        if (data.type !== 'sfzStreamReady' && data.type !== 'sfzStreamPollNeeded') {
            pending.get(data.requestId)?.(data);
            pending.delete(data.requestId);
            return;
        }
        const { pluginId, generation } = data;
        let stream = providers.get(pluginId);
        try {
            if (data.type === 'sfzStreamReady') {
                stream?.provider?.close();
                stream = { generation, supply: sampleStreamSupply(data, request, () => current) };
                providers.set(pluginId, stream);
                stream.provider = await factories.get(pluginId)({ generation,
                    onProvider: provider => { stream.provider = provider; if (!current) provider.close(); },
                    publish: stream.supply.publish });
                if (!current) { stream.provider.close(); return; }
            }
            if (stream?.generation !== generation) throw new Error('Instrument sample generation changed');
            await stream.supply.poll(stream.provider);
            if (current) port1.postMessage({ type: 'sampleSupplyDone', pluginId, generation, ok: true });
        } catch (error) {
            if (current) {
                console.error('Offline sample supply failed:', error);
                port1.postMessage({ type: 'sampleSupplyDone', pluginId, generation, ok: false });
            }
        }
    };
    return { port: port2, release() {
        current = false;
        for (const stream of providers.values()) stream.provider?.close();
        for (const finish of pending.values()) finish({ ok: false });
        port1.close();
        port2.close();
    } };
}

export async function requestPipelineRender(snapshot, input, { signal, midiTimeline, midiTail, sampleProviders, onProgress } = {}) {
    if (signal?.aborted) throw abortError();
    if (typeof Worker === 'undefined') {
        if (typeof window !== 'undefined') throw new Error('Web Workers are unavailable');
        const { runRenderRequest } = await import('./analysis-worker.js');
        const { output } = await runRenderRequest({ snapshot, input, midiTimeline });
        if (signal?.aborted) throw abortError();
        return output;
    }
    const link = snapshot.iosAudioUnits && getIOSPluginHost()?.linkOffline(snapshot.iosAudioUnits);
    if (snapshot.iosAudioUnits && !link) throw new Error('The iOS Audio Unit host is unavailable');
    const samples = sampleProviders?.size && linkSampleProviders(sampleProviders);
    let worker;
    let onAbort;
    try {
        worker = new Worker(WORKER_URL, { type: 'module' });
        return await new Promise((resolve, reject) => {
            onAbort = () => reject(abortError());
            signal?.addEventListener('abort', onAbort, { once: true });
            worker.onmessage = ({ data }) => {
                if (data?.type === 'rendered') resolve(midiTail ? { channels: data.output, tail: data.tail } : data.output);
                else if (data?.type === 'renderProgress') onProgress?.(data.progress);
                else if (data?.type === 'error') {
                    const error = new Error(`Pipeline render failed (${data.code}): ${data.message}`);
                    error.code = data.code;
                    reject(error);
                }
            };
            worker.onerror = event => {
                event.preventDefault?.();
                reject(new Error(`Pipeline render worker failed: ${event.message || 'unknown error'}`));
            };
            worker.postMessage({ type: 'render', requestId: 1, snapshot, input,
                ...(midiTimeline && { midiTimeline }), ...(link && { audioUnitPort: link.port }),
                ...(midiTail && { midiTail }), ...(samples && { samplePort: samples.port }),
                ...(typeof onProgress === 'function' && { reportProgress: true }) },
            [...input.map(channel => channel.buffer), ...(link ? [link.port] : []), ...(samples ? [samples.port] : [])]);
        });
    } finally {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        worker?.terminate();
        link?.release();
        samples?.release();
    }
}
