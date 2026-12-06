function stringToUtf8Base64(text) {
    if (typeof TextEncoder === 'undefined') {
        return btoa(unescape(encodeURIComponent(text)));
    }

    const encoder = new TextEncoder();
    const bytes = encoder.encode(text);
    let binary = '';

    for (let i = 0; i < bytes.length; i += 0x8000) {
        const chunk = bytes.subarray(i, i + 0x8000);
        binary += String.fromCharCode(...chunk);
    }

    return btoa(binary);
}

function utf8Base64ToString(base64Text) {
    const binary = atob(base64Text);

    if (typeof TextDecoder === 'undefined') {
        return decodeURIComponent(escape(binary));
    }

    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    const decoder = new TextDecoder('utf-8', { fatal: true });

    return decoder.decode(bytes);
}

export function encodePipelineState(state) {
    return encodePipelineStateJson(JSON.stringify(state));
}

// Encode an already serialized pipeline state (the JSON text of encodePipelineState).
export function encodePipelineStateJson(json) {
    return stringToUtf8Base64(json);
}

export function decodePipelineState(encodedState) {
    return JSON.parse(utf8Base64ToString(encodedState));
}

export function decodeSharedPipeline(encoded) {
    if (!/^[A-Za-z0-9+/=]+$/.test(encoded)) throw new Error('Invalid base64 characters in pipeline parameter');
    const state = decodePipelineState(encoded);
    if (!Array.isArray(state)) throw new Error('Pipeline state must be an array');
    for (const plugin of state) {
        if (typeof plugin?.nm !== 'string' || !plugin.nm.trim()) throw new Error('Plugin name is required');
        if (plugin.en !== undefined && typeof plugin.en !== 'boolean') throw new Error('Plugin enabled state must be a boolean');
    }
    return state;
}

export function fragmentPipelineParam(location) {
    return new URLSearchParams(location?.hash?.slice(1)).get('p');
}

export function readPipelineParam(location) {
    return fragmentPipelineParam(location) ?? new URLSearchParams(location?.search).get('p');
}

const pipelineSessions = new WeakMap();

export function getPipelineUrlSession(windowRef) {
    if (!pipelineSessions.has(windowRef)) {
        const initial = readPipelineParam(windowRef.location);
        pipelineSessions.set(windowRef, {
            initial,
            explicit: initial !== null && initial !== windowRef.history?.state?.effetuneReflectedPipeline,
            reflected: initial,
            reloading: false
        });
    }
    return pipelineSessions.get(windowRef);
}

export function hasMultipleHeadphoneMeasurements(pipeline) {
    return pipeline.some(plugin => plugin.name === 'Headphone EQ' && plugin.selectedMeasurements?.length >= 2);
}

export const SHARE_URL_MAX_LENGTH = 2 * 1024 * 1024;

// Keep unrelated fragment fields (including a plain anchor) verbatim.
export function placePipelineParam(url, encoded, forceFragment) {
    const fragment = url.hash.slice(1).split('&').filter(field => !new URLSearchParams(field).has('p')).join('&');
    url.hash = fragment;
    if (encoded === null) {
        url.searchParams.delete('p');
        return;
    }
    url.searchParams.set('p', encoded);
    // URL serializes both pathname and search as percent-encoded ASCII.
    if (forceFragment || url.pathname.length + url.search.length > 4096) {
        url.searchParams.delete('p');
        const field = new URLSearchParams({ p: encoded }).toString();
        url.hash = fragment ? field + '&' + fragment : field;
    }
}

export function createShareUrl(param, encoded, forceFragment = false) {
    const url = new URL('https://effetune.frieve.com/effetune.html');
    if (param === 'p') placePipelineParam(url, encoded, forceFragment);
    else url.searchParams.set(param, encoded);
    return url.toString();
}
