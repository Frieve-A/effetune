import { recordDiagnosticEvent, rememberDiagnosticNames } from './diagnostics/diagnostic-log.js';
import { getSettingsStorage } from './settings-storage.js';
import { LIBRARY_STYLESHEET } from './utils/app-stylesheets.js';
import { PluginManager } from './plugin-manager.js';
import { AudioManager } from './audio-manager.js';
import { NetworkOutputIntegration } from './electron/networkOutputIntegration.js';
import { AndroidAudioManager } from './android/audio-manager.js';
import { NativeAudioManager } from './native/audio-manager.js';
import { IOSAudioManager } from './ios/audio-manager.js';
import { iosAudioDriver } from './ios/audio-engine.js';
import { isAndroidHost } from './android/bridge.js';
import { getIOSBridge, isIOSHost } from './ios/bridge.js';
import { listenForIOSAudioInterruptions } from './ios/audio-session.js';
import { getBrowserAPI } from './browser/platform.js';
import { UIManager } from './ui-manager.js';
import { isArchivePlaybackInput } from './ui/audio-player/archive-playback-selection.js';
import { electronIntegration } from './electron-integration.js';
import { applySerializedState } from './utils/serialization-utils.js';
import { decodeSharedPipeline, fragmentPipelineParam, getPipelineUrlSession, readPipelineParam } from './utils/pipeline-state-codec.js';
import { startRendererWatchdogHeartbeat } from './electron-watchdog.js';
import {
    registerPipelineStateCloseHandler,
    startApplication
} from './app-bootstrap.js';
import { normalizeMusicLibraryStartupView } from './library/constants.js';
import { MIC_DENIED_PREFIX } from './audio/audio-io-manager.js';
import { findPreferredOutputDevice } from './audio/output-device-selection.js';
import { installSpaceKeyGuard } from './utils/space-key-guard.js';
import { installDpadNavigation } from './ui/dpad-navigation.js';
import { loadStylesheet, waitForStylesheets } from './utils/classic-script-loader.js';
import { shouldAutoStart } from './ui/onboarding-tour.js';
import { featureReturnTab, saveFeatureContext, saveFeatureReturnTab, takeFeatureRequest, TRANSIENT_PIPELINE_STATE_STORAGE_KEY } from '../features/measurement/return-to-effetune.js';

const TRANSIENT_PIPELINE_RESTORE_PARAM = 'restorePipeline';
const TRANSIENT_PIPELINE_RESTORE_VALUE = 'transient';
const RELOAD_PIPELINE_RESTORE_VALUE = 'reload';

function isSuccessfulAudioGraphBuild(result) {
    return typeof result !== 'string' || result.length === 0;
}

// Free the Space key from the browser's page-scroll default as early as
// possible, so it stays available for host applications embedding this UI.
installSpaceKeyGuard();
installDpadNavigation(document);

// Make electronIntegration globally accessible first
window.electronIntegration = electronIntegration;

function getFullPipelineStateForSave(audioManager, pipelineManager) {
    const core = pipelineManager?.core;
    if (!audioManager || !core) {
        return null;
    }

    const serialize = pipeline => pipeline
        ? pipeline.map(plugin =>
            core.getSerializablePluginState(plugin, false, false, false)
        )
        : null;

    return {
        pipelineA: serialize(audioManager.pipelineA),
        pipelineB: serialize(audioManager.pipelineB),
        currentPipeline: audioManager.currentPipeline === 'B' ? 'B' : 'A'
    };
}

// Function to get the current pipeline state for saving
function getPipelineStateForSave() {
    if (!window.electronAPI || !window.electronIntegration || !window.electronIntegration.isElectron) {
        return null;
    }

    // Get the latest state from audioManager to ensure we save the current state
    if (!window.audioManager || !window.pipelineManager) {
        return null;
    }

    const currentPipeline = window.audioManager.getCurrentPipeline();
    if (!currentPipeline || currentPipeline.length === 0) {
        return null;
    }

    return currentPipeline.map(plugin =>
        window.pipelineManager.core.getSerializablePluginState(plugin, false, false, false)
    );
}

// The saved pipeline state with fresh hosted plug-in state bodies (plan 2.9, H-19).
async function getRefreshedPipelineStateForSave() {
    await window.HostedPlugin?.refreshStateBodies(window.audioManager?.getCurrentPipeline?.());
    return getPipelineStateForSave();
}

// Function to write the current pipeline state to file on app exit (legacy, used for manual save)
async function writePipelineStateToFile() {
    const pipelineState = await getRefreshedPipelineStateForSave();
    if (!pipelineState) {
        return;
    }

    try {
        // Use the IPC method to save pipeline state to file
        const result = await window.electronAPI.savePipelineStateToFile(pipelineState);

        if (!result.success) {
            console.error('Failed to save pipeline state to file:', result.error);
        }
    } catch (error) {
        console.error('Failed to save pipeline state to file:', error);
    }
}

// Set up listener for pipeline state request from main process (for window close)
registerPipelineStateCloseHandler(
    getRefreshedPipelineStateForSave,
    () => window.audioManager?.fadeOutOutputForTeardown?.()
);

// Function to load pipeline state from file when in Electron environment
async function loadPipelineState(forceLoad = false) {
    if (!window.electronAPI || !window.electronIntegration || !window.electronIntegration.isElectron) {
        return null;
    }
    
    // Double-check that we should load the pipeline state
    if (!forceLoad && window.__FORCE_SKIP_PIPELINE_STATE_LOAD === true) {
        return null;
    }
    
    // Check the pipelineStateLoaded flag again
    if (!forceLoad && window.pipelineStateLoaded !== true) {
        return null;
    }
    
    try {
        // Get app path from Electron - this should respect portable mode settings
        const appPath = await window.electronAPI.getPath('settings');
        
        // Use path.join for cross-platform compatibility
        const filePath = await window.electronAPI.joinPaths(appPath, 'pipeline-state.json');
        
        // Check if file exists
        const fileExists = await window.electronAPI.fileExists(filePath);
        
        if (!fileExists) {
            console.log('Pipeline state file does not exist at path:', filePath);
            return null;
        }
        
        // Read pipeline state from file
        const result = await window.electronAPI.readFile(filePath);
        
        if (!result.success) {
            throw new Error(result.error);
        }
        
        // Parse pipeline state
        const pipelineState = JSON.parse(result.content);
        
        return pipelineState;
    } catch (error) {
        console.error('Error loading pipeline state:', error);
        return null;
    }
}

// Set up event listener for preset file opening from command line arguments
// This is now handled in electron-integration.js to avoid duplicate event handlers
// The path will be stored in window.pendingPresetFilePath for later use

const isFirstLaunchPromise = Promise.resolve(false);

function getStartupDocument(windowRef = window) {
    return windowRef.document || (typeof document !== 'undefined' ? document : null);
}

const initialStartupSearchByWindow = new WeakMap();

// Capture the launch request before URL reflection, including same-document share navigation.
function captureInitialStartupSearch(windowRef = window) {
    if (!windowRef || typeof windowRef !== 'object') {
        return '';
    }
    if (initialStartupSearchByWindow.has(windowRef)) {
        return initialStartupSearchByWindow.get(windowRef);
    }
    let search = '';
    try {
        search = windowRef.location?.search || '';
        const params = new URLSearchParams(search);
        const session = getPipelineUrlSession(windowRef);
        // Startup view and tour checks only need the presence of an explicit pipeline.
        if (session.explicit) params.set('p', '');
        else params.delete('p');
        search = params.toString();
        windowRef.addEventListener?.('hashchange', event => {
            if (session.reloading || event.newURL !== windowRef.location.href) return;
            const incoming = fragmentPipelineParam(new URL(event.newURL));
            if (!incoming || incoming === session.reflected || incoming === readPipelineParam(new URL(event.oldURL))) return;
            try {
                decodeSharedPipeline(incoming);
            } catch {
                return;
            }
            session.reloading = true;
            clearTimeout(windowRef.uiManager?._updateURLTimeout);
            const historyState = windowRef.history.state;
            if (historyState?.effetuneReflectedPipeline !== undefined) {
                const explicitState = { ...historyState };
                delete explicitState.effetuneReflectedPipeline;
                windowRef.history.replaceState(explicitState, '', windowRef.location.href);
            }
            windowRef.location.reload();
        });
    } catch (error) {
        search = '';
    }
    initialStartupSearchByWindow.set(windowRef, search);
    removeSharedVisualizerParam(windowRef);
    return search;
}

// A Visualizer share link is applied once from the captured search. Remove it from the live URL
// before the pipeline URL reflection can copy it forward and reapply it on every reload.
function removeSharedVisualizerParam(windowRef) {
    try {
        const params = new URLSearchParams(windowRef.location?.search || '');
        if (!params.has('v')) return;
        params.delete('v');
        const search = params.toString();
        windowRef.history?.replaceState?.(
            windowRef.history.state,
            '',
            `${windowRef.location.pathname}${search ? `?${search}` : ''}${windowRef.location.hash || ''}`
        );
    } catch (error) {
        console.warn('Failed to remove Visualizer share link from the address:', error);
    }
}

function hasExplicitStartupViewRequest(windowRef = window) {
    try {
        const params = new URLSearchParams(captureInitialStartupSearch(windowRef));
        return Boolean(featureReturnTab(windowRef)) || params.has('p') ||
            params.has('dbt') ||
            params.has('v') ||
            params.get(TRANSIENT_PIPELINE_RESTORE_PARAM) === TRANSIENT_PIPELINE_RESTORE_VALUE;
    } catch (error) {
        return false;
    }
}

function markTransientPipelineRestoreRequest(windowRef = window, value = TRANSIENT_PIPELINE_RESTORE_VALUE) {
    try {
        if (typeof windowRef.history?.replaceState !== 'function') {
            return false;
        }
        const params = new URLSearchParams(windowRef.location?.search || '');
        params.set(TRANSIENT_PIPELINE_RESTORE_PARAM, value);
        const pathname = windowRef.location?.pathname || 'effetune.html';
        const search = params.toString();
        const hash = windowRef.location?.hash || '';
        windowRef.history.replaceState(
            windowRef.history?.state ?? {},
            '',
            `${pathname}${search ? `?${search}` : ''}${hash}`
        );
        return true;
    } catch (error) {
        console.warn('Failed to mark feature pipeline restore request:', error);
        return false;
    }
}

