import { beginDiagnosticSelection, diagnosticTrackNames } from './diagnostics/diagnostic-log.js';
import { getSettingsStorage } from './settings-storage.js';
import { readPlaybackSessionMarker, writePlaybackSessionMarker } from './ui/audio-player/playback-session-marker.js';
import { initNetworkOutputPicker } from './electron/networkOutputPicker.js';
import { LIBRARY_STYLESHEET, PIPELINE_ANALYZER_STYLESHEET } from './utils/app-stylesheets.js';
import { getAndroidBridge, isAndroidHost } from './android/bridge.js';
import { shareAndroidContent } from './android/file-downloads.js';
import { isIOSHost } from './ios/bridge.js';
import { isIOSDocumentUri } from './ios/documents.js';
import { getMobileBridge, isMobileHost } from './mobile/host.js';
import { getDsdPlaybackErrorKey } from './ui/audio-player/dsd-source.js';
import { ARCHIVE_EXTENSIONS } from './library/archive/archive-reader.js';
import { SCORE_EXTENSIONS } from './midi/score-file.js';
import { parseCommentedJSON } from './utils/parse-commented-json.js';
import { normalizeThemeId, getThemePreset } from './theme-registry.mjs';
import { PluginListManager } from './ui/plugin-list-manager.js';
import { PipelineManager } from './ui/pipeline-manager.js';
import { hasDoubleBlindTestPipelines } from './ui/double-blind-test/pipeline-availability.js';
import { StateManager } from './ui/state-manager.js';
import {
    TRANSLATED_LANGUAGE_CODES,
    normalizeLanguagePreference,
    resolveLanguagePreference
} from './language-options.js';
import {
    getSerializablePluginStateShort,
    omitStateBody,
    convertPresetToShortFormat
} from './utils/serialization-utils.js';
import {
    encodePipelineStateJson,
    decodePipelineState,
    decodeSharedPipeline,
    createShareUrl,
    getPipelineUrlSession,
    hasMultipleHeadphoneMeasurements,
    placePipelineParam,
    readPipelineParam,
    SHARE_URL_MAX_LENGTH
} from './utils/pipeline-state-codec.js';
import { copyTextToClipboard, readTextFromClipboard } from './utils/clipboard-utils.js';
import { LayoutModeManager } from './ui/layout-mode-manager.js';
import { MobileMenu } from './ui/mobile-menu.js';
import { MobileNav } from './ui/mobile-nav.js';
import { OnboardingTour } from './ui/onboarding-tour.js';
import { MobileNumberKeypad } from './ui/mobile-number-keypad.js';
import { normalizeMusicLibraryStartupView } from './library/constants.js';
import { PowerStateView } from './ui/power-state-view.js';
import { BrowserView } from './browser/browser-view.js';
import { getBrowserAPI } from './browser/platform.js';
import { attachLyricsFiles, attachArtworkFiles, getLyricsFiles, getArtworkFiles } from './ui/audio-player/lyrics-file-links.js';
import { expandArchivePlaybackSelection, isArchivePlaybackInput } from './ui/audio-player/archive-playback-selection.js';
import { installRangePrecisionControl } from './ui/range-precision-controller.js';
import { installRangeFillStyling, updateRangeFill } from './ui/range-fill.js';
import { enableStandardSelects } from './ui/standard-select.js';
import { loadClassicScript, loadStylesheet, waitForStylesheets } from './utils/classic-script-loader.js';
import {
    collectUniquePipelinePlugins,
    formatMissingExternalAssetSummary
} from './ui/pipeline/external-asset-info.js';

function usesIOSFilePicker(windowRef = window) {
    const navigatorRef = windowRef?.navigator || globalThis.navigator;
    const userAgent = String(navigatorRef?.userAgent || '');
    const platform = String(navigatorRef?.platform || '');
    return /iPad|iPhone|iPod/.test(userAgent)
        || (platform === 'MacIntel' && Number(navigatorRef?.maxTouchPoints || 0) > 1);
}

const MESSAGE_DISPLAY_DURATION_MS = 5000;
const ANDROID_NOTIFICATION_TEXT_KEYS = {
    playback: 'ui.android.notification.playback',
    processing: 'ui.android.notification.processing',
    play: 'visualizer.playback.play',
    pause: 'visualizer.playback.pause',
    stop: 'ui.title.stop'
};
const AUDIO_GLITCH_WARNING_DURATION_MS = 10000;
const SLEEP_MODE_LABEL = 'Sleep Mode';
const MINI_PLAYER_ALWAYS_ON_TOP_STORAGE_KEY = 'miniPlayerAlwaysOnTop';
const WEB_MUSIC_FILE_ACCEPT = `audio/*,video/mp4,image/jpeg,image/png,.dsf,.dff,${[...SCORE_EXTENSIONS, ...ARCHIVE_EXTENSIONS].map(ext => `.${ext}`).join(',')},.mp4,.webm,.m4v,.mov,.mkv,.3gp,.cue,.lrc,.wrd,.jpg,.png`;
const WEB_MUSIC_PICKER_TYPES = [{
    accept: {
        'audio/*': ['.dsf', '.dff', '.aac', '.flac', '.m4a', '.mid', '.midi', '.kar', '.mp3', '.mp4', '.ogg', '.opus', '.wav', '.webm'],
        'video/*': ['.3gp', '.m4v', '.mkv', '.mov', '.mp4', '.webm'],
        'application/vnd.recordare.musicxml+xml': ['.musicxml', '.xml'],
        'application/vnd.recordare.musicxml': ['.mxl'],
        'application/zip': ['.zip'],
        'application/x-lzh-compressed': ['.lzh', '.lha'],
        'application/x-tar': ['.tar'],
        'application/gzip': ['.gz', '.tgz'],
        'text/plain': ['.cue', '.lrc', '.wrd'],
        'image/jpeg': ['.jpg', '.jpeg'],
        'image/png': ['.png']
    }
}];
const PIPELINE_ANALYZER_STORAGE_KEY = 'effetune.pipelineAnalyzer.v1';

let audioPlayerClassPromise = null;
let libraryFeatureModulesPromise = null;
let webPlaybackResolversPromise = null;
let pipelineAnalyzerModulesPromise = null;
let doubleBlindTestClassPromise = null;

function loadAudioPlayerClass() {
    if (!audioPlayerClassPromise) {
        audioPlayerClassPromise = (async () => {
            try {
                await loadClassicScript('js/vendor/jsmediatags-3.9.7.min.js', {
                    globalName: 'jsmediatags'
                });
            } catch (error) {
                console.warn('Optional legacy metadata reader was not loaded:', error);
            }
            return (await import('./ui/audio-player.js')).AudioPlayer;
        })().catch(error => {
            audioPlayerClassPromise = null;
            throw error;
        });
    }
    return audioPlayerClassPromise;
}

function loadLibraryFeatureModules() {
    if (!libraryFeatureModulesPromise) {
        loadStylesheet(LIBRARY_STYLESHEET);
        libraryFeatureModulesPromise = Promise.all([
            import('./library/library-manager-v2.js'),
            import('./ui/library/library-view.js'),
            import('./ui/audio-player/catalog-playback-bridge.js'),
            waitForStylesheets()
        ]).then(([managerModule, viewModule, bridgeModule]) => ({
            LibraryManager: managerModule.LibraryManagerV2,
            LibraryView: viewModule.LibraryView,
            CatalogPlaybackBridge: bridgeModule.CatalogPlaybackBridge
        })).catch(error => {
            libraryFeatureModulesPromise = null;
            throw error;
        });
    }
    return libraryFeatureModulesPromise;
}

function loadWebPlaybackResolvers() {
    if (!webPlaybackResolversPromise) {
        webPlaybackResolversPromise = Promise.all([
            import('./ui/playback-selection-router.js'),
            import('./ui/web-cue-source-resolver.js')
        ]).then(([selectionModule, cueModule]) => ({
            resolveSelection: selectionModule.resolveWebPlaybackSelection,
            resolveCueSources: cueModule.resolveWebCueSiblingFiles
        })).catch(error => {
            webPlaybackResolversPromise = null;
            throw error;
        });
    }
    return webPlaybackResolversPromise;
}

function loadPipelineAnalyzerModules() {
    if (!pipelineAnalyzerModulesPromise) {
        loadStylesheet(PIPELINE_ANALYZER_STYLESHEET);
        pipelineAnalyzerModulesPromise = Promise.all([
            import('./pipeline-analyzer/controller.js'),
            import('./pipeline-analyzer/ui.js'),
            // The column fit reads the panel width from this stylesheet.
            waitForStylesheets()
        ]).then(([controllerModule, uiModule]) => ({
            PipelineAnalyzerController: controllerModule.PipelineAnalyzerController,
            PipelineAnalyzerUI: uiModule.PipelineAnalyzerUI
        })).catch(error => {
            pipelineAnalyzerModulesPromise = null;
            throw error;
        });
    }
    return pipelineAnalyzerModulesPromise;
}

function loadDoubleBlindTestClass() {
    if (!doubleBlindTestClassPromise) {
        doubleBlindTestClassPromise = import('./ui/double-blind-test/double-blind-test.js')
            .then(module => module.DoubleBlindTest)
            .catch(error => {
                doubleBlindTestClassPromise = null;
                throw error;
            });
    }
    return doubleBlindTestClassPromise;
}

function isPipelineAnalyzerStoredOpen() {
    try {
        const value = JSON.parse(getSettingsStorage()?.getItem?.(PIPELINE_ANALYZER_STORAGE_KEY) || 'null');
        return value?.open === true;
    } catch (_) {
        return false;
    }
}

function fileExtension(name) {
    const value = String(name ?? '');
    const index = value.lastIndexOf('.');
    return index < 0 ? '' : value.slice(index + 1).toLowerCase();
}

function beginPlaybackSelectionDiagnostics(files) {
    const finishInputNames = beginDiagnosticSelection('track', Array.from(files).flatMap(diagnosticTrackNames));
    let finishArchiveNames;
    return {
        rememberArchiveNames(names) { finishArchiveNames = beginDiagnosticSelection('track', names); },
        finish() {
            finishArchiveNames?.();
            finishInputNames();
        }
    };
}

function readStoredBoolean(key) {
    try {
        return getSettingsStorage()?.getItem?.(key) === 'true';
    } catch (_) {
        return false;
    }
}

function storeBoolean(key, value) {
    try {
        getSettingsStorage()?.setItem?.(key, value ? 'true' : 'false');
    } catch (_) {
        // Storage can be unavailable; the current session still keeps the state.
    }
}

export class UIManager {
    constructor(pluginManager, audioManager) {
        this.pluginManager = pluginManager;
        this.audioManager = audioManager;
        enableStandardSelects(document);
        this.debugChannelCount = null;

        // Set directly in UIManager to maintain original behavior
        this.expandedPlugins = new Set();

        // Audio player reference
        this.audioPlayer = null;
        this.openHomeRemoteControlEnabled = false;
        this.upnpAvRemoteControlEnabled = window.appConfig?.upnpAvRemoteControl === true;
        this.airPlayReceiverEnabled = window.appConfig?.airPlayReceiver === true;
        this.openHomeLocalControlEnabled = false;
        this.openHomeRemoteRuntimeReady = false;
        this.openHomeRendererPlayer = null;
        this.openHomeStatusUnsubscribe = null;
        this.airPlayStatusUnsubscribe = null;
        this.miniPlayerMode = false;
        this.miniPlayerTargetMode = false;
        this.miniPlayerAlwaysOnTop = readStoredBoolean(MINI_PLAYER_ALWAYS_ON_TOP_STORAGE_KEY);
        this.miniPlayerTransition = Promise.resolve(false);
        this.playbackSelectionGeneration = 0;
        this.playbackSelectionAbortController = null;
        this.audioPlayerLayoutPlaceholder = null;
        this.audioPlayerLayoutPlaceholderTimer = null;
        this.transientMessageTimer = null;
        this.transientMessageRevision = 0;
        this.libraryManager = null;
        this.libraryView = null;
        this.libraryInitialization = null;
        this.libraryFeatureModules = null;
        this.libraryPlaybackBridge = null;
        this.libraryLifecycleCloseHandler = null;
        this.libraryRecoveryApi = window.electronAPI?.libraryRecoveryV1 || null;
        this.libraryRecoveryState = {
            apiVersion: 1,
            status: 'initializing',
            available: false,
            canReset: false
        };
        this.libraryRecoveryReadyPromise = null;
        this.libraryRecoveryInitializationPromise = null;
        this.libraryRecoveryStateQueue = Promise.resolve();
        this.libraryRecoveryStateRevision = 0;
        this.libraryRecoveryUnsubscribe = null;
        this.libraryRecoveryRoot = null;
        this.libraryRecoveryResetButton = null;
        this.pipelineAnalyzerMenuUnsubscribe = null;
        this.pipelineAnalyzerPageHideHandler = null;
        this.pipelineAnalyzerUI = null;
        this.pipelineAnalyzerController = null;
        this.pipelineAnalyzerLoadPromise = null;
        this.pipelineAnalyzerBootstrapButton = null;
        this.pipelineAnalyzerBootstrapHandler = null;
        this.pipelineAnalyzerDisposed = false;
        this.libraryRecoveryTitle = null;
        this.libraryRecoveryMessage = null;
        this.libraryDeferredStartupOptions = null;
        // Double Blind Test controller (created lazily) and URL-reflection gate
        this.doubleBlindTest = null;
        this.doubleBlindTestPromise = null;
        this.urlReflectionEnabled = true;
        this._pipelineSwitching = false;
        this.externalAssetSummaryTimer = null;
        this.shareAttemptRevision = 0;
        this.audioGlitchWarningTimer = null;
        this.effectPipelineHidden = null;
        this.effectPipelineVisibilityObserver = null;

        // UI elements
        this.errorDisplay = document.getElementById('errorDisplay');
        this.resetButton = document.getElementById('resetButton');
        this.shareButton = document.getElementById('shareButton');
        this.pluginList = document.getElementById('pluginList');
        this.pipelineList = document.getElementById('pipelineList');
        this.pipelineLatency = document.getElementById('pipelineLatency');
        this.pipelineCpuUsage = document.getElementById('pipelineCpuUsage');
        this.pipelineCpuMeterFill = document.getElementById('pipelineCpuMeterFill');
        this.pipelineCpuValue = document.getElementById('pipelineCpuValue');
        this.pipelineCpuAveragePercent = 0;
        this.pipelineEmpty = document.getElementById('pipelineEmpty');
        this.sampleRate = document.getElementById('sampleRate');

        // Initialize layout mode before child managers so mobile-specific
        // branches can consult one shared source of truth.
        this.layoutMode = new LayoutModeManager({ preference: window.appConfig?.layoutMode });

        // Make UIManager instance globally available for URL updates and layout checks
        window.uiManager = this;

        // Initialize supported languages
        this.supportedLanguages = TRANSLATED_LANGUAGE_CODES;
        this.languagePreference = this.getStoredLanguagePreference();
        this.userLanguage = this.determineUserLanguage(this.languagePreference);
        this.syncThemeWithConfig(window.appConfig);

        // Initialize localization
        this.translations = {}; // Current language translations
        this.englishTranslations = {}; // English translations for fallback
        this.translationRequestGeneration = 0;

        // Initialize managers
        this.pluginListManager = new PluginListManager(pluginManager);
        this.pipelineManager = new PipelineManager(audioManager, pluginManager, this.expandedPlugins, this.pluginListManager);
        this.initPipelineAnalyzerBootstrap();
        this.initPipelineAnalyzerMenuIntegration();
        this.stateManager = new StateManager(
            audioManager,
            (message, isError) => this.setError(message, isError)
        );
        this.mobileMenu = new MobileMenu(this);
        this.mobileNav = new MobileNav(this);
        this.onboardingTour = new OnboardingTour(this);
        this.mobileNumberKeypad = new MobileNumberKeypad({
            isEnabled: () => this.layoutMode.isMobile,
            translate: (key, fallback) => {
                const translated = this.t?.(key);
                return translated && translated !== key ? translated : fallback;
            }
        });
        this.powerStateView = new PowerStateView({
            eventSource: this.audioManager,
            translate: (key, fallback) => {
                const translated = this.t?.(key);
                return translated && translated !== key ? translated : fallback;
            },
            onResume: () => this.audioManager.powerPolicyController
                ?.requestResumeFromUserGesture?.('dedicated-input')
        });
        this.layoutMode.onChange(() => {
            this.pipelineManager.core.columnManager.updatePipelineColumns(
                this.pipelineManager.core.columnManager.getCurrentColumns()
            );
            this.pluginListManager.updatePositions();
            this.powerStateView?.refreshActions?.();
            if (!this.layoutMode.isMobile) this.mobileNumberKeypad.cancel();
        });

        // Initialize UI elements
        this.networkOutputPicker = initNetworkOutputPicker(this);
        this.initHeaderCaptions();
        this.initWhatsThisLink();
        this.initPipelineManager();
        this.initShareButton();
        this.initPresetManagement();
        this.initOpenMusicButton();
        this.initOpenLibraryButton();
        this.initLibraryRecovery();
        this.initEffectPipelineVisibilityTracking();

        // Initialize clipboard buttons
        this.undoButton = document.getElementById('undoButton');
        this.redoButton = document.getElementById('redoButton');
        this.cutButton = document.getElementById('cutButton');
        this.copyButton = document.getElementById('copyButton');
        this.pasteButton = document.getElementById('pasteButton');
        
        // Initialize pipeline toggle buttons
        this.pipelineToggleButton = document.getElementById('pipelineToggleButton');
        this.pipelineMenuButton = document.getElementById('pipelineMenuButton');
        this.pipelineMenu = document.getElementById('pipelineMenu');
        this.copyAToBButton = document.getElementById('copyAToBButton');
        this.copyBToAButton = document.getElementById('copyBToAButton');
        this.doubleBlindTestButton = document.getElementById('doubleBlindTestButton');

        // Initialize localization after everything else is set up
        // This is an async operation, but we can't make the constructor async
        this.localizationReady = this.initLocalization().then(() => {
            // Update UI texts after translations are loaded
            this.updateUITexts();
            void this.initializeNetworkMusic();
            this.powerStateView?.setTranslator?.((key, fallback) => {
                const translated = this.t?.(key);
                return translated && translated !== key ? translated : fallback;
            });
            // Initialize clipboard buttons after translations are loaded
            this.initClipboardButtons();
            // Initialize history buttons after translations are loaded
            this.initHistoryButtons();
            this.updateEditButtons();
            // Initialize pipeline toggle buttons after translations are loaded
            this.initPipelineToggleButtons();
            // Initialize keyboard shortcuts
            this.initKeyboardShortcuts();
            
            // Listen for pipeline changes to update UI
            this.audioManager.addEventListener('pipelineChanged', (event) => {
                this.updatePipelineToggleButton();
                this.pipelineManager.updatePipelineUI();
                // If the Double Blind Test panel is open, B may have appeared or
                // disappeared - refresh the start-button availability/warning.
                if (this.doubleBlindTest && this.doubleBlindTest.isActive()) {
                    this.doubleBlindTest._updateStartAvailability();
                }
            });
            this.audioManager.addEventListener('dspLatency', (data) => {
                this.updatePipelineLatency(data?.totalSamples);
            });
            this.audioManager.addEventListener('pipelineCpuUsage', (data) => {
                this.updatePipelineCpuUsage(data?.average);
            });
            return true;
        }).catch(error => {
            console.error('Failed to initialize localization:', error);
            return false;
        });

        void this.setOpenHomeRemoteControlEnabled(
            window.appConfig?.openHomeRemoteControl === true
        );
    }

