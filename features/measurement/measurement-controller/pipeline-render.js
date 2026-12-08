// Renders measurement signals offline through the effect pipeline snapshot handed over
// from the main app, using the same analysis worker as the Pipeline Analyzer. A snapshot
// with enabled hosted nodes under the native driver renders in the offline engine (H-22).

import { OfflineEngine } from '../../../js/native/offline-engine.js';
import { requestPipelineRender } from '../../../js/pipeline-analyzer/render-request.js';

// The pipeline snapshot the controller's test signals are rendered through, or null for
// direct playback.
export function activePipelineSnapshot(controller) {
    return controller.measurementConfig?.effectPipeline ? controller.pipelineHandoff?.snapshot ?? null : null;
}

function abortError() {
    return new DOMException('Pipeline render was cancelled', 'AbortError');
}

// Message key of a failed pipeline render shown to the user.
export function pipelineRenderFailureKey(error) {
    return error?.code === 'plugin-host-failed' ? 'error:vst3ProcessingFailed' : 'error:pipelineRenderFailed';
}

// The resident engine stays open between renders and closes after idling or a failure.
let engineOpening = null;

function openEngine(format) {
    const opening = (engineOpening || Promise.resolve(null)).catch(() => null).then(engine => {
        if (engine?.matches(format)) return engine;
        engine?.close();
        return OfflineEngine.open('analysis', format);
    });
    engineOpening = opening;
    return opening;
}

async function renderThroughEngine(snapshot, input, signal, onPluginHostSkipped) {
    const engine = await openEngine({ sampleRate: snapshot.sampleRate, channelCount: snapshot.channelCount });
    let skipped = false;
    const rendered = engine.run(async () => {
        skipped = await engine.configure(snapshot);
        await engine.reset();
        return engine.renderAligned(input, signal);
    });
    const aborted = new Promise((_, reject) =>
        signal?.addEventListener('abort', () => reject(abortError()), { once: true }));
    const output = await Promise.race([rendered, aborted]);
    if (skipped && !signal?.aborted) onPluginHostSkipped?.();
    return output;
}

// Resolves with one Float32Array per pipeline channel, time-aligned with `input` and of
// the same length. Rejects with an AbortError when `signal` aborts.
export async function renderThroughPipeline(snapshot, input, { signal, onPluginHostSkipped } = {}) {
    if (signal?.aborted) throw abortError();
    if (snapshot.engine) return renderThroughEngine(snapshot, input, signal, onPluginHostSkipped);
    return requestPipelineRender(snapshot, input, { signal });
}
