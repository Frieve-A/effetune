import { isAndroidHost } from '../../js/android/bridge.js';

const TAB_KEY = 'effetune_feature_return_tab';
const FEATURE_REQUEST = 'effetune_feature_request_on_return';
const FEATURE_CONTEXT = 'effetune_feature_entry_context';
export const TRANSIENT_PIPELINE_STATE_STORAGE_KEY = 'effetune_transient_pipeline_state';

export function featureReturnTab(win = window) {
    try {
        return win.sessionStorage?.getItem(TAB_KEY);
    } catch {
        return null;
    }
}

export function saveFeatureReturnTab(tab) {
    try {
        if (tab) window.sessionStorage?.setItem(TAB_KEY, tab);
        else window.sessionStorage?.removeItem(TAB_KEY);
    } catch {
        // Page navigation is still available when session storage is disabled.
    }
}

function takeOnce(key) {
    try {
        const value=window.sessionStorage?.getItem(key);
        window.sessionStorage?.removeItem(key);
        if(!value)return null;
        const payload=JSON.parse(value);
        return payload && ['measurement','room-tuning'].includes(payload.page) &&
            typeof payload.projectId==='string' && payload.projectId &&
            (payload.measurementId===undefined || typeof payload.measurementId==='string')?payload:null;
    } catch {
        return null;
    }
}

export const takeFeatureRequest=()=>takeOnce(FEATURE_REQUEST);

export function saveFeatureContext(payload) {
    try {
        if(payload)window.sessionStorage?.setItem(FEATURE_CONTEXT,JSON.stringify(payload));
        else window.sessionStorage?.removeItem(FEATURE_CONTEXT);
    } catch {
        // Feature pages remain available without session storage.
    }
}

export function takeFeatureContext(page) {
    const context=takeOnce(FEATURE_CONTEXT);
    return context?.page===page?context:null;
}

export async function returnToEffeTune(mainPath, { feature = null } = {}) {
    const remember=()=>{
        if(feature)window.sessionStorage.setItem(FEATURE_REQUEST,JSON.stringify(feature));
    };
    if(!feature)takeFeatureRequest();
    if (window.electronAPI) {
        try {
            remember();
            const result = await window.electronAPI.navigateToMain();
            if (!result?.success) throw new Error(result?.error || 'Main window unavailable');
        } catch (error) {
            if (feature) {
                takeFeatureRequest();
                throw error;
            }
            console.error('Failed to return to EffeTune:', error);
        }
        return;
    }
    const main = new URL(mainPath, window.location.href);
    const android = isAndroidHost();
    if (android && !feature) {
        const navigation = window.navigation;
        const previous = navigation?.currentEntry
            ? navigation.entries()[navigation.currentEntry.index - 1]?.url
            : document.referrer;
        if (previous && window.history.length > 1) {
            const source = new URL(previous);
            if (source.origin === main.origin && source.pathname === main.pathname) {
                window.history.back();
                return;
            }
        }
    }
    if (!featureReturnTab()) saveFeatureReturnTab('effects');
    try {
        if (window.sessionStorage?.getItem(TRANSIENT_PIPELINE_STATE_STORAGE_KEY)) {
            main.searchParams.set('restorePipeline', 'transient');
        }
    } catch {
        // A direct visit can return without a saved pipeline.
    }
    try {
        remember();
        if (android) window.location.replace(main.href);
        else window.location.href = main.href;
    } catch(error) {
        if(feature)takeFeatureRequest();
        throw error;
    }
}