    updateLoadingProgress(percent) {
        this.loadingProgressPercent = percent;
        const progress = document.getElementById('startupProgress');
        if (!progress) return;
        const loadingPlugins = Number.isFinite(percent);
        const value = loadingPlugins ? Math.round(Math.min(100, Math.max(0, percent))) : null;
        const key = loadingPlugins ? 'status.loadingPlugins' : 'status.starting';
        const translated = this.t(key, { percent: value });
        progress.textContent = translated === key
            ? (loadingPlugins ? `Loading effects… ${value}%` : 'Starting EffeTune…')
            : translated;
    }

    initPluginList() {
        this.pluginListManager.initPluginList();
    }

    // Delegate to PipelineManager
    initDragAndDrop() {
        this.pipelineManager.initDragAndDrop();
    }

    updatePipelineUI() {
        this.pipelineManager.updatePipelineUI();
        this.refreshRangeFillStyling();
    }

    updatePipelineLatency(samples) {
        if (!this.pipelineLatency) return;
        const normalizedSamples = Number.isInteger(samples) && samples >= 0 ? samples : 0;
        this.pipelineLatency.textContent = `Total Delay: ${normalizedSamples} samples`;
    }

    updatePipelineCpuUsage(average) {
        if (!this.pipelineCpuUsage) return;
        const normalizedAverage = Number.isFinite(average) && average >= 0 ? average : 0;
        this.pipelineCpuAveragePercent = normalizedAverage;
        const averageLabel = normalizedAverage.toFixed(1);
        const label = `CPU: Avg ${averageLabel}%`;

        if (this.pipelineCpuValue) this.pipelineCpuValue.textContent = label;
        this.pipelineCpuUsage.setAttribute('aria-label', label);
        this.pipelineCpuUsage.dataset.level = normalizedAverage >= 100
            ? 'overload'
            : (normalizedAverage >= 75 ? 'high' : 'normal');
        if (this.pipelineCpuMeterFill) {
            this.pipelineCpuMeterFill.style.width = `${Math.min(normalizedAverage, 100)}%`;
        }
    }

    initRangeFillStyling() {
        if (this._rangeFillStylingInitialized || typeof document === 'undefined') {
            return;
        }

        this._rangeFillStylingInitialized = true;
        this._disposeRangePrecisionControl = installRangePrecisionControl(document);
        this._rangeFillInput = updateRangeFill;
        this._rangeFillController = installRangeFillStyling(document);
    }

    refreshRangeFillStyling(root = document) {
        this._rangeFillController?.refresh(root);
    }

    _setMessage(message, isError = false, params = {}) {
        if (this.transientMessageTimer !== null) {
            clearTimeout(this.transientMessageTimer);
            this.transientMessageTimer = null;
        }

        message = this.t(message, params);

        this.stateManager.setError(message, isError);
    }

    _scheduleMessageClear(duration) {
        const revision = ++this.transientMessageRevision;
        const timeoutId = setTimeout(() => {
            if (this.transientMessageRevision !== revision) return;
            this.clearError();
        }, duration);
        this.transientMessageTimer = timeoutId;
        return {
            clear: () => {
                if (this.transientMessageRevision !== revision) return;
                this.clearError();
            }
        };
    }

    // Header messages are notifications, not persistent state indicators, so they
    // must never remain visible indefinitely.
    setError(message, isError = false, params = {}) {
        this._setMessage(message, isError, params);
        return this._scheduleMessageClear(MESSAGE_DISPLAY_DURATION_MS);
    }

    showTransientMessage(message, isError = false, params = {}, duration = 3000) {
        this._setMessage(message, isError, params);
        return this._scheduleMessageClear(duration);
    }

    toggleMiniPlayer() {
        return this.setMiniPlayerMode(!this.miniPlayerTargetMode);
    }

    setMiniPlayerMode(enabled) {
        const target = enabled === true;
        this.miniPlayerTargetMode = target;
        const transition = this.miniPlayerTransition
            .catch(() => false)
            .then(async () => {
                const changed = await this._setMiniPlayerMode(target);
                if (!changed && this.miniPlayerTargetMode === target) {
                    this.miniPlayerTargetMode = this.miniPlayerMode;
                }
                return changed;
            });
        this.miniPlayerTransition = transition;
        return transition;
    }

    async _setMiniPlayerMode(enabled) {
        const api = window.electronAPI;
        if (typeof api?.setMiniPlayerMode !== 'function') return false;
        if (enabled === this.miniPlayerMode) return true;

        if (enabled) {
            if (!this.audioPlayer?.ui?.container) {
                this.showTransientMessage('ui.mobileNav.noTrack');
                return false;
            }
            const recoveryVisible = this.libraryRecoveryRoot && this.libraryRecoveryRoot.hidden !== true;
            if (this.isDoubleBlindActive() || recoveryVisible) {
                this.showTransientMessage('ui.miniPlayerUnavailable');
                return false;
            }
        }

        const previous = this.miniPlayerMode;
        const visualizerAspect = enabled && document.body.classList.contains('view-visualizer')
            ? this.visualizerView?.layout.aspect : undefined;
        if (visualizerAspect) this.visualizerView.prepareMiniPlayer();
        this.miniPlayerMode = enabled;
        document.body?.classList?.toggle('layout-mini-player', enabled);
        this.audioPlayer?.ui?.setMiniMode?.(enabled);
        this.audioManager?.powerPolicyController?.setDspUiSuppressed?.('mini-player', enabled);

        try {
            await api.setMiniPlayerMode({
                enabled,
                alwaysOnTop: this.miniPlayerAlwaysOnTop,
                ...(visualizerAspect ? { visualizerAspect } : {})
            });
            return true;
        } catch (error) {
            console.error('Mini player mode change failed:', error);
            this.miniPlayerMode = previous;
            document.body?.classList?.toggle('layout-mini-player', previous);
            this.audioPlayer?.ui?.setMiniMode?.(previous);
            this.audioManager?.powerPolicyController?.setDspUiSuppressed?.('mini-player', previous);
            this.showTransientMessage('ui.miniPlayerUnavailable', true);
            return false;
        }
    }

    async setMiniPlayerAlwaysOnTop(enabled) {
        if (!this.miniPlayerMode || typeof window.electronAPI?.setAlwaysOnTop !== 'function') return false;
        const previous = this.miniPlayerAlwaysOnTop;
        this.miniPlayerAlwaysOnTop = enabled === true;
        this.audioPlayer?.ui?.setMiniPlayerAlwaysOnTop?.(this.miniPlayerAlwaysOnTop);
        try {
            await window.electronAPI.setAlwaysOnTop(this.miniPlayerAlwaysOnTop);
            storeBoolean(MINI_PLAYER_ALWAYS_ON_TOP_STORAGE_KEY, this.miniPlayerAlwaysOnTop);
            return true;
        } catch (error) {
            console.error('Mini player always-on-top change failed:', error);
            this.miniPlayerAlwaysOnTop = previous;
            this.audioPlayer?.ui?.setMiniPlayerAlwaysOnTop?.(previous);
            this.showTransientMessage('ui.miniPlayerUnavailable', true);
            return false;
        }
    }

    clearError() {
        this.transientMessageRevision += 1;
        if (this.transientMessageTimer !== null) {
            clearTimeout(this.transientMessageTimer);
            this.transientMessageTimer = null;
        }
        this.stateManager.clearError();
    }

    // URL state management
    parsePipelineState(pipelineParam = readPipelineParam(window.location)) {
        if (!pipelineParam) return null;

        try {
            return decodeSharedPipeline(pipelineParam).map(serializedParams => {
                const { nm: name, en: enabled, ib: inputBus, ob: outputBus, ch: channel, ...parameters } = serializedParams;
                // Validate that the plugin exists in the plugin manager
                if (this.pluginManager && !this.pluginManager.isPluginAvailable(name)) {
                    console.warn(`Plugin "${name}" is not available in the current configuration`);
                    // We don't throw here to allow for backward compatibility with older configs
                }

                // Return the complete plugin state
                const result = {
                    name,
                    enabled: enabled === undefined ? true : enabled, // Default to enabled if not specified
                    parameters
                };

                // Add input and output bus if they exist
                if (inputBus !== undefined) {
                    result.inputBus = inputBus;
                }
                if (outputBus !== undefined) {
                    result.outputBus = outputBus;
                }
                if (channel !== undefined) {
                    result.channel = channel;
                }

                return result;
            });
        } catch (error) {
            console.error('Failed to parse pipeline state:', error);
            // Show error to user
            if (this.stateManager) {
                this.setError('error.invalidUrl', true);
            }
            return null;
        }
    }

    getPipelineState(pipeline = this.audioManager.pipeline, options) {
        // Get current pipeline state for URL sharing
        return encodePipelineStateJson(this.getPipelineStateJson(pipeline, options));
    }

    // H-19: the address bar and the Web autosave leave out hosted plug-in state bodies.
    getPipelineStateJson(pipeline = this.audioManager.pipeline, { withStateBodies = true } = {}) {
        return JSON.stringify(pipeline.map(plugin => {
            const state = getSerializablePluginStateShort(plugin);
            return withStateBodies ? state : omitStateBody(state);
        }));
    }

    /**
     * Get (creating on first use) the Double Blind Test controller.
     * @returns {Promise<Object>}
     */
    async getDoubleBlindTest() {
        if (this.doubleBlindTest) return this.doubleBlindTest;
        if (!this.doubleBlindTestPromise) {
            this.doubleBlindTestPromise = loadDoubleBlindTestClass()
                .then(DoubleBlindTest => {
                    if (!this.doubleBlindTest) {
                        this.doubleBlindTest = new DoubleBlindTest(this);
                    }
                    return this.doubleBlindTest;
                })
                .catch(error => {
                    this.doubleBlindTestPromise = null;
                    throw error;
                });
        }
        return this.doubleBlindTestPromise;
    }

    /** Restore the Effects view before opening the blind test panel. */
    async startDoubleBlindTest(encodedShare) {
        if (encodedShare !== undefined && this.isDoubleBlindActive()) return false;
        const doubleBlindTest = await this.getDoubleBlindTest();
        if (await this.showEffectPipelineView() !== true) return false;
        if (encodedShare !== undefined) return doubleBlindTest.restoreFromShare(encodedShare);
        doubleBlindTest.enterFresh();
        return true;
    }

    /** Is the Double Blind Test mode currently open? */
    isDoubleBlindActive() {
        return !!(this.doubleBlindTest && this.doubleBlindTest.isActive());
    }

    /** Rebuild the Electron application menu (enabled states depend on app state). */
    refreshApplicationMenu() {
        if (!window.electronIntegration || !window.electronIntegration.isElectronEnvironment?.()) {
            return;
        }
        import('./electron/menuIntegration.js')
            .then((m) => m.updateApplicationMenu(true))
            .catch((err) => console.warn('Failed to refresh application menu:', err));
    }

    setPipelineAnalyzerOpen(open) {
        const controller = this.pipelineAnalyzerController;
        if (!controller) {
            if (open !== true || this.pipelineAnalyzerDisposed) return false;
            void this.ensurePipelineAnalyzer().then(loadedController => {
                if (loadedController) this.setPipelineAnalyzerOpen(true);
            });
            return true;
        }
        const wasOpen = controller.state?.open === true;
        controller.setOpen(open === true);
        const changed = (controller.state?.open === true) !== wasOpen;
        if (changed) this.refreshApplicationMenu();
        return changed;
    }

