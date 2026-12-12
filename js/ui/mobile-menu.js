import { pluginHostFormatsLabel } from '../native/plugin-host-formats.js';
import { isDpadControlVisible } from './dpad-navigation.js';

const MENU_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" draggable="false"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
const PROCESS_AUDIO_LABEL = 'Process Audio Files with Effects...';

export class MobileMenu {
    constructor(uiManager) {
        this.uiManager = uiManager;
        this.button = null;
        this.panel = null;
        this.backdrop = null;
        this.localizedActions = [];
        this.effectsActions = [];
        this.sharedSettingsElements = [];
        this.unsubscribe = this.uiManager.layoutMode?.onChange(() => this.sync()) || null;
        this.sync();
    }

    sync() {
        if (this.uiManager.layoutMode?.isMobile) {
            this.ensureElements();
            return;
        }
        this.removeElements();
    }

    ensureElements() {
        if (!this.button) {
            this.button = document.createElement('button');
            this.button.type = 'button';
            this.button.className = 'header-button mobile-menu-button';
            const menuLabel = this.translate('menu.settings', 'Menu');
            this.button.title = menuLabel;
            this.button.setAttribute('aria-label', menuLabel);
            this.button.innerHTML = MENU_ICON;
            this.button.addEventListener('click', event => this.toggle(event.detail === 0));
            const titleContainer = document.querySelector('.title-container');
            titleContainer?.appendChild(this.button);
        }

        if (!this.backdrop) {
            this.backdrop = document.createElement('div');
            this.backdrop.className = 'mobile-menu-backdrop';
            this.backdrop.addEventListener('click', () => this.close());
            document.body.appendChild(this.backdrop);
        }

        if (!this.panel) {
            this.panel = document.createElement('div');
            this.panel.className = 'mobile-overflow-menu';
            this.panel.setAttribute('role', 'menu');
            this.panel.inert = true;
            this.panel.addEventListener('keydown', event => {
                if (event.key !== 'Escape' || event.defaultPrevented) return;
                event.preventDefault();
                this.close();
            });
            // PowerStateView owns this label because it changes between the
            // processing and input-only recovery actions.
            const resumeAudio = this.createAction(
                'Resume audio processing',
                () => this.uiManager.powerStateView?.resume?.()
            );
            resumeAudio.dataset.powerResumeAction = '';
            resumeAudio.dataset.powerResumeExternalHandler = 'true';
            resumeAudio.hidden = true;
            this.panel.appendChild(resumeAudio);
            this.panel.appendChild(this.createLocalizedAction('menu.file.openMusicFile', 'Open music file...', () => document.getElementById('openMusicButton')?.click()));
            this.panel.appendChild(this.createLocalizedAction('menu.file.processAudioFiles', PROCESS_AUDIO_LABEL, () => this.processAudioFilesWithEffects()));
            this.effectsActions = [
                this.createLocalizedAction('ui.mobileNav.collapseAll', 'Collapse all', () => this.setAllPluginsExpanded(false)),
                this.createLocalizedAction('ui.mobileNav.expandAll', 'Expand all', () => this.setAllPluginsExpanded(true))
            ];
            this.effectsActions.forEach(button => this.panel.appendChild(button));
            this.panel.appendChild(this.createLocalizedAction('dialog.config.title', 'Config', () => this.uiManager.stateManager?.openConfig?.()));
            this.panel.appendChild(this.createLocalizedAction('dialog.audioConfig.title', 'Audio Configuration', () => this.uiManager.stateManager?.openAudioConfig?.()));
            const format = pluginHostFormatsLabel();
            const pluginHostSettings = this.createLocalizedAction('pluginHost.settings.title', `${format} Plug-ins`,
                () => this.uiManager.stateManager?.openPluginHostSettings?.(), { format });
            pluginHostSettings.hidden = !globalThis.window?.electronAPI?.pluginHostV1;
            this.panel.appendChild(pluginHostSettings);
            this.panel.appendChild(this.createLocalizedAction('menu.settings.performanceBenchmark', 'Performance Benchmark', () => this.uiManager.stateManager?.openFeaturePage?.('features/effetune_bench.html')));
            this.panel.appendChild(this.createLocalizedAction('menu.settings.frequencyResponseMeasurement', 'Acoustic Measurement', () => this.uiManager.stateManager?.openFeaturePage?.('features/measurement/measurement.html')));
            this.panel.appendChild(this.createLocalizedAction('menu.settings.roomTuning', 'Room Tuning', () => this.uiManager.stateManager?.openFeaturePage?.('features/room-tuning/room-tuning.html')));
            this.panel.appendChild(this.createLocalizedAction('menu.settings.backupRestore', 'Backup / Restore', () => this.uiManager.stateManager?.openBackupRestore?.()));
            this.panel.appendChild(this.createLocalizedAction('ui.resetButton', 'Reset Audio', () => this.uiManager.stateManager?.resetAudio?.()));
            this.panel.appendChild(this.createLocalizedAction('menu.help.diagnostics', 'Diagnostic Information…', () => this.uiManager.stateManager?.openDiagnostics?.()));
            this.panel.appendChild(this.createLocalizedAction('ui.shareButton', 'Share', () => document.getElementById('shareButton')?.click()));
            this.panel.appendChild(this.createLocalizedAction('ui.whatsThisApp', "What's this app?", () => document.getElementById('whatsThisLink')?.click()));
            this.panel.appendChild(this.createLocalizedAction('tour.menu', 'Take the tour', () => this.uiManager.startOnboardingTour()));
            this.moveSharedSettingsElementsToPanel();
            this.panel.appendChild(this.createLocalizedAction('menu.help.about', 'About', () => window.electronIntegration.showAboutDialog()));
            document.body.appendChild(this.panel);
            this.uiManager.powerStateView?.refreshActions?.();
        }
        this.updateLabels();
    }