function consumeTransientPipelineRestoreRequest(windowRef = window) {
    try {
        const params = new URLSearchParams(windowRef.location?.search || '');
        const restore = params.get(TRANSIENT_PIPELINE_RESTORE_PARAM);
        if (restore !== TRANSIENT_PIPELINE_RESTORE_VALUE && restore !== RELOAD_PIPELINE_RESTORE_VALUE) {
            return false;
        }

        params.delete(TRANSIENT_PIPELINE_RESTORE_PARAM);
        const pathname = windowRef.location?.pathname || 'effetune.html';
        const search = params.toString();
        const hash = windowRef.location?.hash || '';
        windowRef.history?.replaceState?.(
            windowRef.history?.state ?? {},
            '',
            `${pathname}${search ? `?${search}` : ''}${hash}`
        );
        return true;
    } catch (error) {
        console.warn('Failed to consume pipeline restore request:', error);
        return false;
    }
}

function takeTransientPipelineState(restore) {
    try {
        const serializedState = restore && window.sessionStorage?.getItem(TRANSIENT_PIPELINE_STATE_STORAGE_KEY);
        window.sessionStorage?.removeItem(TRANSIENT_PIPELINE_STATE_STORAGE_KEY);
        if (!serializedState) {
            return null;
        }

        const state = JSON.parse(serializedState);
        if (!Array.isArray(state?.pipelineA) ||
            (state.pipelineB !== null && !Array.isArray(state.pipelineB))) {
            return null;
        }
        return state;
    } catch (error) {
        console.warn('Failed to load feature pipeline state:', error);
        return null;
    }
}

function getCachedStartupConfig(windowRef = window) {
    return windowRef.appConfig || windowRef.electronIntegration?.config || null;
}

function shouldUseLibraryStartupView(config, windowRef = window) {
    return config?.startupView === 'library' && !hasExplicitStartupViewRequest(windowRef);
}

function addDocumentBodyClass(documentRef, className) {
    const body = documentRef?.body;
    if (!body) return;
    if (body.classList?.add) {
        body.classList.add(className);
        return;
    }
    const classes = new Set(String(body.className || '').split(/\s+/).filter(Boolean));
    classes.add(className);
    body.className = Array.from(classes).join(' ');
}

function applyInitialStartupViewClass(config, windowRef = window) {
    if (config?.startupView === 'browser' && getBrowserAPI(windowRef) && !hasExplicitStartupViewRequest(windowRef)) {
        addDocumentBodyClass(getStartupDocument(windowRef), 'view-browser');
        return;
    }
    if (config?.startupView === 'visualizer' && !hasExplicitStartupViewRequest(windowRef)) {
        addDocumentBodyClass(getStartupDocument(windowRef), 'view-visualizer');
        return;
    }
    if (!shouldUseLibraryStartupView(config, windowRef)) return;
    const documentRef = getStartupDocument(windowRef);
    // The class only hides the effect pipeline once the Music Library sheet is present,
    // so it has to be requested here rather than when the library modules load.
    loadStylesheet(LIBRARY_STYLESHEET, { documentRef });
    addDocumentBodyClass(documentRef, 'view-library');
}

// A suspended or monitoring context can leave WebAssembly assets unready for the whole
// default wait, so the hand-off gives up early and lets navigation proceed.
const MEASUREMENT_HANDOFF_ASSET_TIMEOUT_MS = 2000;

async function saveMeasurementPipelineHandoff(audioManager, workletSync, speakerDistortion) {
    const [{ buildPipelineProcessingSnapshot }, handoffStore] = await Promise.all([
        import('./pipeline-analyzer/pipeline-snapshot.js'),
        import('./pipeline-analyzer/pipeline-handoff-store.js')
    ]);
    // With the Standard driver the measurement passes enabled hosted nodes through (plan 1.3).
    const pluginHostSkipped = window.HostedPlugin?.skippedByStandardDriver?.(
        audioManager?.getCurrentPipeline?.() ?? audioManager?.pipeline) === true;
    const put = processing => handoffStore.putPipelineHandoff({ ...processing, speakerDistortion, vst3Skipped: pluginHostSkipped });
    try {
        await put(await buildPipelineProcessingSnapshot({
            audioManager,
            workletSync,
            assetTimeoutMs: MEASUREMENT_HANDOFF_ASSET_TIMEOUT_MS
        }));
    } catch (error) {
        // Never leave an entry from an earlier navigation for the measurement page to pick up.
        // Without a snapshot the page offers no pipeline option but still receives the
        // effect's request.
        await (speakerDistortion ? put({ snapshot: null, pluginNames: [] }) : handoffStore.clearPipelineHandoff())
            .catch(replaceError =>
                console.warn('Failed to replace the previous pipeline hand-off:', replaceError));
        throw error;
    }
}

class App {
    constructor(dependencies = {}) {
        const PluginManagerClass = dependencies.PluginManagerClass || PluginManager;
        const AudioManagerClass = dependencies.AudioManagerClass ||
            (isAndroidHost() ? AndroidAudioManager : isIOSHost() && iosAudioDriver() === 'coreaudio' ? IOSAudioManager :
                ['wasapi','asio','miniaudio'].includes(window.electronAPI?.audioEngine?.startupDriver?.()) ? NativeAudioManager : AudioManager);
        const UIManagerClass = dependencies.UIManagerClass || UIManager;
        // Freeze the launch-time query string before the pipeline starts reflecting itself into it
        captureInitialStartupSearch(window);
        this.startupConfig = dependencies.startupConfig || getCachedStartupConfig(window) || null;

        // Initialize core components
        this.pluginManager = dependencies.pluginManager || new PluginManagerClass();
        this.audioManager = dependencies.audioManager || new AudioManagerClass();
        // Lives as long as the app so the worklet keeps its Network Output port
        // across player open/close cycles (no-op outside Electron).
        this.networkOutputIntegration = new NetworkOutputIntegration(this.audioManager);
        
        // Initialize UI components
        this.uiManager = dependencies.uiManager || new UIManagerClass(this.pluginManager, this.audioManager);
        this.loadStartupConfig = dependencies.loadStartupConfig || (async () => {
            const { loadConfig } = await import('./electron/config-store.js');
            const isElectron = window.electronIntegration?.isElectronEnvironment?.() ||
                window.electronIntegration?.isElectron ||
                false;
            return loadConfig(isElectron);
        });
        this.loadPipelineState = dependencies.loadPipelineState || loadPipelineState;
        this.savePipelineHandoff = dependencies.savePipelineHandoff ||
            (speakerDistortion => saveMeasurementPipelineHandoff(
                this.audioManager,
                this.uiManager.pipelineManager?.core?.workletSync,
                speakerDistortion
            ));

        // Set pipeline manager reference in audio manager
        this.audioManager.pipelineManager = this.uiManager.pipelineManager;
        
        // Track whether preferred output device was absent on last devicechange scan
        // Used to detect absent→present transitions for HDMI reconnect recovery
        this._preferredDeviceWasAbsent = false;

        // HDMI reconnect throttling: timestamp of last reconnect handling (0 = never)
        this._lastHdmiReconnectResetTime = 0;
        // Debounce timer for disconnect: avoids immediate fallback reset during HDMI oscillation
        this._disconnectDebounceTimer = null;
        // Guard against concurrent handleOutputDeviceChange executions
        this._deviceChangeInProgress = false;
        this._deviceChangePending = false;
        // App-start timestamp — used to skip auto-relaunch immediately after launch
        // to prevent infinite relaunch loops when HDMI is unstable at startup
        this._appStartTime = Date.now();
        this.startupWarningMessage = null;
        this.restoringTransientPipeline = false;
        this.startupViewPreferencePromise = null;
        this.midiControllerManager = null;
        this.midiControllerManagerPromise = null;

        // Make managers globally accessible for preset functionality
        window.pluginManager = this.pluginManager;
        window.pipelineManager = this.uiManager.pipelineManager;

        window.electronAPI?.onOpenFrequencyResponseMeasurement?.(
            page => this.openFeaturePage(page === 'room-tuning'
                ? 'features/room-tuning/room-tuning.html' : 'features/measurement/measurement.html')
        );
        // Entry point of the Distortion Correction effect; the request reaches
        // Acoustic Measurement through the pipeline hand-off.
        window.openSpeakerDistortionMeasurement = request =>
            this.openFeaturePage('features/measurement/measurement.html', { speakerDistortion: request });
        window.electronAPI?.onReloadWithPipelineState?.(
            () => this.reloadWithPipelineState()
        );
    }

    getPipelineStateForFeatureNavigation() {
        return getFullPipelineStateForSave(this.audioManager, this.uiManager?.pipelineManager);
    }

    // Plan 2.9: paths that carry hosted plug-in state bodies first fetch fresh ones from the engine.
    async refreshPluginHostStateBodies() {
        await window.HostedPlugin?.refreshStateBodies([
            ...(this.audioManager?.pipelineA || []),
            ...(this.audioManager?.pipelineB || [])
        ]);
    }