    initPipelineAnalyzerBootstrap() {
        const button = document.getElementById('pipelineAnalyzerButton');
        this.pipelineAnalyzerBootstrapButton = button;
        this.pipelineAnalyzerBootstrapHandler = () => {
            void this.ensurePipelineAnalyzer().then(controller => {
                if (controller) this.setPipelineAnalyzerOpen(true);
            });
        };
        button?.addEventListener('click', this.pipelineAnalyzerBootstrapHandler);
        if (isPipelineAnalyzerStoredOpen()) {
            void this.ensurePipelineAnalyzer();
        }
    }

    ensurePipelineAnalyzer() {
        if (this.pipelineAnalyzerController) return Promise.resolve(this.pipelineAnalyzerController);
        if (this.pipelineAnalyzerDisposed) return Promise.resolve(null);
        if (!this.pipelineAnalyzerLoadPromise) {
            this.pipelineAnalyzerLoadPromise = loadPipelineAnalyzerModules()
                .then(({ PipelineAnalyzerController, PipelineAnalyzerUI }) => {
                    if (this.pipelineAnalyzerDisposed) return null;
                    this.pipelineAnalyzerBootstrapButton?.removeEventListener(
                        'click',
                        this.pipelineAnalyzerBootstrapHandler
                    );
                    this.pipelineAnalyzerBootstrapHandler = null;
                    this.pipelineAnalyzerUI = new PipelineAnalyzerUI({
                        onOpenChange: open => this.setPipelineAnalyzerOpen(open),
                        onLayoutChange: () => {
                            const columnManager = this.pipelineManager.core.columnManager;
                            if (!columnManager.isAutomatic()) return;
                            // The collapse check waits for startup to finish, so fit the
                            // columns here; a restored panel then opens before first paint.
                            columnManager.adjustColumnsToWindow();
                            this.pluginListManager.checkWindowWidthAndAdjust();
                        },
                        onConfigurationChange: (configuration, meta) =>
                            this.pipelineAnalyzerController?.setConfiguration(configuration, meta),
                        onRefreshMeasurements: () => this.pipelineAnalyzerController?.refreshMeasurements()
                    });
                    const controller = new PipelineAnalyzerController({
                        audioManager: this.audioManager,
                        workletSync: this.pipelineManager.core.workletSync,
                        ui: this.pipelineAnalyzerUI
                    });
                    this.pipelineAnalyzerController = controller;
                    controller.initialize();
                    return controller;
                })
                .catch(error => {
                    this.pipelineAnalyzerLoadPromise = null;
                    console.error('Failed to initialize Pipeline Analyzer:', error);
                    return null;
                });
        }
        return this.pipelineAnalyzerLoadPromise;
    }

    isPipelineAnalyzerOpen() {
        return this.pipelineAnalyzerController?.state?.open === true ||
            (!this.pipelineAnalyzerController && isPipelineAnalyzerStoredOpen());
    }

    initPipelineAnalyzerMenuIntegration() {
        const subscribe = window.electronAPI?.onSetPipelineAnalyzerOpen;
        if (!this.pipelineAnalyzerMenuUnsubscribe && typeof subscribe === 'function') {
            this.pipelineAnalyzerMenuUnsubscribe = subscribe(open => {
                this.setPipelineAnalyzerOpen(open === true);
            });
        }
        if (!this.pipelineAnalyzerPageHideHandler) {
            this.pipelineAnalyzerPageHideHandler = event => {
                if (event?.persisted !== true) this.disposePipelineAnalyzerIntegration();
            };
            window.addEventListener?.('pagehide', this.pipelineAnalyzerPageHideHandler);
        }
    }

    disposePipelineAnalyzerIntegration() {
        this.pipelineAnalyzerDisposed = true;
        const unsubscribe = this.pipelineAnalyzerMenuUnsubscribe;
        this.pipelineAnalyzerMenuUnsubscribe = null;
        if (typeof unsubscribe === 'function') {
            try {
                unsubscribe();
            } catch (error) {
                console.warn('Failed to remove Pipeline Analyzer menu listener:', error);
            }
        }
        if (this.pipelineAnalyzerPageHideHandler) {
            window.removeEventListener?.('pagehide', this.pipelineAnalyzerPageHideHandler);
            this.pipelineAnalyzerPageHideHandler = null;
        }
        this.pipelineAnalyzerBootstrapButton?.removeEventListener(
            'click',
            this.pipelineAnalyzerBootstrapHandler
        );
        this.pipelineAnalyzerBootstrapHandler = null;
        const controller = this.pipelineAnalyzerController;
        this.pipelineAnalyzerController = null;
        this.pipelineAnalyzerUI = null;
        controller?.dispose?.();
    }

    updateURL() {
        // Suppressed while the Double Blind Test is open so pipeline data never
        // leaks into the address bar.
        const session = getPipelineUrlSession(window);
        if (!this.urlReflectionEnabled || session.reloading) return;

        // Snapshot the state now: it may change before the timers fire through paths
        // that must not be reflected (e.g. MIDI automation). Only the base64 step, the
        // bulk of the cost, is deferred; both writes share one encode per debounce window.
        const json = this.getPipelineStateJson(undefined, { withStateBodies: false });
        const forceFragment = hasMultipleHeadphoneMeasurements(this.audioManager.pipeline);
        const previous = readPipelineParam(new URL(window.location.href));
        let state;
        const getState = () => (state ??= encodePipelineStateJson(json));
        this.savePipelineStateToLocalStorage(getState);
        // Clear any existing timeout
        if (this._updateURLTimeout) {
            clearTimeout(this._updateURLTimeout);
        }

        // Set a new timeout
        this._updateURLTimeout = setTimeout(() => {
            // Reflect only the pipeline; other URL state may have changed while waiting.
            this._updateURLTimeout = null;
            const newURL = new URL(window.location.href);
            if (session.reloading || readPipelineParam(newURL) !== previous) return;
            const reflectsLocalPipeline = previous === null || window.history.state?.effetuneReflectedPipeline === previous;
            const state = getState();
            placePipelineParam(newURL, state, forceFragment);
            if (newURL.href.length > SHARE_URL_MAX_LENGTH) {
                this.reportPipelineUrlTooLarge();
                return;
            }
            const historyState = { ...window.history.state };
            if (reflectsLocalPipeline) historyState.effetuneReflectedPipeline = state;
            else delete historyState.effetuneReflectedPipeline;
            window.history.replaceState(historyState, '', newURL);
            session.reflected = state;
        }, 100); // Throttle to once every 100ms
    }

    reportPipelineUrlTooLarge() {
        clearTimeout(this._updateURLTimeout);
        this._updateURLTimeout = null;
        const url = new URL(window.location.href);
        if (readPipelineParam(url) !== null) {
            placePipelineParam(url, null);
            const historyState = { ...window.history.state };
            delete historyState.effetuneReflectedPipeline;
            window.history.replaceState(historyState, '', url);
        }
        getPipelineUrlSession(window).reflected = null;
        this.setError('error.pipelineUrlTooLarge', true);
    }

    savePipelineStateToLocalStorage(getEncodedState) {
        if (window.electronIntegration?.isElectronEnvironment?.()) return;
        if (this._pipelineStorageTimeout) {
            clearTimeout(this._pipelineStorageTimeout);
        }
        this._pipelineStorageTimeout = setTimeout(() => {
            try {
                getSettingsStorage().setItem('effetune_pipeline_state', getEncodedState());
            } catch (error) {
                console.warn('Failed to save web pipeline state:', error);
            }
            this._pipelineStorageTimeout = null;
        }, 250);
    }

    flushPipelineStateToLocalStorage() {
        if (window.electronIntegration?.isElectronEnvironment?.()) return;
        if (this._pipelineStorageTimeout) {
            clearTimeout(this._pipelineStorageTimeout);
            this._pipelineStorageTimeout = null;
        }
        try {
            getSettingsStorage().setItem('effetune_pipeline_state',
                this.getPipelineState(undefined, { withStateBodies: false }));
        } catch (error) {
            console.warn('Failed to flush web pipeline state:', error);
        }
    }

    loadPipelineStateFromLocalStorage() {
        if (window.electronIntegration?.isElectronEnvironment?.()) return null;
        try {
            const encodedState = getSettingsStorage().getItem('effetune_pipeline_state');
            if (!encodedState) return null;
            if (!/^[A-Za-z0-9+/=]+$/.test(encodedState)) return null;
            const decoded = decodePipelineState(encodedState);
            if (!Array.isArray(decoded)) return null;
            return decoded.map(serializedParams => {
                const { nm: name, en: enabled, ib: inputBus, ob: outputBus, ch: channel, ...parameters } = serializedParams;
                if (!name) return null;
                return {
                    name,
                    enabled: enabled === undefined ? true : enabled,
                    parameters,
                    ...(inputBus !== undefined && { inputBus }),
                    ...(outputBus !== undefined && { outputBus }),
                    ...(channel !== undefined && { channel })
                };
            }).filter(Boolean);
        } catch (error) {
            console.warn('Failed to load web pipeline state:', error);
            return null;
        }
    }

    // Call this method after the audio runtime is initialized. Native hosts such
    // as Android own live audio without an AudioContext, so nothing here may
    // depend on one.
    initAudio() {
        this.initRangeFillStyling();
        if (!this.getAudioSampleRate()) return;

        this.pipelineAnalyzerController?.refreshAudioFormat?.();
        this.updateSampleRateDisplay();

        // Set up a MutationObserver to watch for changes to the sampleRate element
        // This ensures the sample rate is always displayed correctly, even after sleep mode changes
        if (!this._sampleRateObserver && this.sampleRate) { // Added check for this.sampleRate
            this._sampleRateObserver = new MutationObserver((mutations) => {
                for (const mutation of mutations) {
                    if (mutation.type === 'childList' || mutation.type === 'characterData') {
                        // If the content doesn't end with Hz, update it
                        const content = this.sampleRate.textContent;
                        if (!content.includes('Hz')) {
                            this.updateSampleRateDisplay();
                        }
                    }
                }
            });

            this._sampleRateObserver.observe(this.sampleRate, {
                childList: true,
                characterData: true,
                subtree: true
            });
        }

        // Listen for sleep mode changes from AudioManager
        this.audioManager.addEventListener('sleepModeChanged', (data) => {
            // Legacy sleep-mode indicator: kept as a fallback while the
            // power policy controller is disabled. When the controller is
            // enabled, PowerStateView owns the power-state presentation.
            if (this.audioManager.powerPolicyController?.isControllerEnabled?.()) return;
            this.updateSleepModeDisplay(data.isSleepMode, data.sampleRate);
        });

        this.audioManager.addEventListener('audioGraphRebuilt', () => {
            this.updateSampleRateDisplay();
        });
        // Android reports its output format and undo availability through native snapshots.
        this.audioManager.addEventListener('nativeSnapshot', () => {
            this.updateSampleRateDisplay();
            this.updateEditButtons();
        });

        this.audioManager.addEventListener('audioProcessingOverload', (data) => {
            if (data?.active === false) {
                if (this.sampleRate?.classList.contains('audio-glitch-warning')) {
                    this.scheduleAudioGlitchWarningClear();
                }
                return;
            }
            if (this.sampleRate?.classList.contains('audio-glitch-warning')) {
                this.scheduleAudioGlitchWarningClear();
                return;
            }
            this.showAudioGlitchWarning();
        });
    }

    // Console-only layout preview: uiManager.setDebugChannelCount(16).
    // This is not a virtual audio device. Playback, DSP, analysis, and other
    // operations may fail or disagree with the UI; supporting them in this mode
    // is explicitly out of scope. Do not add compatibility fixes for this mode.
    // Keep the override in memory only; null or a page reload clears it.
    setDebugChannelCount(channelCount = null) {
        if (channelCount !== null &&
            (!Number.isInteger(channelCount) || channelCount < 1 || channelCount > 16)) {
            throw new RangeError('Use an integer from 1 to 16, or null to clear the UI preview.');
        }
        this.debugChannelCount = channelCount;
        if (channelCount !== null) {
            console.warn(`[UI debug] Previewing ${channelCount} channels without changing the audio device. ` +
                'Playback, DSP, analysis, and other operations are not supported by this preview.');
        }
        this.pipelineManager.updatePipelineUI(true);
        this.updateSampleRateDisplay();
        this.pipelineAnalyzerController?.refreshAudioFormat();
        return this.debugChannelCount;
    }

    // Update the sleep mode display based on the sleep mode state
    updateSleepModeDisplay(isSleepMode, sampleRate) {
        if (!this.sampleRate) return;

        // Show the effective DSP output width, including MediaStream output.
        const channelCount = this.debugChannelCount ??
            this.audioManager.getOutputChannelCount?.() ??
            (this.audioManager.audioContext?.destination?.channelCount || 2);
        const showChannelCount = channelCount > 2;

        if (isSleepMode) {
            // Add sleep mode indicator if not already present
            if (!this.sampleRate.textContent.includes(SLEEP_MODE_LABEL)) {
                if (this.sampleRate) { // Added check
                    this.sampleRate.textContent += ` - ${SLEEP_MODE_LABEL}`;
                }
            }
        } else {
            // Remove sleep mode indicator and ensure sample rate is displayed correctly
            let currentText = this.sampleRate.textContent;
            let updatedText = currentText.replace(` - ${SLEEP_MODE_LABEL}`, '');
            if (this.sampleRate) { // Added check
                this.sampleRate.textContent = updatedText;
            }
            // Make sure the sample rate is still displayed correctly
            if (!this.sampleRate.textContent.includes('Hz') && sampleRate) {
                if (this.sampleRate) { // Added check
                    if (showChannelCount) {
                        this.sampleRate.textContent = `${sampleRate} Hz ${channelCount}ch`;
                    } else {
                        this.sampleRate.textContent = `${sampleRate} Hz`;
                    }
                }
            }
        }
    }

    // Live processing rate: the AudioContext on Web and desktop, the native
    // engine on hosts without one (Android).
    getAudioSampleRate() {
        return this.audioManager?.audioContext?.sampleRate ??
            this.audioManager?.getReportedSampleRate?.();
    }

    // Update the sample rate display with the current live processing rate
    updateSampleRateDisplay() {
        const currentSampleRate = this.getAudioSampleRate();
        if (!currentSampleRate || !this.sampleRate) return;

        // Show the effective DSP output width, including MediaStream output.
        const channelCount = this.debugChannelCount ??
            this.audioManager.getOutputChannelCount?.() ??
            (this.audioManager.audioContext?.destination?.channelCount || 2);

        // Display channel count only if it's not the default stereo (2ch),
        // and preserve the sleep mode indicator if present.
        let text = channelCount > 2
            ? `${currentSampleRate} Hz ${channelCount}ch`
            : `${currentSampleRate} Hz`;
        if (this.sampleRate.textContent.includes(SLEEP_MODE_LABEL)) {
            text += ` - ${SLEEP_MODE_LABEL}`;
        }
        if (this.sampleRate.textContent !== text) this.sampleRate.textContent = text;

        this.updateSampleRateStatus(currentSampleRate);
    }

    updateSampleRateStatus(sampleRate = this.getAudioSampleRate()) {
        if (!this.sampleRate) return;

        this.sampleRate.classList.toggle('low-sample-rate', sampleRate < 88200);
        this.sampleRate.title = this.sampleRate.classList.contains('audio-glitch-warning')
            ? this.t('error.audioPlaybackGlitch')
            : (sampleRate < 88200 ? this.t('error.sampleRateWarning') : '');
    }