    moveSharedSettingsElementsToPanel() {
        ['webUpdateSettingsButton', 'installAppElement', 'installAppButton', 'privacyPolicySettingsButton'].forEach(id => {
            const element = document.getElementById(id);
            if (!element) return;
            const closeMenu = () => this.close();
            this.sharedSettingsElements.push({ element, parent: element.parentNode, closeMenu });
            element.addEventListener('click', closeMenu);
            element.classList.add('mobile-overflow-menu-item');
            this.panel.appendChild(element);
        });
    }

    restoreSharedSettingsElements() {
        this.sharedSettingsElements.forEach(({ element, parent, closeMenu }) => {
            element.removeEventListener('click', closeMenu);
            element.classList.remove('mobile-overflow-menu-item');
            parent?.appendChild(element);
        });
        this.sharedSettingsElements = [];
    }

    createAction(label, action) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mobile-overflow-menu-item';
        button.setAttribute('role', 'menuitem');
        button.textContent = label;
        button.addEventListener('click', () => {
            this.close();
            action();
        });
        return button;
    }

    createLocalizedAction(key, fallback, action, values) {
        const button = this.createAction(this.translate(key, fallback, values), action);
        this.localizedActions.push({ button, key, fallback, values });
        return button;
    }

    translate(key, fallback, values) {
        const translated = this.uiManager?.t ? this.uiManager.t(key, values) : '';
        return translated && translated !== key ? translated : fallback;
    }

    updateLabels() {
        const menuLabel = this.translate('menu.settings', 'Menu');
        if (this.button) {
            this.button.title = menuLabel;
            this.button.setAttribute?.('aria-label', menuLabel);
        }
        this.localizedActions.forEach(({ button, key, fallback, values }) => {
            button.textContent = this.translate(key, fallback, values);
        });
    }

    processAudioFilesWithEffects() {
        const electronIntegration = globalThis.window?.electronIntegration;
        const isElectron = electronIntegration?.isElectronEnvironment?.() || electronIntegration?.isElectron;
        if (isElectron && typeof electronIntegration?.processAudioFiles === 'function') {
            electronIntegration.processAudioFiles();
            return;
        }

        this.uiManager.mobileNav?.setView('effects');
        const fileProcessor = this.uiManager.pipelineManager?.fileProcessor;
        const selectFiles = fileProcessor?.dropArea?.querySelector?.('.select-files') ||
            document.querySelector?.('.file-drop-area .select-files');
        selectFiles?.click?.();
    }

    setAllPluginsExpanded(expand) {
        this.uiManager.pipelineManager.core.itemBuilder.setAllPluginsExpanded(expand);
    }

    toggle(focusFirst = false) {
        if (this.panel?.classList.contains('mobile-open')) {
            this.close();
        } else {
            this.open(focusFirst);
        }
    }

    open(focusFirst = false) {
        this.ensureElements();
        const showEffectsActions = this.uiManager.mobileNav?.getCurrentView() === 'effects' &&
            this.uiManager.pipelineManager?.audioManager?.pipeline.length > 0;
        this.effectsActions.forEach(button => {
            button.hidden = !showEffectsActions;
        });
        this.panel.inert = false;
        this.panel.classList.add('mobile-open');
        this.backdrop.classList.add('mobile-open');
        if (focusFirst) {
            Array.from(this.panel.querySelectorAll('button'))
                .find(item => !item.disabled && isDpadControlVisible(item))?.focus();
        }
    }

    close() {
        const restoreFocus = this.panel?.contains?.(document.activeElement);
        this.panel?.classList.remove('mobile-open');
        if (this.panel) this.panel.inert = true;
        this.backdrop?.classList.remove('mobile-open');
        if (restoreFocus) this.button?.focus?.();
    }

    removeElements() {
        this.close();
        this.restoreSharedSettingsElements();
        this.button?.remove();
        this.panel?.remove();
        this.backdrop?.remove();
        this.button = null;
        this.panel = null;
        this.backdrop = null;
        this.localizedActions = [];
        this.effectsActions = [];
    }

    dispose() {
        this.unsubscribe?.();
        this.removeElements();
    }
}