    async openFeaturePage(path, { speakerDistortion, featureContext } = {}) {
        const tab = this.uiManager.layoutMode?.isMobile && this.uiManager.mobileNav?.getCurrentView();
        const rememberTab = () => {
            if (tab) saveFeatureReturnTab(tab === 'visualizer' ? 'effects' : tab);
            saveFeatureContext(featureContext);
        };
        const navigate = async () => {
            // WebKit can freeze the old page before its pagehide cleanup releases the OPFS catalog.
            if (isIOSHost()) await this.uiManager.disposeLibraryManager();
            rememberTab();
            try { window.location.href = path; }
            catch(error) {
                saveFeatureReturnTab(null);
                saveFeatureContext(null);
                throw error;
            }
        };
        const isMeasurementPage = /(?:^|\/)measurement\/measurement\.html$/.test(path);
        const isRoomTuningPage = path === 'features/room-tuning/room-tuning.html';
        if (!isMeasurementPage && !isRoomTuningPage) {
            await this.audioManager.fadeOutOutputForTeardown?.();
            await navigate();
            return;
        }

        let pipelineState = null;
        try {
            await this.refreshPluginHostStateBodies();
            pipelineState = this.getPipelineStateForFeatureNavigation();
        } catch (error) {
            console.error('Failed to prepare the effect pipeline for feature navigation:', error);
        }
        const isElectron = window.electronIntegration?.isElectron === true ||
            window.electronIntegration?.isElectronEnvironment?.() === true;

        if (isElectron && window.electronAPI?.openFrequencyResponseMeasurement) {
            if (isMeasurementPage) await this.handOffPipelineToMeasurement(speakerDistortion);
            const fadeToken = await this.audioManager.fadeOutOutputForTeardown?.();
            let opened = false;
            try {
                rememberTab();
                const result = await window.electronAPI.openFrequencyResponseMeasurement(pipelineState,
                    isMeasurementPage ? 'measurement' : 'room-tuning');
                opened = result?.success === true;
                if (!opened) {
                    console.error('Failed to open feature page:', result?.error);
                }
            } catch (error) {
                console.error('Failed to open feature page:', error);
            }
            if (!opened) {
                saveFeatureReturnTab(null);
                saveFeatureContext(null);
                this.audioManager.fadeInOutputForToken?.(fadeToken);
            }
            return;
        }

        this.uiManager.flushPipelineStateToLocalStorage?.();
        try {
            if (!pipelineState) {
                throw new Error('The effect pipeline snapshot is unavailable.');
            }
            if (typeof window.sessionStorage?.setItem !== 'function') {
                throw new Error('Session storage is unavailable.');
            }
            window.sessionStorage.setItem(
                TRANSIENT_PIPELINE_STATE_STORAGE_KEY,
                JSON.stringify(pipelineState)
            );
            if (!markTransientPipelineRestoreRequest()) {
                throw new Error('The restore marker could not be set.');
            }
        } catch (error) {
            console.warn('Failed to save feature pipeline state:', error);
            try {
                window.sessionStorage?.removeItem?.(TRANSIENT_PIPELINE_STATE_STORAGE_KEY);
            } catch (cleanupError) {
                console.warn('Failed to clear incomplete feature pipeline state:', cleanupError);
            }
            this.uiManager.setError('error.featureNavigationFailed', true);
            return;
        }
        if (isMeasurementPage) await this.handOffPipelineToMeasurement(speakerDistortion);
        await this.audioManager.fadeOutOutputForTeardown?.();
        await navigate();
    }

    // Runs while the live pipeline is still intact. A failure only leaves the measurement
    // page without the pipeline option, so it is logged and navigation continues.
    async handOffPipelineToMeasurement(speakerDistortion) {
        try {
            await this.savePipelineHandoff(speakerDistortion);
        } catch (error) {
            console.warn('The effect pipeline could not be handed to the measurement page:', error);
        }
    }

    async prepareWebUpdate() {
        let fadeToken;
        const restore = () => {
            try {
                window.sessionStorage.removeItem(TRANSIENT_PIPELINE_STATE_STORAGE_KEY);
                consumeTransientPipelineRestoreRequest();
            } finally {
                this.audioManager.fadeInOutputForToken?.(fadeToken);
            }
        };
        try {
            await this.refreshPluginHostStateBodies();
            const pipelineState = this.getPipelineStateForFeatureNavigation();
            if (!pipelineState) throw new Error('The effect pipeline snapshot is unavailable.');
            this.uiManager.flushPipelineStateToLocalStorage?.();
            await this.uiManager.audioPlayer?.playbackManager?.savePlayerState?.();
            await this.uiManager.libraryView?.saveUIState?.();
            window.sessionStorage.setItem(TRANSIENT_PIPELINE_STATE_STORAGE_KEY, JSON.stringify(pipelineState));
            if (!markTransientPipelineRestoreRequest(window, RELOAD_PIPELINE_RESTORE_VALUE)) {
                throw new Error('The pipeline restore marker could not be set.');
            }
            fadeToken = await this.audioManager.fadeOutOutputForTeardown?.();
            return restore;
        } catch (error) {
            try { restore(); } catch (restoreError) {
                console.warn('Could not clear incomplete web update state:', restoreError);
            }
            throw error;
        }
    }

    async reloadWithPipelineState() {
        if (isIOSHost()) {
            const restore = await this.prepareWebUpdate();
            try { window.location.reload(); }
            catch (error) { restore(); throw error; }
            return;
        }
        let pipelineState = null;
        try {
            await this.refreshPluginHostStateBodies();
            pipelineState = this.getPipelineStateForFeatureNavigation();
        } catch (error) {
            console.error('Failed to prepare the effect pipeline for reload:', error);
        }

        const fadeToken = await this.audioManager.fadeOutOutputForTeardown?.();
        let reloaded = false;
        try {
            const result = await window.electronAPI?.reloadWindow?.(pipelineState);
            reloaded = result?.success === true;
            if (!reloaded) {
                console.error('Failed to reload the application:', result?.error);
            }
        } catch (error) {
            console.error('Failed to reload the application:', error);
        }
        if (!reloaded) {
            this.audioManager.fadeInOutputForToken?.(fadeToken);
            this.uiManager.setError('error.pipelineReloadFailed', true);
        }
    }

    async initialize() {
        const presentationReady = Promise.allSettled([
            this.uiManager.localizationReady,
            this.uiManager.pipelineAnalyzerLoadPromise,
            displayAppVersion()
        ]);
        // Fetch and compile the WASM DSP while plugins load so worklet startup
        // does not wait for it on a cold visit.
        void this.audioManager.prefetchDspModule();
        try {
            this.hadSavedPipelineState = await this.hasSavedPipelineState();
            this.uiManager.updateLoadingProgress(0);

            // Open the configured startup view before the effect pipeline can paint.
            // The same promise is awaited once startup content has been handled.
            void this.applyStartupViewPreference();
            
            // Load plugins (definitions only, not instances)
            await this.pluginManager.loadPlugins();

            // Initialize UI components (non-blocking)
            this.uiManager.initPluginList();
            this.uiManager.initDragAndDrop();
            
            this.uiManager.updateLoadingProgress();

            // Initialize audio context and input/output (without AudioWorklet)
            // This allows the audio context to be created early, but defers
            // the heavy AudioWorklet initialization until after GUI is rendered
            const audioInitResult = await this.audioManager.initAudio();
            const audioRuntimeReady = !(typeof audioInitResult === 'string' &&
                audioInitResult.startsWith('Audio Error:') &&
                !audioInitResult.startsWith(MIC_DENIED_PREFIX));
            
            // Store the audio initialization result for later
            this.audioInitResult = audioInitResult;

            // If there's an error, store it for display at the end of initialization
            if (audioInitResult && typeof audioInitResult === 'string' && audioInitResult.startsWith('Audio Error:')) {
                this.hasAudioError = true;
                console.warn('Audio initialization error detected:', audioInitResult); // Just log the error, don't display it yet
            }
            
            // Initialize audio UI components that don't depend on AudioWorklet
            this.uiManager.initAudio();
            
            // Initialize basic UI without pipeline
            this.uiManager.updatePipelineUI(true);
            
            // The desktop window stays hidden until initialization finishes. Chromium
            // can report document.hidden=false without scheduling animation frames
            // there, so desktop startup must not wait for a paint before continuing.
            // A visible web page can paint its loading UI before worklet setup.
            if (!window.electronIntegration?.isElectron && !document.hidden) {
                await new Promise(resolve => requestAnimationFrame(() => {
                    requestAnimationFrame(resolve);
                }));
            }
            
            // First initialize AudioWorklet (before creating plugins)
            const audioWorkletReady = await this.initializeAudioWorklet();
            
            // Initialize pipeline state and build audio pipeline as a single operation
            // This ensures plugins are created with AudioWorklet already initialized
            const audioGraphReady = await this.initializeAndBuildPipeline();

            // All updatePlugins messages from the startup sequence (saved state,
            // startup/CLI/tray preset) have been posted to the worklet by now.
            // The output gain has been held at 0 since initAudioOutput so nothing
            // could leak through. Finish the optional JS/WASM choice while the
            // graph is still private, then publish it with one safety fade
            // once the worklet plays that publication at full level.
            await this.audioManager.waitForDspActivationBeforeOutput?.();
            await this.audioManager.fadeInOutputWhenReady();

            // Power ownership starts only after the initial graph and output
            // safety fade are fully established.
            const powerRuntimeReady = typeof this.audioManager.startPowerPolicyController === 'function';
            if (powerRuntimeReady) {
                await this.audioManager.startPowerPolicyController();
            }

            if (audioRuntimeReady && audioWorkletReady && audioGraphReady && powerRuntimeReady) {
                if (isAndroidHost()) await import('./android/openhome.js');
                else if (isIOSHost()) await import('./ios/openhome.js');
                await this.uiManager.setOpenHomeRemoteRuntimeReady?.();
            }

            // LAN remote control (remote-v1); does nothing unless enabled in main.
            import('./remote/remote-control.js')
                .then(module => module.startRemoteControl(window))
                .catch(error => console.warn('Remote control unavailable:', error));

            // Set up event listeners and finalize initialization
            this.setupEventListeners();

            // Display any errors
            this.handleErrors();

            // Signal to the main process that we're ready to receive music files
            if (window.electronAPI && window.electronAPI.signalReadyForMusicFiles) {
                const files = await window.electronAPI.signalReadyForMusicFiles();
                if (files?.length) window.pendingMusicFiles = [...(window.pendingMusicFiles || []), ...files];
            }
            
            // Signal to the main process that we're ready to receive update notifications
            if (window.electronAPI && window.electronAPI.signalReadyForUpdates) {
                window.electronAPI.signalReadyForUpdates().catch(error => {
                    console.error('Error signaling ready for updates:', error);
                });
            }
            
            // The archive picker needs a presented window before it can receive input.
            if (!window.pendingMusicFiles?.some(isArchivePlaybackInput)) await this.processCommandLineArguments();

            // Apply the configured initial view after startup content has been handled.
            await this.applyStartupViewPreference();
        } catch (error) {
            console.error('Initialization error:', error);
            this.uiManager.setError('error.initializationFailed', true);
            return;
        } finally {
            await Promise.allSettled([presentationReady, this.startupViewPreferencePromise]);
            await waitForStylesheets();
            document.documentElement?.classList?.remove('app-starting');
            if (isAndroidHost()) {
                if (this.audioManager.snapshot?.playback?.queueLength) {
                    const player = await this.uiManager.createAudioPlayer([], false);
                    player.ui.createPlayerUI();
                }
                const { reportAndroidPlaybackRestore } = await import('./android/playback-queue.js');
                void reportAndroidPlaybackRestore(this.uiManager, this.audioManager.bridge).catch(error =>
                    console.warn('Could not report Android playback session restore:', error));
            }
            if (isAndroidHost() || isIOSHost()) {
                const { installAndroidSharedFiles } = await import('./android/shared-files.js');
                installAndroidSharedFiles(this.uiManager);
            }
            this.initialized = true;
            window.electronAPI?.signalReadyForPresentation?.();
        }

        if (window.pendingMusicFiles?.some(isArchivePlaybackInput)) await this.processCommandLineArguments();

        if (!isAndroidHost()) {
            void this.uiManager.restorePlaybackSession().catch(error =>
                console.warn('Could not restore playback session:', error));
        }

        // Chromium needs the native window to be presented before Browser capture
        // can receive its first video frame. The audio graph and power controller
        // are ready now; awaiting capture before presentation would deadlock startup.
        if (this.browserStartupRequested) await this.uiManager.showBrowserView();

        await window.webUpdateManager?.onApplicationReady?.();

        // Device permission prompts and bulk storage migration start after presentation.
        this.scheduleDeferredStartupTasks();
        const featureContext=takeFeatureRequest();
        if (featureContext) {
            const path=featureContext.page==='measurement'?'features/measurement/measurement.html':'features/room-tuning/room-tuning.html';
            await this.openFeaturePage(path,{featureContext});
        }
        else await this.maybeStartOnboardingTour();
    }