    showAudioGlitchWarning() {
        if (!this.sampleRate) return;

        this.sampleRate.classList.add('audio-glitch-warning');
        this.sampleRate.classList.remove('audio-glitch-warning-pulse');
        void this.sampleRate.offsetWidth;
        this.sampleRate.classList.add('audio-glitch-warning-pulse');
        this.updateSampleRateStatus();
        this.scheduleAudioGlitchWarningClear();
    }

    scheduleAudioGlitchWarningClear() {
        if (this.audioGlitchWarningTimer !== null) {
            clearTimeout(this.audioGlitchWarningTimer);
        }
        this.audioGlitchWarningTimer = setTimeout(() => {
            this.audioGlitchWarningTimer = null;
            this.sampleRate?.classList.remove('audio-glitch-warning');
            this.sampleRate?.classList.remove('audio-glitch-warning-pulse');
            this.updateSampleRateStatus();
        }, AUDIO_GLITCH_WARNING_DURATION_MS);
    }

    syncThemeWithConfig(config = window.appConfig) {
        this.setThemePreference(config?.theme);
    }

    setThemePreference(themeId) {
        const theme = normalizeThemeId(themeId);
        document.documentElement.dataset.theme = theme;
        const meta = document.querySelector?.('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', getThemePreset(theme).windowBackground);
        window.ThemePalette?.refresh?.();
        this.pipelineManager?.core?.updatePipelineUI(true);
    }

    getStoredLanguagePreference() {
        return normalizeLanguagePreference(window.appConfig?.language);
    }

    determineUserLanguage(languagePreference = this.getStoredLanguagePreference()) {
        return resolveLanguagePreference(languagePreference, navigator.language);
    }

    applyDocumentLanguage(locale) {
        document.documentElement.lang = locale;
        document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
    }

    async syncLanguageWithConfig(config = window.appConfig) {
        const nextPreference = normalizeLanguagePreference(config?.language);
        const nextUserLanguage = this.determineUserLanguage(nextPreference);

        if (nextPreference === this.languagePreference && nextUserLanguage === this.userLanguage) {
            return this.userLanguage;
        }

        return this.setLanguagePreference(nextPreference, { persist: false });
    }

    async setLanguagePreference(languagePreference, { persist = true } = {}) {
        const normalizedPreference = normalizeLanguagePreference(languagePreference);
        const targetLocale = this.determineUserLanguage(normalizedPreference);
        const requestGeneration = ++this.translationRequestGeneration;

        this.languagePreference = normalizedPreference;
        this.userLanguage = targetLocale;

        if (persist && window.electronIntegration && window.electronIntegration.isElectronEnvironment()) {
            await window.electronIntegration.saveConfig({ language: normalizedPreference });
        }

        window.appConfig = {
            ...(window.appConfig || {}),
            language: normalizedPreference
        };

        await this.loadTranslations(targetLocale, requestGeneration);
        return this.userLanguage;
    }

    /**
     * Initialize localization system
     */
    async initLocalization() {
        try {
            // Always load English translations first for fallback
            await this.loadEnglishTranslations();

            // If user language is not English, load that language's translations
            if (this.userLanguage !== 'en') {
                await this.loadTranslations(this.userLanguage);
            } else {
                this.applyDocumentLanguage('en');
                this.syncAndroidNotificationText();
            }

            // Update Electron menu if in Electron environment
            if (window.electronIntegration && window.electronIntegration.isElectronEnvironment()) {
                window.electronIntegration.updateApplicationMenu();
            }

            return true;
        } catch (error) {
            console.error('Failed to initialize localization:', error);
            // Initialize with empty translations to avoid errors
            this.translations = {};
            this.englishTranslations = {};
            return false;
        }
    }

    /**
     * Load English translations for fallback
     */
    async loadEnglishTranslations() {
        try {
            // Try to load the English locale file
            const response = await fetch('js/locales/en.json5');

            // If the English file doesn't exist, initialize with empty object
            if (!response.ok) {
                console.error('English translation file not found');
                this.englishTranslations = {};
                return;
            }

            // Get the JSON5 content as text
            const json5Content = await response.text();

            this.englishTranslations = parseCommentedJSON(json5Content);

            // If user language is English, set translations to English
            if (this.userLanguage === 'en') {
                this.translations = { ...this.englishTranslations };
            }
        } catch (error) {
            console.error('Error loading English translations:', error);
            // If English file cannot be loaded, initialize with empty object
            this.englishTranslations = {};
        }
    }

    /**
     * Load translations for the specified language
     * @param {string} locale - The language code to load
     */
    async loadTranslations(locale, requestGeneration = ++this.translationRequestGeneration) {
        // Default to English if locale is not specified
        const targetLocale = locale || 'en';
        const publishTranslations = (translations, appliedLocale) => {
            if (requestGeneration !== this.translationRequestGeneration ||
                targetLocale !== this.userLanguage) return;
            this.translations = translations;
            this.applyDocumentLanguage(appliedLocale);
            this.syncAndroidNotificationText();
            this.updateUITexts();
            if (window.electronIntegration && window.electronIntegration.isElectronEnvironment()) {
                window.electronIntegration.updateApplicationMenu();
            }
        };

        // If loading English, use the already loaded English translations
        if (targetLocale === 'en') {
            publishTranslations(this.englishTranslations, 'en');
            return;
        }

        try {
            // Try to load the specified locale file
            const response = await fetch(`js/locales/${targetLocale}.json5`);

            // If the locale file doesn't exist, fall back to English
            if (!response.ok) {
                console.warn(`Translation file for ${targetLocale} not found, falling back to English`);
                publishTranslations(this.englishTranslations, 'en');
                return;
            }

            // Get the JSON5 content as text
            const json5Content = await response.text();

            publishTranslations(parseCommentedJSON(json5Content), targetLocale);
        } catch (error) {
            console.error(`Error loading translations for ${targetLocale}:`, error);
            // Fall back to English translations
            publishTranslations(this.englishTranslations, 'en');
        }
    }

    syncAndroidNotificationText() {
        if (!isAndroidHost()) return;
        const text = {};
        for (const [name, key] of Object.entries(ANDROID_NOTIFICATION_TEXT_KEYS)) {
            const label = this.t(key);
            if (label === key) return;
            text[name] = label;
        }
        void getAndroidBridge().request('audio.notificationText', { text })
            .catch(error => console.warn('Could not send playback notification text:', error));
    }

    /**
     * Get a translated string by key
     * @param {string} key - The translation key
     * @param {Object} params - Parameters to replace in the string
     * @returns {string} The translated string
     */
    t(key, params = {}) {
        // First try to get the translation from the current language
        let text;

        // If the key exists in current language translations, use it
        if (this.translations && this.translations[key]) {
            text = this.translations[key];
        }
        // If not found in current language but exists in English, use English translation
        else if (this.englishTranslations && this.englishTranslations[key]) {
            text = this.englishTranslations[key];
        }
        // If not found in either language, use the key itself
        else {
            text = key;
        }

        // Replace parameters in the string
        if (params && Object.keys(params).length > 0) {
            Object.entries(params).forEach(([param, value]) => {
                const placeholder = `{${param}}`;
                text = text.replace(new RegExp(placeholder, 'g'), value);
            });
        }

        return text;
    }

    /**
     * Update UI elements with translated text
     */
    updateUITexts() {
        document.getElementById('remoteControlButton')?.dispatchEvent(new Event('remote-control-update-texts'));
        this.networkOutputPicker?.updateTexts();
        this.browserView?.updateUITexts();
        this.updateLoadingProgress(this.loadingProgressPercent);
        this.updateSampleRateStatus();
        this.updatePipelineLatency(this.audioManager.getTotalPipelineLatencySamples());
        this.updatePipelineCpuUsage(this.pipelineCpuAveragePercent);

        // Update static UI elements
        const subtitleElement = document.querySelector('.subtitle');
        if (subtitleElement) {
            subtitleElement.textContent = "Color the music, unleash your senses. Craft your own signature sound.";
        }
        const whatsThisElement = document.querySelector('.whats-this');
        if (whatsThisElement) {
            whatsThisElement.textContent = this.t('ui.whatsThisApp');
            this.updateWhatsThisLinkTarget();
        }
        const availableEffectsTitle = document.getElementById('availableEffectsTitle');
        if (availableEffectsTitle) {
            availableEffectsTitle.textContent = "Available Effects";
        }
        const pipelineHeaderTitle = document.querySelector('.pipeline-header h2');
         if (pipelineHeaderTitle) {
            pipelineHeaderTitle.textContent = "Effect Pipeline";
         }
        this.updatePipelineEmptyContent();
        this.renderLibraryRecoveryShell();
        this.libraryView?.updateUITexts?.();
        this.networkMusicView?.updateUITexts?.();
        this.visualizerView?.updateUITexts?.();
        const shareButton = document.getElementById('shareButton');
        this.stateManager?.updateLabels?.();
        this.mobileMenu?.updateLabels?.();
        this.onboardingTour?.updateLabels?.();
        this.mobileNumberKeypad?.updateLabels?.();
        this.powerStateView?.redrawLanguage?.();
        if (this.doubleBlindTestButton) {
            this.doubleBlindTestButton.textContent = this.t('menu.doubleBlindTest');
        }
        // Refresh the Double Blind Test panel text if it is open
        if (this.doubleBlindTest && this.doubleBlindTest.isActive()) {
            this.doubleBlindTest.updateTexts();
        }
        const effectSearchInput = document.getElementById('effectSearchInput');
         if (effectSearchInput) {
            effectSearchInput.placeholder = this.t('ui.searchEffectsPlaceholder');
         }

        // Update drag message in plugin list manager
        if (this.pluginListManager && this.pluginListManager.dragMessage) {
             // Assuming dragMessage is an HTML element
             if (this.pluginListManager.dragMessage) {
                this.pluginListManager.dragMessage.textContent = this.t('ui.dragEffectMessage');
             }
        }

        // Update titles for common buttons
        const browserButton = document.getElementById('browserButton');
        if (browserButton) {
            const title = this.t('dialog.config.browser.title');
            browserButton.title = title;
            browserButton.setAttribute('aria-label', title);
        }
        const openMusicButton = document.getElementById('openMusicButton');
        if (openMusicButton) {
            openMusicButton.title = this.t('ui.title.openMusic');
        }

        const effectPipelineButton = document.getElementById('effectPipelineButton');
        if (effectPipelineButton) {
            const title = this.t('ui.title.effectPipeline');
            effectPipelineButton.title = title;
            effectPipelineButton.setAttribute('aria-label', title);
        }

        const openLibraryButton = document.getElementById('openLibraryButton');
        if (openLibraryButton) {
            const title = this.t('ui.title.openLibrary');
            openLibraryButton.title = title;
            openLibraryButton.setAttribute('aria-label', title);
        }

        const sidebarButton = document.getElementById('sidebarButton');
        if (sidebarButton) {
            sidebarButton.title = this.t('ui.title.sidebar');
        }

        const searchButton = document.getElementById('effectSearchButton');
        if (searchButton) {
            searchButton.title = this.t('ui.title.searchEffects');
        }

        const masterToggle = document.querySelector('.toggle-button.master-toggle');
        if (masterToggle) {
            masterToggle.title = this.t('ui.title.masterToggle');
        }

        const pipelinePresetButton = document.getElementById('pipelinePresetButton');
        if (pipelinePresetButton) {
            pipelinePresetButton.title = this.t('ui.title.pipelinePresets');
        }

        const undoButton = document.getElementById('undoButton');
        if (undoButton) {
            undoButton.title = this.t('ui.title.undo');
        }

        const redoButton = document.getElementById('redoButton');
        if (redoButton) {
            redoButton.title = this.t('ui.title.redo');
        }

        const cutButton = document.getElementById('cutButton');
        if (cutButton) {
            cutButton.title = this.t('ui.title.cut');
        }

        const copyButton = document.getElementById('copyButton');
        if (copyButton) {
            copyButton.title = this.t('ui.title.copy');
        }

        const pasteButton = document.getElementById('pasteButton');
        if (pasteButton) {
            pasteButton.title = this.t('ui.title.paste');
        }

        if (shareButton) {
            const title = this.t('ui.title.sharePipeline');
            shareButton.title = title;
            shareButton.setAttribute('aria-label', title);
        }

        const decreaseColumnsButton = document.getElementById('decreaseColumnsButton');
        if (decreaseColumnsButton) {
            decreaseColumnsButton.title = this.t('ui.title.decreaseColumns');
        }

        const increaseColumnsButton = document.getElementById('increaseColumnsButton');
        if (increaseColumnsButton) {
            increaseColumnsButton.title = this.t('ui.title.increaseColumns');
        }

        // Update tab button titles
        const effectsTab = document.getElementById('effectsTab');
        if (effectsTab) {
            effectsTab.title = this.t('ui.title.availableEffects');
        }

        const systemPresetsTab = document.getElementById('systemPresetsTab');
        if (systemPresetsTab) {
            systemPresetsTab.title = this.t('ui.title.systemPresets');
        }

        const userPresetsTab = document.getElementById('userPresetsTab');
        if (userPresetsTab) {
            userPresetsTab.title = this.t('ui.title.userPresets');
        }
    }

    updatePipelineEmptyContent() {
        const pipelineEmpty = this.pipelineEmpty || document.getElementById('pipelineEmpty');
        if (!pipelineEmpty) return;

        let message = pipelineEmpty.querySelector?.('.pipeline-empty-message');
        if (!message) {
            Array.from(pipelineEmpty.children || []).forEach(child => {
                if (typeof child.remove === 'function') {
                    child.remove();
                } else {
                    pipelineEmpty.removeChild(child);
                }
            });
            pipelineEmpty.textContent = '';
            message = document.createElement('div');
            message.className = 'pipeline-empty-message';
            pipelineEmpty.appendChild(message);
        }
        message.textContent = 'Drag effects here to build your effect pipeline';
        pipelineEmpty.querySelectorAll?.('.mobile-effects-open-music')?.forEach(button => button.remove());
    }

    getLocalizedDocPath(basePath) {
        // Always use GitHub Pages paths for both web and Electron
        const baseUrl = 'https://effetune.frieve.com';

        // Ensure we're working with a clean path
        let cleanPath = basePath;

        // Convert .md to .html if needed
        if (cleanPath.endsWith('.md')) {
            cleanPath = cleanPath.replace(/\.md$/, '.html');
        }

        // If path is '/README.md' or '/README.html', use the localized top page
        if (cleanPath === '/README.html' || cleanPath === '/README.md' || cleanPath === '/') {
            if (this.userLanguage && this.userLanguage !== 'en') { // Only add language prefix if not English
                return `${baseUrl}/docs/i18n/${this.userLanguage}/`;
            }
            return `${baseUrl}/`; // Default English path
        }

        // Handle plugin documentation
        if (cleanPath.startsWith('/plugins/')) {
            // Extract anchor if present
            let anchor = '';
            if (cleanPath.includes('#')) {
                const parts = cleanPath.split('#');
                cleanPath = parts[0];
                anchor = '#' + parts[1];
            }

            // Remove any existing extension
            cleanPath = cleanPath.replace(/\.[^/.]+$/, '');

            // Add .html extension
            cleanPath = cleanPath + '.html' + anchor;

            if (this.userLanguage && this.userLanguage !== 'en') { // Only add language prefix if not English
                return `${baseUrl}/docs/i18n/${this.userLanguage}${cleanPath}`;
            }
            return `${baseUrl}/docs${cleanPath}`; // Default English path
        }

        // Handle index.html or empty path
        if (cleanPath === '/index.html' || cleanPath === './') {
            if (this.userLanguage && this.userLanguage !== 'en') { // Only add language prefix if not English
                return `${baseUrl}/docs/i18n/${this.userLanguage}/`;
            }
            return `${baseUrl}/docs/`; // Default English path
        }

        // For other paths
         if (this.userLanguage && this.userLanguage !== 'en') { // Only add language prefix if not English
            return `${baseUrl}/docs/i18n/${this.userLanguage}${cleanPath}`;
        }
        return `${baseUrl}/docs${cleanPath}`; // Default English path
    }


    initWhatsThisLink() {
        const whatsThisLink = document.querySelector('.whats-this');
        if (whatsThisLink) {
            // For both Electron and web, open the URL in external browser
            whatsThisLink.addEventListener('click', (e) => {
                e.preventDefault();
                const localizedPath = this.getLocalizedDocPath('/README.md');

                // In Electron, use shell.openExternal to open in default browser
                if (window.electronAPI) {
                    window.electronAPI.openExternalUrl(localizedPath)
                        .catch(err => {
                            console.error('Error opening external URL:', err);
                            // Fallback to window.open
                            window.open(localizedPath, '_blank');
                        });
                } else {
                    // For web, just open in new tab
                    window.open(localizedPath, '_blank');
                }
            });

            this.updateWhatsThisLinkTarget();
        }
    }

    updateWhatsThisLinkTarget() {
        const whatsThisLink = document.querySelector('.whats-this');
        if (!whatsThisLink) {
            return;
        }

        const localizedPath = this.getLocalizedDocPath('/README.md');
        whatsThisLink.href = localizedPath;
        whatsThisLink.target = '_blank';
    }

    initPipelineManager() {
        // Pass the getLocalizedDocPath method to PipelineManager
        this.pipelineManager.getLocalizedDocPath = this.getLocalizedDocPath.bind(this);
    }

    initShareButton() {
        if (this.shareButton) { // Added check
            this.shareButton.addEventListener('click', async () => {
                const attemptRevision = ++this.shareAttemptRevision;
                const pipeline = [...this.audioManager.pipeline];
                const refresh = window.HostedPlugin?.refreshStateBodies(pipeline);
                if (refresh) {
                    await refresh;
                    if (attemptRevision !== this.shareAttemptRevision) return;
                }
                const state = this.getPipelineState(pipeline);
                const url = createShareUrl('p', state, hasMultipleHeadphoneMeasurements(pipeline));
                if (url.length > SHARE_URL_MAX_LENGTH) {
                    this.reportPipelineUrlTooLarge();
                    return;
                }
                if (isMobileHost()) {
                    try {
                        await shareAndroidContent({ text: url, title: this.t('ui.title.sharePipeline') });
                        return;
                    } catch (error) {
                        if (error?.name === 'AbortError') return;
                        console.warn('Unable to open the sharing screen:', error);
                        if (attemptRevision !== this.shareAttemptRevision) return;
                    }
                }
                const copied = await copyTextToClipboard(url);
                if (attemptRevision !== this.shareAttemptRevision) return;
                if (copied) {
                    this.showTransientMessage('success.urlCopied', false, {}, 3000);
                } else {
                    console.error('Failed to copy URL');
                    this.setError('error.failedToCopyUrl', true);
                }
            });
        }
    }

    queueMissingExternalAssetSummary() {
        if (this.externalAssetSummaryTimer !== null) clearTimeout(this.externalAssetSummaryTimer);
        this.externalAssetSummaryTimer = setTimeout(() => {
            this.externalAssetSummaryTimer = null;
            const plugins = collectUniquePipelinePlugins(
                this.audioManager.pipelineA,
                this.audioManager.pipelineB,
                this.audioManager.pipeline
            );
            const message = formatMissingExternalAssetSummary(plugins);
            if (message) this.showTransientMessage(message, false, {}, 5000);
        }, 50);
    }

    /**
     * Initialize preset management by delegating to PipelineManager
     */
    initPresetManagement() {
        this.pipelinePresetButton = document.getElementById('pipelinePresetButton');

        // Delegate preset management to PipelineManager
        // PipelineManager already initializes these elements in its constructor
    }

    initHeaderCaptions() {
        const header = document.querySelector('.title-container');
        const buttons = header?.querySelector('.header-buttons');
        const icon = header?.querySelector('.title-icon');
        if (!buttons || !icon || typeof ResizeObserver === 'undefined') return;

        const update = () => {
            if (!document.body.classList.contains('layout-desktop')) return;

            // Measure the full toolbar before deciding if it fits beside the title.
            buttons.classList.add('show-captions');
            const fits = buttons.getBoundingClientRect().left >= icon.getBoundingClientRect().right + 10;
            buttons.classList.toggle('show-captions', fits);
        };
        const observer = new ResizeObserver(update);
        observer.observe(header);
        observer.observe(buttons);
        observer.observe(icon);
        this.layoutMode.onChange(update);
        update();
    }

    /**
     * Initialize open music button
     * Handles opening music files in both Electron and browser environments
     */
    initOpenMusicButton() {
        // Get the open music button element
        this.openMusicButton = document.getElementById('openMusicButton');

        if (this.openMusicButton) {
            this.openMusicButton.addEventListener('click', async () => {
                if (this.audioManager.isAndroid) {
                    await this.openWebMusicFilePicker({ onFiles: files => this.openWebPlaybackSelection(files, true) });
                    return;
                }
                // Check if running in Electron environment
                const isElectron = window.electronIntegration && window.electronIntegration.isElectronEnvironment();

                if (isElectron) {
                    // Use Electron's openMusicFile function
                    await window.electronIntegration.openMusicFile();
                } else {
                    if (!this.networkMusic || this.networkMusic.selectedPlayerId === 'local') {
                        this.invalidatePlaybackSessionRestore();
                    }
                    await this.openWebMusicFilePicker({
                        accept: WEB_MUSIC_FILE_ACCEPT,
                        onFiles: (files, fileHandles, gestureResume) => this.handleWebPlaybackFiles(files, fileHandles, gestureResume)
                    });
                }
            });
        }
    }

    async openWebMusicFilePicker({ accept, onFiles, onCancel = null }) {
        if (isMobileHost()) {
            const local = !this.networkMusic || this.networkMusic.selectedPlayerId === 'local';
            const gestureResume = local && isIOSHost() ? this.beginPlaybackSelectionGestureResume() : null;
            try {
                const { files = [] } = await getMobileBridge().request('documents.pick', {
                    kind: 'file', mimeType: '*/*', multiple: true
                });
                const { AndroidDocumentFile } = await import('./android/library-io.js');
                if (files.length) await onFiles(files.map(record => new AndroidDocumentFile(record)), null, gestureResume);
                else onCancel?.();
            } catch (error) {
                if (error?.name === 'AbortError') onCancel?.();
                else {
                    console.error('Music selection failed:', error);
                    this.setError('error.musicSelectionUnavailable', true);
                }
            }
            return null;
        }
        if (!usesIOSFilePicker(window) && typeof window.showOpenFilePicker === 'function') {
            try {
                const handles = await window.showOpenFilePicker({
                    multiple: true,
                    types: WEB_MUSIC_PICKER_TYPES
                });
                const files = await Promise.all(handles.map(handle => handle.getFile()));
                if (files.length > 0) {
                    await onFiles(files, new Map(files.map((file, index) => [file, handles[index]])));
                } else {
                    onCancel?.();
                }
                return null;
            } catch (error) {
                if (error?.name === 'AbortError') {
                    onCancel?.();
                    return null;
                }
                console.warn('File System Access picker failed, using the file input fallback:', error);
            }
        }

        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        if (accept && !usesIOSFilePicker(window)) fileInput.accept = accept;
        fileInput.multiple = true;
        fileInput.style.display = 'none';

        let settled = false;
        const cleanup = () => {
            if (fileInput.parentNode) fileInput.parentNode.removeChild(fileInput);
        };
        const cancel = () => {
            if (settled) return;
            settled = true;
            cleanup();
            onCancel?.();
        };
        fileInput.addEventListener('change', async event => {
            if (settled) return;
            settled = true;
            const files = Array.from(event.target.files ?? []);
            cleanup();
            if (files.length > 0) await onFiles(files, null);
            else onCancel?.();
        });
        fileInput.addEventListener('cancel', cancel);
        document.body.appendChild(fileInput);
        fileInput.click();
        return fileInput;
    }

    handleWebPlaybackFiles(files, fileHandles = null, gestureResume = this.beginPlaybackSelectionGestureResume()) {
        return this.openWebPlaybackSelection(files, gestureResume, { fileHandles });
    }

    beginPlaybackSelectionGestureResume() {
        if (this.audioPlayer?.resumeAudioContextInGesture) {
            return this.audioPlayer.resumeAudioContextInGesture();
        }
        try {
            const controller = this.audioManager?.powerPolicyController;
            const result = controller?.enabled
                ? controller.beginUserGestureResume?.('player-only-play')
                : this.audioManager?.contextManager?.resumeAudioContext?.();
            return Promise.resolve(result ?? true).then(value => value !== false, () => false);
        } catch (_) {
            return Promise.resolve(false);
        }
    }

    async openWebPlaybackSelection(files, gestureResume, { fileHandles = null } = {}) {
        const selectedFiles = Array.from(files ?? []);
        const artworkFiles = selectedFiles.filter(file => /^(cover|folder)\.jpg$/i.test(file?.name || ''));
        const lyricFiles = selectedFiles.filter(file => /^(lrc|wrd)$/.test(fileExtension(file?.name)));
        files = selectedFiles.filter(file => !/^(lrc|wrd)$/.test(fileExtension(file?.name)) && !artworkFiles.includes(file));
        const controller = files.length ? this.beginPlaybackFileSelection() : null;
        if (this.networkMusic && this.networkMusic.selectedPlayerId !== 'local') {
            const playerId = this.networkMusic.selectedPlayerId;
            if (isIOSHost() && files.length && this.networkMusic.api?.acceptsLocalLibrary?.(playerId) &&
                files.every(file => isIOSDocumentUri(file?.androidUri))) {
                if (files.some(file => fileExtension(file.name) === 'cue' || file.sourceKind === 'cue-track' || file.startFrame != null || file.endFrame != null)) {
                    this.setError('networkMusic.cueUnsupported', true);
                    return false;
                }
                if (files.some(file => isArchivePlaybackInput(file) || file.sourceKind === 'archive-entry')) {
                    this.setError('networkMusic.unsupported', true);
                    return false;
                }
                return this.networkMusic.playFiles(files.map(file => file.androidUri), playerId);
            }
            this.setError('networkMusic.libraryRequired', true);
            return false;
        }
        const targetGeneration = this.networkMusic?.playerGeneration ?? 0;
        if (!controller) return false;
        const { finish, rememberArchiveNames } = beginPlaybackSelectionDiagnostics(selectedFiles);
        this.invalidatePlaybackSessionRestore();
        const generation = ++this.playbackSelectionGeneration;
        const isCurrent = () => !controller.signal.aborted && targetGeneration === (this.networkMusic?.playerGeneration ?? 0);
        try {
            if (files.some(isArchivePlaybackInput)) {
                files = await this.expandArchivePlaybackFiles(files, controller.signal, rememberArchiveNames);
                if (!files.length || !isCurrent()) return false;
            }
            const cueFile = Array.from(files ?? []).find(file => fileExtension(file?.name) === 'cue');
            const cueFileHandle = cueFile ? fileHandles?.get?.(cueFile) : null;
            let resolveSelection = this.playbackSelectionResolver;
            let resolveCueSources = this.webCueSourceResolver;
            if (!resolveSelection || (cueFileHandle && !resolveCueSources)) {
                const resolvers = await loadWebPlaybackResolvers();
                resolveSelection ||= resolvers.resolveSelection;
                resolveCueSources ||= resolvers.resolveCueSources;
            }
            const cueSourceProvider = cueFileHandle
                ? request => resolveCueSources({
                    cueFileHandle,
                    ...request
                })
                : null;
            const [selection, resumeReady] = await Promise.all([
                resolveSelection(files, {
                    cueSourceProvider,
                    signal: controller.signal,
                    requestKey: `direct-web:${generation}`
                }),
                Promise.resolve(gestureResume).then(value => value !== false, () => false)
            ]);
            if (!isCurrent()) return false;

            const trackFiles = selection.tracks.map(track => track.file ?? track);
            attachLyricsFiles(trackFiles.filter(file => !getLyricsFiles(file).length), lyricFiles);
            attachArtworkFiles(trackFiles.filter(file => !getArtworkFiles(file).length), artworkFiles);

            const player = await this.createAudioPlayer([], false);
            if (!isCurrent()) return false;
            if (resumeReady) {
                await player.loadFiles(selection.tracks, false);
            } else {
                await player.stop();
                if (!isCurrent()) return false;
                player.playbackManager.loadFiles(selection.tracks, false);
                if (!player.ui.container) player.ui.createPlayerUI();
                await player.loadTrack(player.stateManager.getCurrentTrackIndex());
            }
            if (!isCurrent()) return false;
            if (this.mobileNav?.getCurrentView?.() !== 'visualizer') this.mobileNav?.setView('player');
            return true;
        } catch (error) {
            if (!isCurrent() || error?.name === 'AbortError') return false;
            console.error('Open Music selection diagnostic:', JSON.stringify({
                code: error?.code || error?.name || 'unknown',
                reason: error?.diagnosticCode || error?.cause?.code || null,
                files: Array.from(files ?? [], file => ({
                    name: String(file?.name ?? ''),
                    size: Number.isSafeInteger(file?.size) ? file.size : null,
                    type: String(file?.type ?? '')
                }))
            }));
            const errorKey = getDsdPlaybackErrorKey(error) || {
                cueSelectionTooLarge: 'error.cueSelectionTooLarge',
                cueSelectionMixed: 'error.cueSelectionMixed',
                cueSelectionInvalid: 'error.cueSelectionInvalid',
                cueSelectionSourceAccessRequired: 'error.cueSelectionSourceAccessRequired'
            }[error?.code] || 'error.musicSelectionUnavailable';
            this.setError(errorKey, true);
            return false;
        } finally {
            finish();
        }
    }

    beginPlaybackFileSelection() {
        this.playbackSelectionAbortController?.abort();
        const controller = new AbortController();
        this.playbackSelectionAbortController = controller;
        return controller;
    }

    async expandArchivePlaybackFiles(files, signal, rememberArchiveNames) {
        if (this.audioManager?.isAndroid) {
            const { AndroidDocumentFile } = await import('./android/library-io.js');
            files = Array.from(files, file => file?.uri?.startsWith('content://') &&
                typeof file.slice !== 'function' && isArchivePlaybackInput(file)
                ? new AndroidDocumentFile({ ...file, mimeType: file.type })
                : file);
        }
        return expandArchivePlaybackSelection(files, {
            chooseEntries: async (choices, options) => {
                const { chooseArchivePlaybackEntries } = await import('./ui/audio-player/archive-playback-dialog.js');
                return chooseArchivePlaybackEntries(choices, { ...options, t: this.t.bind(this) });
            },
            readFileBytes: (path, size) => window.electronAPI.readFileBytes(path, size),
            reportError: key => this.setError(key, true),
            rememberArchiveNames,
            signal
        });
    }