    async hasSavedPipelineState() {
        try {
            if (window.electronIntegration?.isElectronEnvironment?.() || window.electronIntegration?.isElectron) {
                const appPath = await window.electronAPI.getPath('settings');
                const filePath = await window.electronAPI.joinPaths(appPath, 'pipeline-state.json');
                return await window.electronAPI.fileExists(filePath);
            }
            return getSettingsStorage().getItem('effetune_pipeline_state') !== null;
        } catch (error) {
            console.warn('Could not check saved pipeline state for the onboarding tour:', error);
            return true;
        }
    }

    async maybeStartOnboardingTour() {
        await this.uiManager.localizationReady;
        if (!shouldAutoStart({
            config: this.startupConfig || window.appConfig || {},
            startupSearch: captureInitialStartupSearch(window),
            bodyClasses: Array.from(document.body.classList),
            miniPlayerTargetMode: this.uiManager.miniPlayerTargetMode,
            hasSavedPipelineState: this.hadSavedPipelineState,
            initialized: this.initialized
        })) return false;
        return this.uiManager.startOnboardingTour();
    }

    scheduleDeferredStartupTasks() {
        const run = () => this.runDeferredStartupTasks();
        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(run, { timeout: 5000 });
        } else {
            setTimeout(run, 1000);
        }
    }

    runDeferredStartupTasks() {
        // MIDI access can raise a system permission prompt or stall on a misbehaving
        // driver, so it is requested after startup instead of during it.
        const midiMappings = (this.startupConfig || window.appConfig)?.midiController?.mappings;
        if (Array.isArray(midiMappings) && midiMappings.length > 0) {
            this.ensureMidiControllerManager().catch(error => {
                console.warn('MIDI controller startup failed:', error);
            });
        }
        const midiPreference = name => window.audioPreferences?.[name] ||
            window.electronIntegration?.audioPreferences?.[name] || '';
        const midiInputKey = midiPreference('midiInputDeviceKey');
        if (midiInputKey) {
            this.applyMidiInputPreference(midiInputKey).catch(error => {
                console.warn('MIDI input startup failed:', error);
            });
        }
        const midiOutputKey = midiPreference('midiOutputDeviceKey');
        const applyMidiOutput = key => key ? this.applyMidiOutputPreference(key) : undefined;
        const midiOutput = isAndroidHost()
            ? this.audioManager.bridge.request('midi.list').then(result => applyMidiOutput(result.selectedOutputKey))
            : applyMidiOutput(midiOutputKey);
        midiOutput?.catch(error => {
            console.warn('MIDI output startup failed:', error);
        });

        // Copy a legacy browser-storage IR library into application data in the
        // background so the first IR Reverb use does not have to wait for it.
        if (window.electronAPI?.irLibraryV1) {
            import('./ir-library/ir-library-factory.js')
                .then(({ ensureElectronIrLibraryMigration }) => ensureElectronIrLibraryMigration({
                    onDiagnostic: error => console.warn('IR library migration diagnostic:', error)
                }))
                .then(result => {
                    if (result?.status === 'migrated') {
                        console.info(`IR library: moved ${result.migratedCount} item(s) to application data.`);
                    }
                })
                .catch(error => {
                    console.warn('IR library migration failed:', error);
                });
        }
    }

    async ensureMidiControllerManager() {
        if (this.midiControllerManager) return this.midiControllerManager;
        if (!this.midiControllerManagerPromise) {
            const pending = import('./midi/midi-controller-manager.js')
                .then(async ({ MidiControllerManager }) => {
                    const manager = new MidiControllerManager();
                    await manager.initialize(this.startupConfig || window.appConfig);
                    this.midiControllerManager = manager;
                    window.midiControllerManager = manager;
                    return manager;
                });
            const retryable = pending.catch(error => {
                if (this.midiControllerManagerPromise === retryable) {
                    this.midiControllerManagerPromise = null;
                }
                throw error;
            });
            this.midiControllerManagerPromise = retryable;
        }
        return this.midiControllerManagerPromise;
    }

    async applyMidiInputPreference(key) {
        if (!key && !this.midiLiveInputPromise) return;
        if (!this.midiLiveInputPromise) {
            this.midiLiveInputPromise = Promise.all([
                this.ensureMidiControllerManager(), import('./midi/live-input.js')
            ]).then(([manager, { MidiLiveInput }]) => {
                this.midiLiveInput = new MidiLiveInput({ manager, audioManager: this.audioManager });
                return this.midiLiveInput;
            }).catch(error => {
                this.midiLiveInputPromise = null;
                throw error;
            });
        }
        const input = await this.midiLiveInputPromise;
        await input.select(key);
    }

    async applyMidiOutputPreference(key) {
        if (!key && !this.midiControllerManager && !this.midiControllerManagerPromise) return;
        const manager = await this.ensureMidiControllerManager();
        await manager.setOutputDevice(key);
    }

    /**
     * Initialize AudioWorklet only (without pipeline)
     * @returns {Promise<boolean>} Whether the playback runtime is ready
     */
    async initializeAudioWorklet() {
        // Skip if force skip flag is set
        if (window.__FORCE_SKIP_PIPELINE_STATE_LOAD === true) {
            return false;
        }
        
        // Initialize AudioWorklet only (no pipeline building)
        const workletResult = await this.audioManager.initializeAudioWorklet();
        
        // Check for errors
        if (workletResult && typeof workletResult === 'string' && workletResult.startsWith('Audio Error:')) {
            this.hasAudioError = true;
            console.warn('AudioWorklet initialization error:', workletResult);
            return false;
        }
        return true;
    }

    async restoreDoubleBlindTestFromUrl() {
        // If the page was opened from a Double Blind Test share URL, restore both
        // pipelines and enter the blind test mode automatically (web version).
        try {
            const dbtParam = new URLSearchParams(window.location.search).get('dbt');
            if (dbtParam && this.uiManager && this.uiManager.getDoubleBlindTest) {
                const doubleBlindTest = await this.uiManager.getDoubleBlindTest();
                await doubleBlindTest.restoreFromShare(dbtParam);
            }
        } catch (error) {
            console.warn('Failed to restore Double Blind Test from URL:', error);
        }
    }

    setStartupWarning(message) {
        this.startupWarningMessage = message;
        this.uiManager?.setError?.(message, false);
    }

    hasExplicitStartupViewRequest() {
        return hasExplicitStartupViewRequest(window);
    }

    applyStartupViewPreference() {
        this.startupViewPreferencePromise ??= this.openConfiguredStartupView();
        return this.startupViewPreferencePromise;
    }

    async openConfiguredStartupView() {
        const returnTab=featureReturnTab();
        saveFeatureReturnTab(null);
        saveFeatureContext(null);
        if (returnTab && this.uiManager.layoutMode?.isMobile) return;
        const startupParams = new URLSearchParams(captureInitialStartupSearch(window));
        // Reload restores pipeline data without requesting the effect view; feature returns request it.
        if (this.restoringTransientPipeline &&
            startupParams.get(TRANSIENT_PIPELINE_RESTORE_PARAM) !== RELOAD_PIPELINE_RESTORE_VALUE) {
            return;
        }

        // Match the has('v') startup-view check; an empty value reaches the invalid-link notice.
        if (startupParams.has('v')) {
            try { await this.uiManager?.openSharedVisualizer?.(startupParams.get('v')); }
            catch (error) { console.error('Error opening shared Visualizer layout:', error); }
            return;
        }

        let startupConfig = this.startupConfig || getCachedStartupConfig(window) || {};
        if (!startupConfig.startupView) {
            try {
                startupConfig = await this.loadStartupConfig() || {};
                this.startupConfig = startupConfig;
            } catch (error) {
                console.error('Error loading config for startup view:', error);
                return;
            }
        }

        if (startupConfig.startupView === 'browser' && getBrowserAPI() && !hasExplicitStartupViewRequest(window)) {
            this.browserStartupRequested = true;
            applyInitialStartupViewClass(startupConfig, window);
            return;
        }
        if (startupConfig.startupView === 'visualizer' && !hasExplicitStartupViewRequest(window)) {
            try {
                if (await this.uiManager?.showVisualizerView?.() && startupConfig.visualizerStartupExpanded === true) {
                    this.uiManager.visualizerView.setExpanded(true);
                }
            }
            catch (error) { console.error('Error opening Visualizer startup view:', error); }
            return;
        }
        if (!shouldUseLibraryStartupView(startupConfig, window)) {
            return;
        }

        try {
            const initialView = normalizeMusicLibraryStartupView(startupConfig.libraryStartupView);
            this.uiManager?.deferLibraryStartupView?.(initialView);
            applyInitialStartupViewClass(startupConfig, window);
            await this.uiManager?.showLibraryView?.({
                focusSearch: false,
                initialView
            });
        } catch (error) {
            console.error('Error opening startup view:', error);
        }
    }

    /**
     * Initialize and build pipeline as a single operation
     * This ensures plugins are created with AudioWorklet already initialized
     * @returns {Promise<boolean>} Whether the initial audio graph was built successfully
     */
    async initializeAndBuildPipeline() {
        const hydrated = await this.audioManager.hydratePipeline?.(this.pluginManager);
        const restoreTransientPipeline = consumeTransientPipelineRestoreRequest();
        this.restoringTransientPipeline = restoreTransientPipeline;
        const isElectron = window.electronIntegration && window.electronIntegration.isElectron;
        const transientPipelineState = restoreTransientPipeline && !isElectron
            ? takeTransientPipelineState(!hydrated)
            : null;
        if (hydrated) {
            this.uiManager.updatePipelineUI(true);
            this.uiManager.updateURL();
            this.uiManager.updatePipelineToggleButton();
            return true;
        }
        
        // Try to load pipeline state from file if in Electron environment and no preset file was specified via command line
        // Check for the force skip flag first
        if (window.__FORCE_SKIP_PIPELINE_STATE_LOAD === true && !restoreTransientPipeline) {
            // Clear the flag after using it
            window.__FORCE_SKIP_PIPELINE_STATE_LOAD = false;
            return false;
        }
        
        // Check if a command line preset file was specified
        // This is the proper time to load the preset file - after AudioWorklet is initialized
        // We only load the preset file here, not in the event handler, to ensure it's loaded at the right time
        // First check the pendingPresetFilePath (set by onOpenPresetFile event)
        let commandLinePresetFile = window.pendingPresetFilePath || null;
        
        // If not found, try to get it directly from the API
        if (!commandLinePresetFile && window.electronAPI && window.electronAPI.getCommandLinePresetFile) {
            try {
                commandLinePresetFile = await window.electronAPI.getCommandLinePresetFile();
            } catch (error) {
                console.error('Error getting command line preset file:', error);
            }
        }
        
        // If a command line preset file was specified, load it instead of the previous state
        if (commandLinePresetFile) {
            this._handledCommandLinePresetAtStartup = true;
            
            // Set pipeline state flags to false to prevent loading previous state
            window.pipelineStateLoaded = false;
            if (typeof window.ORIGINAL_PIPELINE_STATE_LOADED !== 'undefined') {
                window.ORIGINAL_PIPELINE_STATE_LOADED = false;
            }
            window.__FORCE_SKIP_PIPELINE_STATE_LOAD = true;
            
            // Check if there's an audio player active
            const hasAudioPlayer = this.uiManager && this.uiManager.audioPlayer;
            
            if (window.electronIntegration) {
                try {
                    // Read the preset file directly
                    const readResult = await window.electronAPI.readFile(commandLinePresetFile);
                    
                    if (!readResult.success) {
                        throw new Error(readResult.error);
                    }
                    
                    // Parse the file content
                    let fileData;
                    try {
                        fileData = JSON.parse(readResult.content);
                    } catch (parseError) {
                        console.error('Failed to parse preset file JSON:', parseError);
                        throw new Error('Invalid preset file format');
                    }
                    
                    // Process the preset data
                    const path = window.require ? window.require('path') : { basename: (p, ext) => p.split('/').pop().replace(ext, '') };
                    const fileName = path.basename(commandLinePresetFile, '.effetune_preset');
                    
                    // Create preset data object
                    let presetData;
                    if (Array.isArray(fileData)) {
                        presetData = {
                            name: fileName,
                            timestamp: Date.now(),
                            pipeline: fileData
                        };
                    } else if (fileData.pipeline) {
                        presetData = fileData;
                        presetData.timestamp = Date.now();
                        presetData.name = fileName;
                    } else {
                        throw new Error('Unknown preset format');
                    }
                    
                    // Load the preset directly into UI
                    this.uiManager.loadPreset(presetData);
                    
                    // Rebuild the pipeline to ensure audio processing works correctly
                    
                    // Force disconnect all existing connections first
                    if (this.audioManager.workletNode) {
                        try {
                            this.audioManager.workletNode.disconnect();
                        } catch (e) {
                            // Ignore errors if already disconnected
                        }
                    }
                    
                    // Rebuild pipeline with force flag to ensure complete rebuild
                    const rebuildResult = await this.audioManager.rebuildPipeline(true);
                    
                    // If there was an audio player, make sure it's properly connected to the new pipeline
                    if (hasAudioPlayer && this.uiManager.audioPlayer) {
                        // Force reconnection of the audio player to the new pipeline
                        if (this.uiManager.audioPlayer.contextManager) {
                            try {
                                this.uiManager.audioPlayer.contextManager.connectToAudioContext();
                            } catch (reconnectError) {
                                console.error('Error reconnecting audio player:', reconnectError);
                            }
                        }
                    }
                    
                    // Clear the pending preset file path
                    window.pendingPresetFilePath = null;
                    
                    return isSuccessfulAudioGraphBuild(rebuildResult);
                } catch (error) {
                    console.error('Error loading preset file:', error);
                }
            }
        }
        
        let startupConfig = this.startupConfig || getCachedStartupConfig(window) || {};
        let webUrlState = null;
        if (!isElectron) {
            webUrlState = this.uiManager.parsePipelineState(getPipelineUrlSession(window).initial);
        }

        // Check config settings for startup preset.
        if (window.electronIntegration) {
            try {
                if (!this.startupConfig) {
                    startupConfig = await this.loadStartupConfig() || {};
                    this.startupConfig = startupConfig;
                }

                if (!restoreTransientPipeline &&
                    !isElectron &&
                    !webUrlState &&
                    startupConfig.pipelineStartup === 'preset' &&
                    startupConfig.startupPreset) {
                    rememberDiagnosticNames('preset', [startupConfig.startupPreset]);
                    const presetManager = this.uiManager.pipelineManager.presetManager;
                    const presets = await presetManager.getPresets();

                    if (presets[startupConfig.startupPreset]) {
                        try {
                            await presetManager.loadPreset(startupConfig.startupPreset);

                            if (this.audioManager.workletNode) {
                                try {
                                    this.audioManager.workletNode.disconnect();
                                } catch (e) {
                                    // Ignore errors if already disconnected
                                }
                            }

                            const rebuildResult = await this.audioManager.rebuildPipeline(true);
                            await this.restoreDoubleBlindTestFromUrl();
                            return isSuccessfulAudioGraphBuild(rebuildResult);
                        } catch (error) {
                            console.error('Error loading startup preset:', error);
                            this.setStartupWarning(`Failed to load startup preset '${startupConfig.startupPreset}'.`);
                        }
                    } else {
                        const message = `Startup preset '${startupConfig.startupPreset}' not found`;
                        console.warn(message);
                        this.setStartupWarning(message);
                    }
                }
                
                // If Electron config specifies a preset for startup, load it instead of previous state.
                if (!restoreTransientPipeline &&
                    isElectron &&
                    startupConfig.pipelineStartup === 'preset' &&
                    startupConfig.startupPreset) {
                    rememberDiagnosticNames('preset', [startupConfig.startupPreset]);
                    const presetManager = this.uiManager.pipelineManager.presetManager;
                    const presets = await presetManager.getPresets();
                    
                    if (presets[startupConfig.startupPreset]) {
                        try {
                            // Set flags to prevent loading previous state
                            window.pipelineStateLoaded = false;
                            if (typeof window.ORIGINAL_PIPELINE_STATE_LOADED !== 'undefined') {
                                window.ORIGINAL_PIPELINE_STATE_LOADED = false;
                            }
                            window.__FORCE_SKIP_PIPELINE_STATE_LOAD = true;
                            
                            // Load the specified preset
                            await presetManager.loadPreset(startupConfig.startupPreset);
                            
                            // Force disconnect all existing connections first
                            if (this.audioManager.workletNode) {
                                try {
                                    this.audioManager.workletNode.disconnect();
                                } catch (e) {
                                    // Ignore errors if already disconnected
                                }
                            }
                            
                            // Rebuild pipeline with force flag to ensure complete rebuild
                            const rebuildResult = await this.audioManager.rebuildPipeline(true);
                            
                            return isSuccessfulAudioGraphBuild(rebuildResult);
                        } catch (error) {
                            console.error('Error loading startup preset:', error);
                        }
                    } else {
                        console.warn(`Startup preset '${startupConfig.startupPreset}' not found`);
                    }
                }
                
                // If config specifies default settings, skip loading previous state
                if (!restoreTransientPipeline && isElectron && startupConfig.pipelineStartup === 'default') {
                    window.pipelineStateLoaded = false;
                    if (typeof window.ORIGINAL_PIPELINE_STATE_LOADED !== 'undefined') {
                        window.ORIGINAL_PIPELINE_STATE_LOADED = false;
                    }
                    window.__FORCE_SKIP_PIPELINE_STATE_LOAD = true;
                }
            } catch (error) {
                console.error('Error loading config for startup preset:', error);
            }
        }
        
        // Load pipeline state
        let savedState = transientPipelineState;
        const plugins = [];
        let restoredPipelineB = null;
        let restoredCurrentPipeline = 'A';
        let restoredDualPipeline = false;
        
        // Use the ORIGINAL_PIPELINE_STATE_LOADED value if available, as it can't be changed
        const shouldLoadPipeline = window.ORIGINAL_PIPELINE_STATE_LOADED !== undefined
            ? window.ORIGINAL_PIPELINE_STATE_LOADED === true
            : window.pipelineStateLoaded === true;
            
        if (isElectron && (shouldLoadPipeline || restoreTransientPipeline)) {
            try {
                savedState = await this.loadPipelineState(restoreTransientPipeline);
            } catch (error) {
                // Error loading pipeline state, will use default
                console.error('Error loading pipeline state:', error);
            }
        }
        
        // If no saved state from file, try URL state (for web version)
        if (!savedState) {
            savedState = isElectron ? this.uiManager.parsePipelineState() : webUrlState;
        }

        if (!savedState &&
            !isElectron &&
            (restoreTransientPipeline ||
                !startupConfig.pipelineStartup ||
                startupConfig.pipelineStartup === 'last')) {
            savedState = this.uiManager.loadPipelineStateFromLocalStorage?.() || null;
        }
        
        // Handle dual pipeline format
        if (savedState && savedState.pipelineA && savedState.pipelineB !== undefined) {
            // Load pipeline A
            const pluginsA = savedState.pipelineA.flatMap(pluginState => {
                try {
                    const plugin = this.pluginManager.createPlugin(pluginState.name);
                    
                    // Create a state object in the format expected by applySerializedState
                    const state = {
                        nm: pluginState.name,
                        en: pluginState.enabled,
                        ...(pluginState.inputBus !== undefined && { ib: pluginState.inputBus }),
                        ...(pluginState.outputBus !== undefined && { ob: pluginState.outputBus }),
                        ...(pluginState.channel !== undefined && { ch: pluginState.channel }),
                        ...pluginState.parameters
                    };
                    
                    // Apply serialized state
                    applySerializedState(plugin, state);
                    plugin.updateParameters();
                    this.uiManager.expandedPlugins.add(plugin);
                    return plugin;
                } catch (error) {
                    console.warn(`Failed to create plugin '${pluginState.name}': ${error.message}`);
                    return []; // Return empty array for flatMap to filter out this plugin
                }
            });
            
            // Load pipeline B if it exists
            let pluginsB = null;
            if (savedState.pipelineB) {
                pluginsB = savedState.pipelineB.flatMap(pluginState => {
                    try {
                        const plugin = this.pluginManager.createPlugin(pluginState.name);
                        
                        // Create a state object in the format expected by applySerializedState
                        const state = {
                            nm: pluginState.name,
                            en: pluginState.enabled,
                            ...(pluginState.inputBus !== undefined && { ib: pluginState.inputBus }),
                            ...(pluginState.outputBus !== undefined && { ob: pluginState.outputBus }),
                            ...(pluginState.channel !== undefined && { ch: pluginState.channel }),
                            ...pluginState.parameters
                        };
                        
                        // Apply serialized state
                        applySerializedState(plugin, state);
                        plugin.updateParameters();
                        return plugin;
                    } catch (error) {
                        console.warn(`Failed to create plugin '${pluginState.name}': ${error.message}`);
                        return []; // Return empty array for flatMap to filter out this plugin
                    }
                });
            }
            
            restoredDualPipeline = true;
            restoredPipelineB = pluginsB;
            restoredCurrentPipeline = savedState.currentPipeline === 'B' ? 'B' : 'A';
            plugins.push(...pluginsA); // Use pipeline A for current pipeline
            
        } else if (savedState && Array.isArray(savedState) && savedState.length > 0) {
            // Handle old single pipeline format (backward compatibility)
            plugins.push(...savedState.flatMap(pluginState => {
                try {
                    const plugin = this.pluginManager.createPlugin(pluginState.name);
                    
                    // Create a state object in the format expected by applySerializedState
                    const state = {
                        nm: pluginState.name,
                        en: pluginState.enabled,
                        ...(pluginState.inputBus !== undefined && { ib: pluginState.inputBus }),
                        ...(pluginState.outputBus !== undefined && { ob: pluginState.outputBus }),
                        ...(pluginState.channel !== undefined && { ch: pluginState.channel }),
                        ...pluginState.parameters
                    };
                    
                    // Apply serialized state
                    applySerializedState(plugin, state);
                    plugin.updateParameters();
                    this.uiManager.expandedPlugins.add(plugin);
                    return plugin;
                } catch (error) {
                    console.warn(`Failed to create plugin '${pluginState.name}': ${error.message}`);
                    return []; // Return empty array for flatMap to filter out this plugin
                }
            }));
        } else {
            // Initialize default plugins
            const defaultPlugins = [
                { name: 'Volume', config: { volume: -6 } },
                { name: 'Level Meter' }
            ];
            
            plugins.push(...defaultPlugins.flatMap(config => {
                try {
                    const plugin = this.pluginManager.createPlugin(config.name);
                    if (config.config?.volume !== undefined) {
                        plugin.setVl(config.config.volume);
                    }
                    this.uiManager.expandedPlugins.add(plugin);
                    return plugin;
                } catch (error) {
                    console.warn(`Failed to create default plugin '${config.name}': ${error.message}`);
                    return []; // Return empty array for flatMap to filter out this plugin
                }
            }));
        }
        
        // Set the pipeline in audioManager
        this.audioManager.pipelineA = plugins;
        if (restoredDualPipeline) {
            this.audioManager.pipelineB = restoredPipelineB;
            this.audioManager.setCurrentPipeline(restoredCurrentPipeline);
        } else {
            this.audioManager.setCurrentPipeline('A');
        }
        
        // Update UI
        this.uiManager.updatePipelineUI(true);
        this.uiManager.updateURL();
        this.uiManager.updatePipelineToggleButton();
        
        // Important: Build the audio pipeline immediately after creating plugins
        // This ensures audio processing is connected properly
        let rebuildResult;
        try {
            // Force disconnect all existing connections first
            if (this.audioManager.workletNode) {
                try {
                    this.audioManager.workletNode.disconnect();
                } catch (e) {
                    // Ignore errors if already disconnected
                    console.log('Worklet node was already disconnected');
                }
            }
            
            // Rebuild pipeline to ensure audio processing is connected
            rebuildResult = await this.audioManager.rebuildPipeline(true);
            
        } catch (error) {
            console.error('Error building audio pipeline:', error);
            // Try one more time after a short delay
            await new Promise(resolve => setTimeout(resolve, 100));
            rebuildResult = await this.audioManager.rebuildPipeline(true);
            console.log('Audio pipeline rebuilt after error');
        }

        await this.restoreDoubleBlindTestFromUrl();

        if (window.pendingPresetName && window.pipelineManager && window.pipelineManager.presetManager) {
            await window.pipelineManager.presetManager.loadPreset(window.pendingPresetName);
            window.pendingPresetName = null;
        }

        // Load pending tray preset if available
        if (window.pendingTrayPresetName && window.pipelineManager && window.pipelineManager.presetManager) {
            await window.pipelineManager.presetManager.loadPreset(window.pendingTrayPresetName);
            window.pendingTrayPresetName = null;
        }
        return isSuccessfulAudioGraphBuild(rebuildResult);
    }

    /**
     * Set up event listeners
     */
    setupEventListeners() {
        // Add F1 key event listener for help documentation
        document.addEventListener('keydown', (event) => {
            if (event.key === 'F1') {
                event.preventDefault(); // Prevent default browser behavior
                const whatsThisLink = document.querySelector('.whats-this');
                if (whatsThisLink) {
                    whatsThisLink.click();
                }
            }
        });

        // Listen for update notifications from Electron
        if (window.electronAPI) {
            window.electronAPI.onIPC('update-available', async (updateInfo) => {
                try {
                    await this.showUpdateNotification(updateInfo);
                } catch (error) {
                    console.error('Failed to show update notification:', error);
                }
            });
        }

        const powerController = this.audioManager.powerPolicyController;
        const reportSystemResumeFailure = error => {
            console.warn('Audio recovery after system resume failed:', error);
            this.uiManager.setError('error.audioResetFailed', true);
        };
        const resumeAudioFromInteraction = (trigger, allowWhileHidden = false) => {
            if (document.hidden && !allowWhileHidden) return;
            if (powerController?.enabled) {
                try {
                    Promise.resolve(
                        powerController.requestResumeFromUserInteraction?.(trigger)
                    ).catch(error => {
                        if (this.audioManager.needsSystemResumeRecovery) {
                            reportSystemResumeFailure(error);
                            return;
                        }
                        console.warn('Audio processing resume after user interaction failed:', error);
                    });
                } catch (error) {
                    console.warn('Audio processing resume after user interaction failed:', error);
                }
                return;
            }
            const manager = this.audioManager.contextManager;
            const before = manager?.audioContext?.state;
            const fields = before && before !== 'running' ? { trigger, resumeKind: 'unexpected-recovery', reason: 'policyDisabled', startedAtEpochMs: Date.now(),
                contextState: before, effectiveState: powerController?.effectiveState,
                inputState: this.audioManager.ioManager?.inputResourceState } : null;
            Promise.resolve(manager?.resumeAudioContext?.()).then(() => {
                if (fields) recordDiagnosticEvent('resume', { ...fields, result: manager.audioContext?.state });
            }).catch(error => {
                if (fields) recordDiagnosticEvent('resume', { ...fields, result: 'error', errorName: error?.name });
                if (this.audioManager.needsSystemResumeRecovery) {
                    reportSystemResumeFailure(error);
                    return;
                }
                console.warn('AudioContext resume after user interaction failed:', error);
            });
        };
        // Page-lifecycle events are registered on their specified targets in
        // capture phase because freeze/resume do not reliably bubble.
        const handleDocumentLifecycle = (event, eventType = event?.type) => {
            if (eventType === 'visibilitychange') recordDiagnosticEvent('visibility', { hidden: document.hidden });
            if (eventType === 'visibilitychange' && document.hidden) {
                this.uiManager.flushPipelineStateToLocalStorage?.();
            }
            if (powerController?.enabled) {
                powerController.handlePageLifecycleEvent?.(eventType, {
                    hidden: document.hidden,
                    visibilityState: document.visibilityState
                });
            }
            if (!document.hidden &&
                (eventType === 'visibilitychange' || eventType === 'resume')) {
                resumeAudioFromInteraction(eventType === 'visibilitychange' ? 'visible' : 'resume');
            }
        };
        if (isIOSHost()) {
            listenForIOSAudioInterruptions(getIOSBridge(),
                () => this.uiManager.audioPlayer?.stateManager?.getStateSnapshot?.(),
                () => document.hidden, background => resumeAudioFromInteraction('systemResume', background));
        }
        document.addEventListener(
            'visibilitychange',
            event => handleDocumentLifecycle(event, 'visibilitychange'),
            true
        );
        document.addEventListener('freeze', event => handleDocumentLifecycle(event, 'freeze'), true);
        document.addEventListener('resume', event => handleDocumentLifecycle(event, 'resume'), true);

        const handleWindowLifecycle = (event, eventType = event?.type) => {
            if (eventType === 'pageshow' && event.persisted) {
                saveFeatureReturnTab(null);
                saveFeatureContext(null);
                takeFeatureRequest();
                if (consumeTransientPipelineRestoreRequest()) takeTransientPipelineState(false);
            }
            if (eventType === 'pagehide') {
                this.uiManager.flushPipelineStateToLocalStorage?.();
            }
            powerController?.handlePageLifecycleEvent?.(eventType, {
                persisted: event.persisted === true,
                hidden: document.hidden
            });
            if (eventType === 'pageshow' && !document.hidden) {
                resumeAudioFromInteraction('pageshow');
            }
        };
        window.addEventListener?.(
            'pageshow',
            event => handleWindowLifecycle(event, 'pageshow'),
            true
        );
        window.addEventListener?.(
            'pagehide',
            event => handleWindowLifecycle(event, 'pagehide'),
            true
        );
        powerController?.handlePageLifecycleEvent?.('startup', {
            hidden: document.hidden,
            visibilityState: document.visibilityState,
            wasDiscarded: document.wasDiscarded === true
        });

        // Start recovery while transient user activation is still available.
        // The controller returns immediately when the required resources are active.
        // Touch and pen acquire activation on release, unlike mouse pointerdown.
        document.addEventListener('pointerdown', event => {
            if (event.pointerType === 'mouse') resumeAudioFromInteraction('pointer');
        }, { passive: true });
        if (typeof window.PointerEvent === 'function') {
            document.addEventListener('pointerup', event => {
                if (event.pointerType !== 'mouse') resumeAudioFromInteraction('pointer');
            }, { passive: true });
        } else {
            document.addEventListener('touchend', () => resumeAudioFromInteraction('pointer'), { passive: true });
        }
        document.addEventListener('keydown', () => resumeAudioFromInteraction('key'));
        let focused = document.hasFocus?.();
        const observeFocus = () => {
            const next = document.hasFocus?.();
            if (next !== focused) recordDiagnosticEvent('focus', { focused: next });
            focused = next;
        };
        window.addEventListener?.('blur', observeFocus, true);
        window.addEventListener?.('focus', () => { observeFocus(); resumeAudioFromInteraction('focus'); }, true);

        window.electronAPI?.onSystemResume?.(() => {
            const startedAtEpochMs = Date.now();
            this.audioManager.handleSystemResume().then(error => {
                recordDiagnosticEvent('resume', { trigger: 'systemResume', startedAtEpochMs, result: !error });
                if (error) reportSystemResumeFailure(error);
            }).catch(error => {
                recordDiagnosticEvent('resume', { trigger: 'systemResume', startedAtEpochMs, result: 'error', errorName: error?.name });
                reportSystemResumeFailure(error);
            });
        });

        // Handle audio device changes (e.g., USB device reconnected)
        if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
            navigator.mediaDevices.addEventListener('devicechange', () => {
                const devices = navigator.mediaDevices;
                if (devices.enumerateDevices) {
                    void devices.enumerateDevices().then(list => {
                        const inputs = list.filter(device => device.kind === 'audioinput').length;
                        const outputs = list.filter(device => device.kind === 'audiooutput').length;
                        recordDiagnosticEvent('deviceChange', { inputs, outputs });
                    }).catch(() => recordDiagnosticEvent('deviceChange', {}));
                } else recordDiagnosticEvent('deviceChange', {});
                this.handleOutputDeviceChange();
            });
        }
    }

    /**
     * Show update notification
     */
    async showUpdateNotification(updateInfo) {
        const whatsThisLink = document.querySelector('.whats-this');
        
        if (whatsThisLink) {
            // Check if update notification already exists
            const existingNotification = document.querySelector('.update-notification');
            if (existingNotification) {
                return; // Already showing update notification
            }
            
            const { createUpdateNotification } = await import('./update-notification.js');
            const updateElement = createUpdateNotification(updateInfo, {
                documentRef: document,
                windowRef: window
            });
            
            // Insert after the whats-this link
            whatsThisLink.parentNode.insertBefore(updateElement, whatsThisLink.nextSibling);
        }
    }

    /**
     * Handle and display any errors
     */
    handleErrors() {
        if (this.audioManager.outputErrorKey) {
            this.uiManager.setError(this.audioManager.outputErrorKey,true);
            return;
        }
        // Check sample rate after initialization
        if (this.audioManager.audioContext && this.audioManager.audioContext.sampleRate < 88200) {
            this.uiManager.setError('error.lowSampleRate', true, { sampleRate: this.audioManager.audioContext.sampleRate });
        }

        // Clear any existing error messages
        this.uiManager.clearError();

        const inputWarning = this.audioManager.inputWarning ||
            (this.hasAudioError ? 'error.microphoneAccessDenied' : null);
        if (this.startupWarningMessage && !inputWarning) {
            this.uiManager.setError(this.startupWarningMessage, false);
        }

        // Display input warnings without blocking, then auto-clear after 3 s
        // so the warning does not linger indefinitely.
        if (inputWarning) {
            this.uiManager.showTransientMessage(inputWarning, false, {}, 3000);
        }
    }

    /**
     * Handle output device change events.
     * Uses a 3-second disconnect debounce to avoid reacting to brief HDMI state
     * oscillations during re-plug, and a 10-second cooldown (in _doMacosRelaunch)
     * to prevent repeated reconnect resets from the same reconnect event.
     */
    async handleOutputDeviceChange() {
        if (!window.electronIntegration ||
            !window.electronIntegration.isElectronEnvironment ||
            !window.electronIntegration.isElectronEnvironment()) {
            return;
        }

        // A change arriving mid-run is coalesced into one more pass so the
        // last devicechange is always evaluated after the run in progress.
        if (this._deviceChangeInProgress) {
            this._deviceChangePending = true;
            return;
        }
        this._deviceChangeInProgress = true;
        try {
            do {
                this._deviceChangePending = false;
                await this._handleOutputDeviceChangeImpl();
            } while (this._deviceChangePending);
        } finally {
            this._deviceChangeInProgress = false;
        }
    }

    async _handleOutputDeviceChangeImpl() {
        if (!(this.audioManager instanceof NativeAudioManager)) await this._reconcileOutputDevice();
        // A moved Windows default output changes what System Audio captures
        // and mutes; the controller swaps the capture only when it is selected.
        await this.audioManager?.powerPolicyController?.handleSystemAudioOutputChange?.();
    }

    async _reconcileOutputDevice() {
        let prefs;
        try {
            prefs = await window.electronIntegration.loadAudioPreferences();
        } catch (err) {
            console.warn('[_handleOutputDeviceChangeImpl] Failed to load audio preferences:', err);
            return;
        }
        if (!prefs || !prefs.outputDeviceId) return;
        // The saved device belongs to a native driver this renderer is about to reload into.
        if ((prefs.audioDriver ?? 'standard') !== 'standard') return;

        let devices;
        try {
            devices = await navigator.mediaDevices.enumerateDevices();
        } catch (err) {
            console.warn('Failed to enumerate devices on devicechange:', err);
            return;
        }

        const foundDevice = findPreferredOutputDevice(devices, prefs);

        const wasAbsent = this._preferredDeviceWasAbsent;
        this._preferredDeviceWasAbsent = !foundDevice;

        const ioMgr = this.audioManager.ioManager;
        const ctx = this.audioManager.contextManager?.audioContext;
        const useCtxSink = ioMgr.audioContextSinkMode && typeof ctx?.setSinkId === 'function';
        const currentSink = useCtxSink
            ? ctx?.sinkId
            : ioMgr.audioElement?.sinkId;
        const activeDeviceId = foundDevice?.deviceId ?? prefs.outputDeviceId;

        if (typeof currentSink === 'undefined') {
            if (foundDevice) await this.audioManager.reset(null);
            return;
        }

        if (!foundDevice) {
            // Device absent.  Don't reset immediately — HDMI often briefly disappears
            // during re-plug (state oscillation).  Debounce 3s and only reset if still absent.
            if (currentSink !== prefs.outputDeviceId) return;

            if (this._disconnectDebounceTimer) clearTimeout(this._disconnectDebounceTimer);
            this._disconnectDebounceTimer = setTimeout(async () => {
                this._disconnectDebounceTimer = null;
                let devices2;
                try { devices2 = await navigator.mediaDevices.enumerateDevices(); } catch (e) { return; }
                const stillAbsent = !findPreferredOutputDevice(devices2, prefs);
                if (!stillAbsent) return;
                // Confirmed long disconnect: reset to fallback.
                // Save pipeline state first so a watchdog-triggered force-relaunch
                // (if reset() somehow hangs despite our timeouts) still preserves
                // the user's plugin configuration.
                this._lastHdmiReconnectResetTime = 0;
                await this._savePipelineStateBeforeRisk();
                try {
                    await this.audioManager.reset(null);
                } catch (err) {
                    console.error('[disconnectDebounce] reset failed:', err);
                }
            }, 3000);
            return;
        }

        // Device is present — cancel any pending disconnect debounce
        if (this._disconnectDebounceTimer) {
            clearTimeout(this._disconnectDebounceTimer);
            this._disconnectDebounceTimer = null;
        }

        // The output poll retries the saved device while playback uses the system default.
        if (useCtxSink && ioMgr.currentOutputDeviceId === 'default' && activeDeviceId !== 'default') return;

        if (wasAbsent || (foundDevice.deviceId !== prefs.outputDeviceId && currentSink !== activeDeviceId)) {
            // The full app-relaunch path is a macOS-specific workaround for
            // CoreAudio HDMI reconnect — Chromium's renderer must be killed
            // before audio can be restored.  On Windows/Linux, sinkId reapply
            // (or a full audio reset) recovers without restarting the process,
            // so do not relaunch there.
            if (window.electronAPI?.platform === 'darwin') {
                await this._doMacosRelaunch();
                return;
            }

            // Non-macOS: sinkId reapply is sufficient on Windows/Linux.
            // Force a reapply even when the cached sinkId still matches, since
            // on those platforms the underlying audio binding can become stale
            // after the device disappeared and reappeared.
            const success = await this.audioManager.ioManager.reapplyOutputDevice(activeDeviceId);
            if (!success) {
                console.warn('[handleOutputDeviceChange] reapplyOutputDevice failed on non-macOS HDMI reconnect, falling back to full reset');
                try {
                    await this.audioManager.reset(null);
                } catch (err) {
                    console.error('[handleOutputDeviceChange] reset(null) after reapply failure threw:', err);
                }
            }
            return;
        }

        if (currentSink !== activeDeviceId) {
            const success = await this.audioManager.ioManager.reapplyOutputDevice(activeDeviceId);
            if (!success) {
                if (window.electronAPI?.platform === 'darwin') {
                    // On macOS, sinkId reapply failure usually means CoreAudio is in a
                    // stuck HDMI state — reset(null) cannot recover and tends to hang.
                    // Defer to the relaunch handler (gated by cooldown + startup grace).
                    console.warn('[handleOutputDeviceChange] reapplyOutputDevice failed on sinkId mismatch, deferring to macOS relaunch');
                    await this._doMacosRelaunch();
                } else {
                    console.warn('[handleOutputDeviceChange] reapplyOutputDevice failed on sinkId mismatch, falling back to full reset');
                    try {
                        await this.audioManager.reset(null);
                    } catch (err) {
                        console.error('[handleOutputDeviceChange] reset(null) after reapply failure threw:', err);
                    }
                }
            }
        }
    }

    /**
     * Save current pipeline state to file (best-effort, non-blocking on failure).
     * Used before risky audio operations so a watchdog-triggered force-relaunch
     * still preserves the user's pipeline configuration.
     */
    async _savePipelineStateBeforeRisk() {
        try {
            const core = window.pipelineManager?.core;
            if (window.electronAPI?.savePipelineStateToFile && core && this.audioManager) {
                await this.refreshPluginHostStateBodies();
                const state = getFullPipelineStateForSave(this.audioManager, window.pipelineManager);
                await window.electronAPI.savePipelineStateToFile(state);
            }
        } catch (err) {
            console.warn('[savePipelineStateBeforeRisk] state save failed (continuing):', err);
        }
    }

    /**
     * macOS-only HDMI reconnect recovery via full app relaunch.
     * Called from both the devicechange handler and the device-poll fallback.
     * Gated by a 10 s cooldown and a 10 s startup grace (≤ 6 relaunches/min
     * worst case) so that an unstable HDMI link around app launch cannot
     * trigger an infinite relaunch loop.
     * No-op outside the gate — caller may safely await without further checks.
     */
    async _doMacosRelaunch() {
        const now = Date.now();
        const elapsed = now - this._lastHdmiReconnectResetTime;
        if (elapsed < 10000) {
            return;
        }

        // Skip auto-relaunch for the first 10 s after app start to prevent
        // infinite relaunch loops when HDMI is unstable around launch.
        // (Was 30 s — shortened because user-driven HDMI tests within the
        // first 30 s of startup were being silently blocked from recovery,
        // and the cooldown alone is sufficient to bound loops at 6/min.)
        const timeSinceStart = Date.now() - this._appStartTime;
        if (timeSinceStart < 10000) {
            return;
        }

        // Arm cooldown only once we've actually committed to relaunching,
        // so the startup-grace early-return does not erroneously block
        // legitimate reconnects within the next 10 seconds.
        this._lastHdmiReconnectResetTime = now;

        // Save pipeline state before relaunch so user's work is preserved.
        // Use pipelineManager.core to produce the serializable form (name/enabled/parameters),
        // not audioManager.getPipelineState() which returns raw plugin instances.
        try {
            const core = window.pipelineManager?.core;
            if (window.electronAPI?.savePipelineStateToFile && core && this.audioManager) {
                await this.refreshPluginHostStateBodies();
                const state = getFullPipelineStateForSave(this.audioManager, window.pipelineManager);
                await window.electronAPI.savePipelineStateToFile(state);
            } else if (!core) {
                console.error('[_doMacosRelaunch] pipelineManager.core unavailable — skipping pipeline save before relaunch');
            }
        } catch (err) {
            console.error('[_doMacosRelaunch] Failed to save pipeline state before relaunch — user work may be lost:', err);
        }

        try {
            if (window.electronAPI?.relaunchApp) {
                await window.electronAPI.relaunchApp();
            } else {
                console.warn('[_doMacosRelaunch] electronAPI.relaunchApp unavailable, falling back to window.location.reload()');
                window.location.reload();
            }
        } catch (err) {
            console.error('[_doMacosRelaunch] relaunchApp failed, falling back to reload:', err);
            window.location.reload();
        }
    }

    /**
     * Process command line arguments after all initialization is complete
     * This method handles both preset files and music files passed via command line
     */
    async processCommandLineArguments() {
        const integration = window.electronIntegration;
        const pending = window.pendingMusicFiles;
        if (!integration?.isElectron || !pending?.length) return;

        const disableInputMixing = () => {
            if (!integration.audioPreferences) return;
            integration.audioPreferences.useInputWithPlayer = false;
            if (this.audioManager) this.audioManager.useInputWithPlayer = false;
        };
        const archiveSelection = pending.some(isArchivePlaybackInput);
        if (!archiveSelection) disableInputMixing();
        if (!this.uiManager) return;

        window.pendingMusicFiles = [];
        const playbackDescriptors = pending.filter(item =>
            item && typeof item === 'object' && typeof item.path === 'string' &&
            Number.isSafeInteger(item.byteLength) && item.byteLength >= 0
        );
        if (!playbackDescriptors.length) {
            console.error('Initial music file admission returned no playable files');
            return;
        }
        try {
            if (archiveSelection) {
                await this.uiManager.createAudioPlayer(playbackDescriptors, false, { beforeLoad: disableInputMixing });
                return;
            }
            await this.uiManager.createAudioPlayer(playbackDescriptors, false);
        } catch (error) {
            console.error('Initial music playback setup diagnostic:', error);
        }
    }
}