    /**
     * Initialize music library button and Electron menu events.
     */
    initOpenLibraryButton() {
        this.effectPipelineButton = document.getElementById('effectPipelineButton');
        this.browserButton = document.getElementById('browserButton');
        if (this.browserButton && getBrowserAPI()) {
            this.browserButton.hidden = false;
            this.browserButton.addEventListener('click', () => this.showBrowserView());
        }
        this.openLibraryButton = document.getElementById('openLibraryButton');
        this.visualizerButton = document.getElementById('visualizerButton');
        this.visualizerButton?.addEventListener('click', () => this.showVisualizerView());
        this.effectPipelineButton?.addEventListener('click', (event) => {
            if (!document.body.classList.contains('view-library') && !document.body.classList.contains('view-visualizer') && !document.body.classList.contains('view-browser')) return;
            this.showEffectPipelineView({
                returnFocus: event.currentTarget
            });
        });
        this.openLibraryButton?.addEventListener('click', (event) => {
            if (document.body.classList.contains('view-library')) return;
            this.showLibraryView({
                focusSearch: false,
                returnFocus: event.currentTarget
            });
        });

        if (window.electronAPI?.onIPC) {
            window.electronAPI.onIPC('open-library-view', () => this.showLibraryView());
            window.electronAPI.onIPC('open-effect-pipeline-view', () => this.showEffectPipelineView());
            window.electronAPI.onIPC('start-onboarding-tour', () => this.startOnboardingTour());
            window.electronAPI.onIPC('open-visualizer-view', () => this.showVisualizerView());
            window.electronAPI.onIPC('add-music-folder', async () => {
                try {
                    await this.showLibraryView({ focusSearch: false });
                    await this.libraryManager?.addFolder();
                    this.libraryView?.render();
                } catch (error) {
                    console.error('Failed to add a Music Library folder:', error);
                    this.setError('library.error.actionFailed', true);
                }
            });
            window.electronAPI.onIPC('rescan-library', async () => {
                try {
                    await this.ensureLibraryManager();
                    await this.libraryManager?.scanFolders();
                } catch (error) {
                    console.error('Failed to scan Music Library folders:', error);
                    this.setError('library.error.actionFailed', true);
                }
            });
        }
        window.electronAPI?.onExitMiniPlayer?.(() => this.setMiniPlayerMode(false));
        window.electronAPI?.onToggleMiniPlayer?.(() => this.toggleMiniPlayer());
        this.updateViewSwitchButtons();
    }

    initLibraryRecovery() {
        const api = this.libraryRecoveryApi;
        if (!api) {
            this.libraryRecoveryState = {
                apiVersion: 1,
                status: 'available',
                available: true,
                canReset: false
            };
            this.libraryRecoveryReadyPromise = Promise.resolve(this.libraryRecoveryState);
            return this.libraryRecoveryReadyPromise;
        }

        if (!this.libraryRecoveryUnsubscribe && typeof api.onStateChange === 'function') {
            this.libraryRecoveryUnsubscribe = api.onStateChange(state => {
                this.libraryRecoveryStateRevision += 1;
                this.queueLibraryRecoveryState(state);
            });
        }
        this.libraryRecoveryReadyPromise = Promise.resolve(this.libraryRecoveryState);
        return this.libraryRecoveryReadyPromise;
    }

    ensureLibraryRecoveryReady() {
        const api = this.libraryRecoveryApi;
        if (!api || this.libraryRecoveryState?.status !== 'initializing') {
            return Promise.resolve(this.libraryRecoveryState);
        }
        if (!this.libraryRecoveryInitializationPromise) {
            const initialize = typeof api.initialize === 'function'
                ? () => api.initialize()
                : () => api.getState?.();
            this.libraryRecoveryInitializationPromise = Promise.resolve()
                .then(initialize)
                .then(state => state ? this.queueLibraryRecoveryState(state) : this.libraryRecoveryState)
                .catch(error => {
                    console.error('Failed to start the Music Library:', error);
                    return this.libraryRecoveryState;
                });
        }
        return this.libraryRecoveryInitializationPromise;
    }

    async ensureWebLibraryRecoveryController() {
        if (this.libraryRecoveryApi || window.electronAPI) return this.libraryRecoveryApi;
        const { createWebCatalogRecoveryController } = await import(
            './library/repository/catalog-client-factory.js'
        );
        const api = createWebCatalogRecoveryController();
        this.libraryRecoveryApi = api;
        if (typeof api.onStateChange === 'function') {
            this.libraryRecoveryUnsubscribe = api.onStateChange(state => {
                this.libraryRecoveryStateRevision += 1;
                this.queueLibraryRecoveryState(state);
            });
        }
        return api;
    }

    deferLibraryStartupView(initialView) {
        this.libraryDeferredStartupOptions = {
            focusSearch: false,
            initialView: normalizeMusicLibraryStartupView(initialView)
        };
    }

    queueLibraryRecoveryState(state) {
        this.libraryRecoveryStateQueue = this.libraryRecoveryStateQueue
            .then(() => this.applyLibraryRecoveryState(state, { insideRecoveryQueue: true }))
            .catch(error => {
                console.error('Failed to apply Music Library availability:', error);
            });
        return this.libraryRecoveryStateQueue.then(() => this.libraryRecoveryState);
    }

    async applyLibraryRecoveryState(state, context = {}) {
        const normalized = this.normalizeLibraryRecoveryState(state);
        if (!normalized) return this.libraryRecoveryState;
        const previous = this.libraryRecoveryState;
        this.libraryRecoveryState = normalized;
        this.renderLibraryRecoveryShell();

        if (!normalized.available) {
            const wasLibraryVisible = document.body?.classList?.contains('view-library') &&
                !this.libraryDeferredStartupOptions;
            if (previous?.available || this.libraryManager || this.libraryView) {
                await this.disposeLibraryManager({ destroyView: true });
            }
            if (wasLibraryVisible) this.showLibraryRecoveryShell();
            return normalized;
        }

        this.hideLibraryRecoveryShell();
        if (this.libraryDeferredStartupOptions) {
            const options = this.libraryDeferredStartupOptions;
            await this.showLibraryView(
                { ...options, skipRecoveryWait: true },
                { insideRecoveryQueue: context.insideRecoveryQueue === true }
            );
        } else if (document.body?.classList?.contains('view-library') && !this.libraryView) {
            const ensureOptions = { skipRecoveryWait: true };
            if (context.insideRecoveryQueue === true) ensureOptions.insideRecoveryQueue = true;
            await this.ensureLibraryManager(ensureOptions);
            if (this.libraryView) this.libraryView.show({ focusSearch: false });
        }
        return normalized;
    }

    normalizeLibraryRecoveryState(state) {
        const status = state?.status;
        if (state?.apiVersion !== 1 || !['initializing', 'available', 'unavailable', 'resetting'].includes(status)) {
            console.error('Ignored an invalid Music Library availability response.');
            return null;
        }
        return {
            apiVersion: 1,
            status,
            available: status === 'available' && state.available === true,
            canReset: status === 'unavailable' && state.canReset === true
        };
    }

    ensureLibraryRecoveryShell() {
        if (this.libraryRecoveryRoot || typeof document?.createElement !== 'function') {
            return this.libraryRecoveryRoot;
        }
        const root = document.createElement('section');
        root.className = 'library-recovery-shell';
        root.hidden = true;
        root.setAttribute('role', 'status');
        root.setAttribute('aria-live', 'polite');

        const panel = document.createElement('div');
        panel.className = 'library-recovery-panel';
        const title = document.createElement('h2');
        title.className = 'library-recovery-title';
        const message = document.createElement('p');
        message.className = 'library-recovery-message';
        const resetButton = document.createElement('button');
        resetButton.type = 'button';
        resetButton.className = 'library-button library-recovery-reset';
        resetButton.addEventListener('click', () => void this.resetLibraryCatalog());
        panel.append(title, message, resetButton);
        root.append(panel);

        const mainContainer = document.querySelector?.('.main-container');
        mainContainer?.parentNode?.insertBefore?.(root, mainContainer.nextSibling);
        this.libraryRecoveryRoot = root;
        this.libraryRecoveryTitle = title;
        this.libraryRecoveryMessage = message;
        this.libraryRecoveryResetButton = resetButton;
        this.renderLibraryRecoveryShell();
        return root;
    }

    renderLibraryRecoveryShell() {
        if (!this.libraryRecoveryRoot) return;
        const status = this.libraryRecoveryState?.status || 'initializing';
        const titleKey = `library.recovery.${status}.title`;
        const messageKey = `library.recovery.${status}.message`;
        this.libraryRecoveryTitle.textContent = this.t?.(titleKey) || titleKey;
        this.libraryRecoveryMessage.textContent = this.t?.(messageKey) || messageKey;
        this.libraryRecoveryResetButton.textContent = this.t?.('library.recovery.action.reset') || 'Reset Library';
        this.libraryRecoveryResetButton.hidden = !this.libraryRecoveryState?.canReset;
        this.libraryRecoveryResetButton.disabled = !this.libraryRecoveryState?.canReset;
    }

    showLibraryRecoveryShell() {
        // The shell is displayed without loading the library feature modules, so the
        // stylesheet they normally pull in has to be requested here as well.
        loadStylesheet(LIBRARY_STYLESHEET);
        const root = this.ensureLibraryRecoveryShell();
        if (!root) return false;
        this.renderLibraryRecoveryShell();
        root.hidden = false;
        if (this.libraryView?.root) this.libraryView.root.hidden = true;
        document.body?.classList?.add('view-library');
        this.updateViewSwitchButtons('library');
        this.mobileNav?.setView?.('library', { fromLibraryView: true });
        return true;
    }

    hideLibraryRecoveryShell() {
        if (this.libraryRecoveryRoot) this.libraryRecoveryRoot.hidden = true;
        if (this.libraryView?.root) this.libraryView.root.hidden = false;
    }

    async resetLibraryCatalog() {
        if (!this.libraryRecoveryState?.canReset || typeof this.libraryRecoveryApi?.resetCatalog !== 'function') {
            return false;
        }
        const confirmation = this.t?.('library.recovery.confirm.reset') ||
            'Reset the saved Music Library catalog? Your audio files and other settings will not be changed.';
        if (typeof window.confirm !== 'function' || !window.confirm(confirmation)) return false;
        this.libraryRecoveryResetButton.disabled = true;
        try {
            const result = await this.libraryRecoveryApi.resetCatalog({ confirmed: true });
            if (result?.state) await this.queueLibraryRecoveryState(result.state);
            return result?.recovered === true;
        } catch (error) {
            console.error('Failed to reset the Music Library catalog:', error);
            this.renderLibraryRecoveryShell();
            return false;
        } finally {
            if (this.libraryRecoveryResetButton) {
                this.libraryRecoveryResetButton.disabled = !this.libraryRecoveryState?.canReset;
            }
        }
    }

    async ensureLibraryManager(options = {}) {
        if (this.libraryManager && this.libraryView) {
            return this.libraryManager;
        }
        if (!options.skipRecoveryWait) await this.ensureLibraryRecoveryReady();
        if (!this.libraryRecoveryState?.available) return null;
        let attempt = this.libraryInitialization;
        if (!attempt) {
            attempt = { reportError: !options.silent };
            this.libraryInitialization = attempt;
            attempt.promise = (async () => {
                this.libraryFeatureModules = await loadLibraryFeatureModules();
                await this.ensureWebLibraryRecoveryController();
                const manager = this.createLibraryManager();
                this.libraryManager = manager;
                window.libraryManager = manager;
                await manager.init();
                if (!this.libraryRecoveryState?.available || this.libraryManager !== manager) {
                    await manager.close?.();
                    return null;
                }
                this.connectLibraryPlaybackBridge();
                this.libraryView = this.createLibraryView(manager);
                this.libraryView.mount();
                this.networkMusicView?.attachLibrary(this.libraryView);
                this.mobileNav?.attachLibraryView?.();
                this.registerLibraryLifecycleCleanup();
                return this.libraryManager;
            })().catch(async error => {
                this.libraryInitialization = null;
                console.error('Failed to initialize the Music Library:', error);
                if (typeof this.libraryRecoveryApi?.reportOpenFailure === 'function') {
                    this.libraryRecoveryApi.reportOpenFailure(error);
                    if (!options.insideRecoveryQueue) await this.libraryRecoveryStateQueue;
                } else {
                    if (attempt.reportError) this.setError('library.error.actionFailed', true);
                    await this.disposeLibraryManager({ destroyView: true });
                }
                return null;
            });
        } else if (!options.silent) {
            attempt.reportError = true;
        }
        return attempt.promise;
    }

    createLibraryManager() {
        return new this.libraryFeatureModules.LibraryManager({ uiManager: this });
    }

    async initializeNetworkMusic() {
        if (this.networkMusic) return;
        try {
            const [{ NetworkMusicController }, { NetworkMusicView }] = await Promise.all([
                import('./network-music/controller.js'), import('./network-music/view.js')
            ]);
            const api = window.electronAPI?.networkMusicGetState ? window.electronAPI
                : isAndroidHost() ? new (await import('./android/network-music-transport.js')).AndroidNetworkMusicTransport()
                : isIOSHost() ? new (await import('./ios/network-music-transport.js')).IOSNetworkMusicTransport()
                : new (await import('./network-music/pwa-transport.js')).PwaNetworkMusicTransport();
            this.networkMusic = new NetworkMusicController({ api, uiManager: this });
            this.networkMusicView = new NetworkMusicView({ controller: this.networkMusic, uiManager: this });
            this.networkMusicView.mount();
            if (this.libraryView) this.networkMusicView.attachLibrary(this.libraryView);
            window.addEventListener('pagehide', () => {
                this.networkMusicView.dispose();
                this.networkMusic.dispose();
            }, { once: true });
            await this.networkMusic.initialize();
        } catch (error) {
            console.warn('Network music could not be initialized:', error);
        }
    }

    createLibraryView(manager) {
        return new this.libraryFeatureModules.LibraryView({ manager, uiManager: this });
    }

    connectLibraryPlaybackBridge() {
        const service = this.libraryManager?.bulkOperationService;
        if (!service || this.libraryPlaybackBridge) return this.libraryPlaybackBridge;
        const sequenceClient = typeof service.readSequencePage === 'function'
            ? service
            : this.libraryManager.client;
        this.libraryPlaybackBridge = new this.libraryFeatureModules.CatalogPlaybackBridge({
            uiManager: this,
            service,
            sequenceClient,
            sessionClient: this.libraryManager.client,
            runtime: this.libraryManager.runtime,
            requestFolderAccess: (...args) => this.libraryManager?.requestFolderAccess(...args)
        });
        this.libraryManager.bulkOperationService = this.libraryPlaybackBridge;
        if (this.audioPlayer) this.audioPlayer.libraryOperationService = this.libraryPlaybackBridge;
        return this.libraryPlaybackBridge;
    }

    registerLibraryLifecycleCleanup() {
        if (this.libraryLifecycleCloseHandler) return;
        this.libraryLifecycleCloseHandler = () => {
            void this.disposeLibraryManager();
        };
        window.addEventListener?.('pagehide', this.libraryLifecycleCloseHandler, { once: true });
    }

    async disposeLibraryManager(options = {}) {
        const manager = this.libraryManager;
        const view = this.libraryView;
        const loudnessTask = view?.finishLoudnessAction?.();
        this.libraryPlaybackBridge?.close?.();
        this.libraryPlaybackBridge = null;
        this.libraryManager = null;
        this.libraryView = null;
        this.libraryInitialization = null;
        if (window.libraryManager === manager) window.libraryManager = null;
        if (options.destroyView && view) {
            view.hide?.({ restoreFocus: false, destroy: true });
            for (const unsubscribe of view.unsubscribe || []) unsubscribe?.();
            view.unsubscribe = [];
            view.handleGlobalLibraryKeyDown = () => {};
            view.handleMobilePopState = () => {};
            view.root?.remove?.();
        }
        if (loudnessTask) await loudnessTask;
        await manager?.close?.();
    }

    async showLibraryView(options = {}, context = {}) {
        this.browserView?.hide();
        this.cancelPendingVisualizerOpen();
        if ((this.miniPlayerMode || this.miniPlayerTargetMode) && !await this.setMiniPlayerMode(false)) return false;
        const ensureOptions = { skipRecoveryWait: options.skipRecoveryWait === true };
        if (context.insideRecoveryQueue === true) ensureOptions.insideRecoveryQueue = true;
        await this.ensureLibraryManager(ensureOptions);
        if (options.isCurrentRequest?.() === false) {
            return false;
        }
        this.visualizerView?.hide();
        if (!this.libraryView) {
            if (options.initialView !== undefined) {
                const deferredOptions = { ...options, isCurrentRequest: undefined };
                delete deferredOptions.skipRecoveryWait;
                this.libraryDeferredStartupOptions = deferredOptions;
            }
            if (this.libraryRecoveryState?.available) {
                this.showEffectPipelineView({ restoreFocus: false });
                return false;
            }
            if (options.initialView !== undefined) {
                this.showEffectPipelineView({ restoreFocus: false });
                return false;
            }
            return this.showLibraryRecoveryShell();
        }
        this.hideLibraryRecoveryShell();
        const focusSearch = options.focusSearch ?? !this.layoutMode?.isMobile;
        const showOptions = {
            focusSearch,
            returnFocus: options.returnFocus || options.opener
        };
        if (options.initialView !== undefined) {
            showOptions.initialView = options.initialView;
        }
        const rendered = this.libraryView.show(showOptions);
        if (options.initialView !== undefined) this.libraryDeferredStartupOptions = null;
        this.updateViewSwitchButtons('library');
        this.mobileNav?.setView?.('library', { fromLibraryView: true });
        await rendered;
        return true;
    }

    async showLibraryTrack(trackId, options = {}) {
        await this.showLibraryView({
            focusSearch: false,
            returnFocus: options.returnFocus
        });
        return this.libraryView?.showTrack?.(trackId, options) || false;
    }

    hideLibraryView(options = {}) {
        const fallbackFocus = options.returnFocus ||
            (this.layoutMode?.isMobile ? this.mobileNav?.getViewButton?.('library') : this.effectPipelineButton) ||
            this.effectPipelineButton ||
            this.openLibraryButton ||
            this.mobileNav?.getViewButton?.('library');
        this.libraryView?.hide({
            restoreFocus: options.restoreFocus,
            returnFocus: options.returnFocus,
            fallbackFocus
        });
        this.hideLibraryRecoveryShell();
        document.body?.classList?.remove('view-library');
    }

    async startOnboardingTour() {
        await this.localizationReady;
        if (await this.showEffectPipelineView() !== true) return false;
        this.onboardingTour.start();
        return true;
    }

    showEffectPipelineView(options = {}) {
        this.cancelPendingVisualizerOpen();
        if (this.miniPlayerMode || this.miniPlayerTargetMode) {
            return this.setMiniPlayerMode(false).then(restored =>
                restored ? this.showEffectPipelineView(options) : false);
        }
        if (document.body.classList.contains('view-library') && this.libraryView?.hasActiveDialog?.()) {
            return false;
        }
        this.visualizerView?.hide();
        this.hideLibraryView({
            ...options,
            returnFocus: options.returnFocus || options.opener
        });
        this.mobileNav?.setView?.('effects', { fromLibraryView: true });
        this.browserView?.hide();
        this.updateViewSwitchButtons('effects');
        return true;
    }

    cancelPendingVisualizerOpen() {
        this.visualizerOpenRevision = (this.visualizerOpenRevision || 0) + 1;
    }

    async showVisualizerView() {
        this.cancelPendingVisualizerOpen();
        const revision = this.visualizerOpenRevision;
        if (this.isDoubleBlindActive()) {
            this.showTransientMessage('visualizer.dbtUnavailable');
            return false;
        }
        if ((this.miniPlayerMode || this.miniPlayerTargetMode) && !await this.setMiniPlayerMode(false)) return false;
        if (document.body.classList.contains('view-library') && this.libraryView?.hasActiveDialog?.()) return false;
        await this.ensureVisualizerView();
        if (revision !== this.visualizerOpenRevision || this.isDoubleBlindActive()) return false;
        this.visualizerView.previousMobileView = this.mobileNav?.getCurrentView() || 'player';
        this.hideLibraryView({ restoreFocus: false });
        this.visualizerView.show();
        this.browserView?.hide();
        this.updateViewSwitchButtons('visualizer');
        this.mobileNav?.applyViewState('visualizer', { fromLibraryView: true });
        this.visualizerView.updateVisibility();
        return true;
    }

    async ensureVisualizerView() {
        if (!this.visualizerView) {
            this.visualizerModulePromise ||= import('./visualizer/visualizer-view.js');
            const { VisualizerView } = await this.visualizerModulePromise;
            this.visualizerView ||= new VisualizerView(this);
        }
        await this.visualizerView.initialized;
    }

    // Electron clean feed: the main process shows it only while no Double Blind Test
    // could reveal track details.
    reportVisualizerFeedAllowed() {
        const api = window.electronAPI;
        if (typeof api?.setVisualizerFeedAllowed !== 'function') return;
        this.stopVisualizerFeedState ||= api.onVisualizerFeedState(state => this.applyVisualizerFeedState(state));
        const allowed = !this.isDoubleBlindActive();
        if (allowed === this.visualizerFeedAllowed) return;
        this.visualizerFeedAllowed = allowed;
        api.setVisualizerFeedAllowed(allowed).then(state => this.applyVisualizerFeedState(state),
            error => console.warn('Unable to update the Visualizer clean feed:', error));
    }

    async applyVisualizerFeedState(state) {
        this.visualizerFeedState = state;
        try {
            if (state?.open) await this.ensureVisualizerView();
            this.visualizerView?.setFeedState(this.visualizerFeedState);
        } catch (error) {
            console.error('Visualizer clean feed could not be opened:', error);
        }
    }

    async openSharedVisualizer(encoded) {
        if (await this.showVisualizerView()) await this.visualizerView.importShared(encoded);
    }

    hideVisualizerView(options = {}) {
        this.cancelPendingVisualizerOpen();
        this.visualizerView?.hide(options);
        this.updateViewSwitchButtons('effects');
    }

    showBrowserView() {
        if (!getBrowserAPI()) return Promise.resolve(false);
        if (this.browserView?.closing) return Promise.resolve(false);
        if (this.libraryView?.hasActiveDialog?.()) return Promise.resolve(false);
        this.browserView ||= new BrowserView(this);
        // Start acquisition on the click stack, including a return from local playback.
        const capture = this.browserView.input?.select();
        const show = async () => {
            if ((this.miniPlayerMode || this.miniPlayerTargetMode) && !await this.setMiniPlayerMode(false)) return false;
            this.cancelPendingVisualizerOpen();
            this.visualizerView?.hide();
            this.hideLibraryView({ restoreFocus: false });
            this.updateViewSwitchButtons('browser');
            await this.browserView.show(capture);
            return true;
        };
        return show();
    }

    updateViewSwitchButtons(view = document.body?.classList.contains('view-browser') ? 'browser' : document.body?.classList.contains('view-visualizer') ? 'visualizer' : document.body?.classList.contains('view-library') ? 'library' : 'effects') {
        document.body?.classList?.toggle('view-browser', view === 'browser');
        document.body?.classList?.toggle('view-visualizer', view === 'visualizer');
        if (view === 'visualizer') document.body?.classList?.remove('view-library', 'view-effects');
        const setButtonState = (button, active) => {
            if (!button) return;
            if (active) {
                button.classList?.add?.('active');
            } else {
                button.classList?.remove?.('active');
            }
            button.setAttribute?.('aria-pressed', active ? 'true' : 'false');
        };
        setButtonState(this.effectPipelineButton, view === 'effects');
        setButtonState(this.openLibraryButton, view === 'library');
        setButtonState(this.browserButton, view === 'browser');
        setButtonState(this.visualizerButton, view === 'visualizer');
        if (this.visualizerButton) this.visualizerButton.disabled = this.isDoubleBlindActive();
    }

    async toggleLibraryView(options = {}) {
        if (document.body.classList.contains('view-library')) {
            return this.showEffectPipelineView(options);
        }
        return this.showLibraryView(options);
    }

    // Analyzer output is only drawn inside the Effect Pipeline, so analyzer DSP
    // is suppressed while the Music Library, the mobile Player tab, or a
    // Double Blind Test replaces the pipeline. Body classes change from many
    // places, so they are observed instead of hooked at each call site.
    initEffectPipelineVisibilityTracking() {
        const body = document.body;
        if (body && typeof MutationObserver === 'function') {
            this.effectPipelineVisibilityObserver = new MutationObserver(() => this.updateEffectPipelineVisibility());
            this.effectPipelineVisibilityObserver.observe(body, { attributes: true, attributeFilter: ['class'] });
        }
        this.updateEffectPipelineVisibility();
    }

    isEffectPipelineHidden() {
        const classList = document.body?.classList;
        return Boolean(classList?.contains('view-library') ||
            classList?.contains('view-browser') ||
            classList?.contains('view-visualizer') ||
            (classList?.contains('layout-mobile') && classList?.contains('view-player')) ||
            this.isDoubleBlindActive());
    }

    updateEffectPipelineVisibility() {
        if (this.isDoubleBlindActive() && document.body?.classList.contains('view-visualizer')) this.hideVisualizerView();
        const mobileVisualizer = this.mobileNav?.getViewButton?.('visualizer');
        if (mobileVisualizer) mobileVisualizer.disabled = this.isDoubleBlindActive();
        if (this.visualizerButton) this.visualizerButton.disabled = this.isDoubleBlindActive();
        this.visualizerView?.updateVisibility();
        this.reportVisualizerFeedAllowed();
        const hidden = this.isEffectPipelineHidden();
        if (hidden === this.effectPipelineHidden) return;
        this.effectPipelineHidden = hidden;
        this.audioManager?.powerPolicyController?.setDspUiSuppressed?.('effect-pipeline-hidden', hidden);
    }

    /**
     * Get current preset data for export
     * Delegates to PipelineManager
     * @returns {Object} Current preset data
     */
    getCurrentPresetData() {
        return this.pipelineManager.getCurrentPresetData();
    }

    preserveAudioPlayerLayoutForReplacement() {
        this.releaseAudioPlayerLayoutPlaceholder();

        const container = this.audioPlayer?.ui?.container;
        const parent = container?.parentNode;
        if (!container || !parent || typeof document === 'undefined' || typeof document.createElement !== 'function') {
            return;
        }

        const placeholder = document.createElement('div');
        placeholder.className = 'audio-player-layout-placeholder';
        placeholder.setAttribute?.('aria-hidden', 'true');
        placeholder.style.visibility = 'hidden';
        placeholder.style.pointerEvents = 'none';
        placeholder.style.boxSizing = 'border-box';
        placeholder.style.width = '100%';

        const rect = container.getBoundingClientRect?.();
        const height = Number.isFinite(rect?.height) && rect.height > 0
            ? rect.height
            : (Number.isFinite(container.offsetHeight) ? container.offsetHeight : 0);
        if (height > 0) {
            placeholder.style.height = `${height}px`;
        }

        const computedStyle = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
            ? window.getComputedStyle(container)
            : null;
        if (computedStyle) {
            placeholder.style.marginTop = computedStyle.marginTop;
            placeholder.style.marginRight = computedStyle.marginRight;
            placeholder.style.marginBottom = computedStyle.marginBottom;
            placeholder.style.marginLeft = computedStyle.marginLeft;
        } else {
            placeholder.style.margin = container.style?.margin || '0 0 20px 0';
        }

        if (typeof parent.insertBefore === 'function') {
            parent.insertBefore(placeholder, container);
        } else {
            parent.appendChild?.(placeholder);
        }

        this.audioPlayerLayoutPlaceholder = placeholder;
        this.audioPlayerLayoutPlaceholderTimer = setTimeout(() => {
            this.releaseAudioPlayerLayoutPlaceholder();
        }, 5000);
    }

    releaseAudioPlayerLayoutPlaceholder() {
        if (this.audioPlayerLayoutPlaceholderTimer !== null) {
            clearTimeout(this.audioPlayerLayoutPlaceholderTimer);
            this.audioPlayerLayoutPlaceholderTimer = null;
        }
        const placeholder = this.audioPlayerLayoutPlaceholder;
        this.audioPlayerLayoutPlaceholder = null;
        placeholder?.parentNode?.removeChild?.(placeholder);
    }

    async setOpenHomeRemoteControlEnabled(enabled) {
        this.openHomeRemoteControlEnabled = enabled === true;
        return this.updateOpenHomeRendererPlayer();
    }

    isNetworkPlayerRequired() {
        return this.openHomeRemoteControlEnabled || this.upnpAvRemoteControlEnabled ||
            this.airPlayReceiverEnabled || this.openHomeLocalControlEnabled;
    }

    async setUpnpAvRemoteControlEnabled(enabled) {
        this.upnpAvRemoteControlEnabled = enabled === true;
        return this.updateOpenHomeRendererPlayer();
    }

    async setAirPlayReceiverEnabled(enabled) {
        this.airPlayReceiverEnabled = enabled === true;
        return this.updateOpenHomeRendererPlayer();
    }

    async updateOpenHomeRendererPlayer() {
        if (this.isNetworkPlayerRequired()) {
            const bridge = window.electronAPI?.openHomeV1 ?? window.effetuneAndroidOpenHome ?? window.effetuneIOSOpenHome;
            if (!this.openHomeRemoteRuntimeReady || (!bridge && !window.electronAPI?.airPlayV1)) {
                return this.audioPlayer;
            }
            const player = await this.createAudioPlayer([], false);
            this.openHomeRendererPlayer = player;
            if (!this.isNetworkPlayerRequired()) {
                return this.updateOpenHomeRendererPlayer();
            }
            player.activateOpenHomePlaybackAdapter?.();
            return player;
        }

        const retainedPlayer = this.openHomeRendererPlayer;
        this.openHomeRendererPlayer = null;
        if (retainedPlayer && retainedPlayer === this.audioPlayer && !retainedPlayer.ui?.container) {
            retainedPlayer.close({ force: true });
        }
        return this.audioPlayer;
    }