/**
 * Display application version from package.json
 */
async function displayAppVersion() {
    try {
        const versionElement = document.getElementById('app-version');
        if (!versionElement) return;
        
        // Get version from Electron if available
        if (window.electronIntegration && window.electronIntegration.isElectron) {
            const version = await window.electronIntegration.getAppVersion();
            if (window.app) window.app.appVersion = version;
            versionElement.textContent = version;
        } else {
            // For web version, fetch package.json from the relative path
            try {
                const response = await fetch('./package.json');
                if (response.ok) {
                    const packageData = await response.json();
                    if (window.app) window.app.appVersion = packageData.version;
                    versionElement.textContent = packageData.version;
                } else {
                    console.error('Failed to fetch package.json:', response.status);
                    versionElement.textContent = '';
                }
            } catch (fetchError) {
                console.error('Error fetching package.json:', fetchError);
                versionElement.textContent = '';
            }
        }
    } catch (error) {
        console.error('Failed to display app version:', error);
        // Don't display version in case of error
        const versionElement = document.getElementById('app-version');
        if (versionElement) {
            versionElement.textContent = '';
        }
    }
    
}

function autoStartApplication({
    windowRef = window,
    AppClass = App,
    firstLaunchPromise = isFirstLaunchPromise,
    startHeartbeat = startRendererWatchdogHeartbeat,
    startApplicationFn = startApplication
} = {}) {
    if (windowRef.__EFFECTUNE_DISABLE_APP_AUTO_START__) {
        return null;
    }

    captureInitialStartupSearch(windowRef);
    return startApplicationFn({
        AppClass,
        firstLaunchPromise,
        loadInitialConfigFn: async () => {
            const { loadConfig } = await import('./electron/config-store.js');
            const isElectron = windowRef.electronIntegration?.isElectronEnvironment?.() ||
                windowRef.electronIntegration?.isElectron ||
                false;
            const config = await loadConfig(isElectron);
            windowRef.appConfig = config;
            if (windowRef.electronIntegration) {
                windowRef.electronIntegration.config = config;
            }
            applyInitialStartupViewClass(config, windowRef);
            return config;
        },
        startHeartbeat,
        windowRef
    });
}

autoStartApplication();

export {
    App,
    autoStartApplication,
    displayAppVersion,
    getPipelineStateForSave,
    getRefreshedPipelineStateForSave,
    loadPipelineState,
    writePipelineStateToFile
};