    async setOpenHomeRemoteRuntimeReady() {
        this.openHomeRemoteRuntimeReady = true;
        const observers = [
            { bridge: window.electronAPI?.openHomeV1 ?? window.effetuneAndroidOpenHome ?? window.effetuneIOSOpenHome, key: 'openHomeStatusUnsubscribe', apply: status => {
                if (isAndroidHost() || isIOSHost()) this.openHomeRemoteControlEnabled = status?.enabled === true;
                this.openHomeLocalControlEnabled = status?.localControlEnabled === true;
                this.upnpAvRemoteControlEnabled = status?.upnpAvEnabled === true;
            } },
            { bridge: window.electronAPI?.airPlayV1, key: 'airPlayStatusUnsubscribe', apply: status => {
                this.airPlayReceiverEnabled = status?.enabled === true;
            } }
        ];
        for (const { bridge, key, apply } of observers) {
            if (!bridge?.getStatus || this[key]) continue;
            let statusRevision = 0;
            const applyStatus = status => {
                statusRevision += 1;
                apply(status);
                return this.updateOpenHomeRendererPlayer();
            };
            this[key] = bridge.onStatus?.(async status => {
                try {
                    // contextBridge copies callback results; the player must stay in the renderer.
                    await applyStatus(status);
                } catch (error) {
                    console.warn('Network playback control could not be updated:', error);
                }
            });
            const revision = statusRevision;
            try {
                const status = await bridge.getStatus();
                if (revision === statusRevision) await applyStatus(status);
            } catch (error) {
                console.warn('Network playback control status could not be read:', error);
            }
            window.addEventListener?.('pagehide', () => this[key]?.(), { once: true });
        }
        return this.updateOpenHomeRendererPlayer();
    }

    shouldRetainAudioPlayerForOpenHome(player) {
        return this.isNetworkPlayerRequired() &&
            player === this.audioPlayer &&
            player === this.openHomeRendererPlayer;
    }

    /**
     * Create audio player for music file playback
     * @param {string[]} filePaths - Array of file paths to load
     * @param {boolean} replaceExisting - Whether to replace existing player or add to it
     */
    invalidatePlaybackSessionRestore() {
        this.playbackSessionRestoreInvalidated = true;
    }

    async getPlaybackSessionStore() {
        if (this.playbackSessionStore) return this.playbackSessionStore;
        const { PlaybackSessionStore } = await import('./ui/audio-player/playback-session.js');
        return this.playbackSessionStore ??= new PlaybackSessionStore({
            getBridge: async () => await this.ensureLibraryManager({ silent: true }) && this.libraryPlaybackBridge,
            writeMarker: writePlaybackSessionMarker
        });
    }

    async restorePlaybackSession() {
        const isCurrent = () => !this.playbackSessionRestoreInvalidated &&
            !this.audioPlayer?.playbackManager?.sequence?.itemCount;
        if (!isCurrent() || !await readPlaybackSessionMarker() || !isCurrent()) return;
        const store = await this.getPlaybackSessionStore();
        const session = await store.load();
        if (!isCurrent() || session === undefined) return;
        if (!session?.count) {
            const removed = await store.remove({ onlyIfUnscheduled: true, markerOnly: !session, isCurrent });
            if (session && removed && isCurrent()) {
                this.showTransientMessage('status.playbackSessionNotRestored');
            }
            return;
        }
        const player = this.audioPlayer ?? await this.createAudioPlayer([], false);
        await player.stateRestored;
        if (!isCurrent() || player !== this.audioPlayer) return;
        player.playbackManager.installPlaybackSession(session);
        if (!player.ui.container) player.ui.createPlayerUI();
        const count = session.itemCount - session.count;
        if (count > 0) this.showTransientMessage('status.playbackSessionPartiallyRestored', false, { count });
    }

    async createAudioPlayer(filePaths, replaceExisting = false, { beforeLoad, waitForLoad = false } = {}) {
        if (!filePaths?.length) return this._createAudioPlayer(filePaths, replaceExisting);
        const { finish, rememberArchiveNames } = beginPlaybackSelectionDiagnostics(filePaths);
        let loading;
        const loadFiles = (player, selection) => {
            beforeLoad?.();
            loading = player.loadFiles(selection, false);
        };
        try {
            const player = await this._createAudioPlayer(filePaths, replaceExisting, loadFiles, rememberArchiveNames);
            if (waitForLoad && loading) await loading;
            return player;
        } finally {
            // The caller can use the player immediately while its file selection is still being prepared.
            if (loading && !waitForLoad) void Promise.resolve(loading).finally(finish);
            else finish();
        }
    }

    async _createAudioPlayer(filePaths, replaceExisting, loadFiles, rememberArchiveNames) {
        const controller = filePaths?.length ? this.beginPlaybackFileSelection() : null;
        if (filePaths?.length && this.networkMusic && this.networkMusic.selectedPlayerId !== 'local') {
            await this.networkMusic.playFiles(filePaths);
            return this.audioPlayer;
        }
        const targetGeneration = this.networkMusic?.playerGeneration ?? 0;
        if (controller) {
            this.invalidatePlaybackSessionRestore();
            if (Array.from(filePaths).some(isArchivePlaybackInput)) {
                filePaths = await this.expandArchivePlaybackFiles(filePaths, controller.signal, rememberArchiveNames);
                if (!filePaths.length || controller.signal.aborted || targetGeneration !== (this.networkMusic?.playerGeneration ?? 0)) {
                    return this.audioPlayer ?? null;
                }
            }
        }
        // If we already have an audio player and we're not replacing it,
        // just load the new files into the existing player
        if (this.audioPlayer && !replaceExisting) {
            // Load files into existing player
            loadFiles?.(this.audioPlayer, filePaths);
            return this.audioPlayer;
        }

        // Close existing player if any
        if (this.audioPlayer) {
            this.preserveAudioPlayerLayoutForReplacement();
            this.audioPlayer.close({ force: true });
        }

        // Load the player only when playback or remote control actually needs it.
        const [AudioPlayer, playbackSession] = await Promise.all([
            loadAudioPlayerClass(),
            this.audioManager.isAndroid ? null : this.getPlaybackSessionStore()
        ]);
        if (controller?.signal.aborted) return this.audioPlayer ?? null;
        if (filePaths?.length && targetGeneration !== (this.networkMusic?.playerGeneration ?? 0)) return null;
        if (this.audioPlayer && !replaceExisting) {
            loadFiles?.(this.audioPlayer, filePaths);
            return this.audioPlayer;
        }
        this.audioPlayer = new AudioPlayer(this.audioManager, { playbackSession });
        if (this.isNetworkPlayerRequired() && this.openHomeRemoteRuntimeReady) {
            this.audioPlayer.activateOpenHomePlaybackAdapter?.();
            this.openHomeRendererPlayer = this.audioPlayer;
        }
        if (this.libraryPlaybackBridge) {
            this.audioPlayer.libraryOperationService = this.libraryPlaybackBridge;
        }
        this.mobileNav?.attachPlayerState();

        loadFiles?.(this.audioPlayer, filePaths);

        return this.audioPlayer;
    }

    getPlaybackTarget() {
        return this.audioPlayer?.ui?.audioPlayer ?? this.audioPlayer;
    }

    /**
     * Load a preset into the pipeline
     * Delegates to PipelineManager
     * @param {Object} preset The preset to load
     */
    loadPreset(preset) {
        if (!preset) {
            this.setError('error.invalidPresetData', true);
            return;
        }

        try {
            // Handle different preset formats
            if (preset.pipeline && Array.isArray(preset.pipeline)) {
                // New format with pipeline array
                // Convert to the format expected by PipelineManager (short format)
                const pipelineManagerPreset = convertPresetToShortFormat(preset);

                // Load the preset directly without affecting localStorage
                this.pipelineManager.loadPreset(pipelineManagerPreset);

            } else if (preset.plugins && Array.isArray(preset.plugins)) {
                // Old format with plugins array - can be passed directly
                const presetName = preset.name || 'Imported Preset';

                // Ensure the preset has a name
                const pipelineManagerPreset = {
                    ...preset,
                    name: presetName
                };

                // Load the preset directly without affecting localStorage
                this.pipelineManager.loadPreset(pipelineManagerPreset);

            } else {
                this.setError('error.invalidPresetFormat', true);
            }
        } catch (error) {
            console.error('Failed to load preset:', error);
            this.setError('error.failedToLoadPreset', true);
        }
    }

    /**
     * Initialize clipboard buttons (cut, copy, paste)
     */
    initClipboardButtons() {
        if (this.cutButton) {
            this.cutButton.addEventListener('click', (e) => {
                // Stop event propagation to prevent pipeline click handler from clearing selection
                e.stopPropagation();
                
                this.pipelineManager.clipboardManager.cutSelectedPlugins();
            });
        }
        
        if (this.copyButton) {
            this.copyButton.addEventListener('click', (e) => {
                // Stop event propagation to prevent pipeline click handler from clearing selection
                e.stopPropagation();
                
                this.pipelineManager.clipboardManager.copySelectedPluginsToClipboard();
            });
        }
        
        if (this.pasteButton) {
            this.pasteButton.addEventListener('click', async (e) => {
                // Stop event propagation to prevent pipeline click handler from clearing selection
                e.stopPropagation();

                try {
                    const text = await readTextFromClipboard();
                    if (text) {
                        this.pipelineManager.clipboardManager.handlePaste(text);
                    }
                } catch (err) {
                    // Failed to read clipboard
                    this.setError('error.failedToReadClipboard', true);
                }
            });
        }
    }

    /**
     * Initialize undo/redo buttons
     */
    initHistoryButtons() {
        if (this.undoButton) {
            this.undoButton.addEventListener('click', (e) => {
                e.stopPropagation();
                this.pipelineManager.undo();
            });
        }

        if (this.redoButton) {
            this.redoButton.addEventListener('click', (e) => {
                e.stopPropagation();
                this.pipelineManager.redo();
            });
        }
    }

    /**
     * Disable the pipeline Undo, Redo, Cut, and Copy buttons when they have nothing to act on
     */
    updateEditButtons() {
        const history = this.pipelineManager?.historyManager;
        const noSelection = !this.pipelineManager?.core?.selectedPlugins?.size;
        if (this.undoButton) this.undoButton.disabled = !history?.canUndo;
        if (this.redoButton) this.redoButton.disabled = !history?.canRedo;
        if (this.cutButton) this.cutButton.disabled = noSelection;
        if (this.copyButton) this.copyButton.disabled = noSelection;
        this.updatePipelineMenuState();
    }

    /**
     * Initialize pipeline toggle buttons and menu
     */
    initPipelineToggleButtons() {
        if (this.pipelineToggleButton) {
            this.pipelineToggleButton.addEventListener('click', (e) => {
                e.stopPropagation();
                this.togglePipeline();
            });
        }

        if (this.pipelineMenuButton) {
            this.pipelineMenuButton.addEventListener('click', (e) => {
                e.stopPropagation();
                this.togglePipelineMenu();
            });
        }

        if (this.copyAToBButton) {
            this.copyAToBButton.addEventListener('click', (e) => {
                e.stopPropagation();
                this.copyAToB();
                this.hidePipelineMenu();
            });
        }

        if (this.copyBToAButton) {
            this.copyBToAButton.addEventListener('click', (e) => {
                e.stopPropagation();
                this.copyBToA();
                this.hidePipelineMenu();
            });
        }

        if (this.doubleBlindTestButton) {
            this.doubleBlindTestButton.addEventListener('click', async (e) => {
                e.stopPropagation();
                this.hidePipelineMenu();
                await this.startDoubleBlindTest();
            });
        }

        // Close menu when clicking outside
        document.addEventListener('click', (e) => {
            if (!this.pipelineMenu?.contains(e.target) && !this.pipelineMenuButton?.contains(e.target)) {
                this.hidePipelineMenu();
            }
        });
    }

    /**
     * Toggle between pipeline A and B
     */
    async togglePipeline() {
        if (this._pipelineSwitching) return;
        this._pipelineSwitching = true;
        try {
            await this.audioManager.togglePipelineWithTransition();
        } finally {
            this._pipelineSwitching = false;
        }
    }

    /**
     * Switch to a specific pipeline, letting the worklet output gate hide the change.
     * @param {string} pipeline - 'A' or 'B'
     */
    async switchPipelineWithTransition(pipeline) {
        if (this._pipelineSwitching || this.audioManager.currentPipeline === pipeline) return;
        this._pipelineSwitching = true;
        try {
            await this.audioManager.setCurrentPipelineWithTransition(pipeline);
        } finally {
            this._pipelineSwitching = false;
        }
    }

    /**
     * Copy pipeline A to B and switch to B
     */
    copyAToB() {
        this.audioManager.copyAToB();
        this.updatePipelineToggleButton();
        this.pipelineManager.updatePipelineUI();
    }

    /**
     * Copy pipeline B to A and switch to A
     */
    copyBToA() {
        this.audioManager.copyBToA();
        this.updatePipelineToggleButton();
        this.pipelineManager.updatePipelineUI();
    }

    /**
     * Update pipeline toggle button text
     */
    updatePipelineToggleButton() {
        if (this.pipelineToggleButton) {
            this.pipelineToggleButton.textContent = this.audioManager.currentPipeline;
        }
        this.updatePipelineMenuState();
    }

    /** Keep pipeline actions and the Electron blind test menu in sync. */
    updatePipelineMenuState() {
        const active = this.isDoubleBlindActive();
        if (this.copyAToBButton) {
            this.copyAToBButton.disabled = active || !Array.isArray(this.audioManager.pipelineA);
        }
        if (this.copyBToAButton) {
            this.copyBToAButton.disabled = active || !Array.isArray(this.audioManager.pipelineB);
        }
        const canStart = !active && hasDoubleBlindTestPipelines(this.audioManager);
        if (this.doubleBlindTestButton) this.doubleBlindTestButton.disabled = !canStart;
        if (this._doubleBlindMenuEnabled !== canStart) {
            this._doubleBlindMenuEnabled = canStart;
            this.refreshApplicationMenu();
        }
    }

    /**
     * Toggle pipeline menu visibility
     */
    togglePipelineMenu() {
        this.updatePipelineMenuState();
        if (this.pipelineMenu) {
            this.pipelineMenu.classList.toggle('show');
        }
    }

    /**
     * Hide pipeline menu
     */
    hidePipelineMenu() {
        if (this.pipelineMenu) {
            this.pipelineMenu.classList.remove('show');
        }
    }

    /**
     * Initialize keyboard shortcuts
     */
    initKeyboardShortcuts() {
        document.addEventListener('keydown', (e) => {
            if (isEditableShortcutTarget(e.target)) {
                return;
            }

            if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && String(e.key).toLowerCase() === 'l') {
                e.preventDefault();
                if (document.body.classList.contains('view-library') && this.libraryView?.hasActiveDialog?.()) {
                    return;
                }
                this.toggleLibraryView();
                return;
            }

            // Only handle pipeline shortcuts when no modifier keys are pressed
            if (this.networkMusic?.selectedPlayerId && this.networkMusic.selectedPlayerId !== 'local') return;
            if (e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) {
                return;
            }

            // Disable A/B/T pipeline switching while the Double Blind Test is open
            // so the listener cannot reveal or change the active pipeline.
            if (this.isDoubleBlindActive()) {
                return;
            }

            // Handle pipeline shortcuts (T, A, B keys)
            switch (e.key.toLowerCase()) {
                case 't':
                    e.preventDefault();
                    this.togglePipeline();
                    break;
                case 'a':
                    e.preventDefault();
                    this.switchPipelineWithTransition('A');
                    break;
                case 'b':
                    e.preventDefault();
                    if (this.audioManager.pipelineB === null) {
                        // Use togglePipeline if B doesn't exist (same as T key)
                        this.togglePipeline();
                    } else {
                        // Switch to B if it exists
                        this.switchPipelineWithTransition('B');
                    }
                    break;
            }
        });
    }
}

function isEditableShortcutTarget(target) {
    const tagName = target?.tagName?.toLowerCase?.() || '';
    return tagName === 'input' ||
        tagName === 'textarea' ||
        tagName === 'select' ||
        Boolean(target?.isContentEditable);
}
