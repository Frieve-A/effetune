// Settings > VST 3 Plug-ins: scan folders, Rescan, and modules that failed to load (with Retry).
// Folder paths stay in the main process; the catalog snapshot carries only display labels.
const FAILURE_REASON_KEYS = {
    timeout: 'vst3.failure.timeout',
    crash: 'vst3.failure.crash',
    noClass: 'vst3.failure.noClass',
    load: 'vst3.failure.load'
};

export function openVst3SettingsDialog({ win = window, api = win.electronAPI?.vst3V1, t = (key, params) => win.uiManager.t(key, params) } = {}) {
    const doc = win.document;
    if (!api) return null;
    const open = doc.querySelector('.vst3-settings-overlay');
    if (open) {
        open.querySelector('[role="dialog"]').focus();
        return null;
    }
    const previousFocus = doc.activeElement;
    const element = (tag, className, text) => {
        const node = doc.createElement(tag);
        if (className) node.className = className;
        if (text) node.textContent = text;
        return node;
    };
    const button = (key, onClick) => {
        const node = element('button', '', t(key));
        node.type = 'button';
        node.addEventListener('click', onClick);
        return node;
    };
    const section = key => {
        const node = element('section', 'vst3-settings-section');
        const list = element('ul', 'vst3-settings-list');
        node.append(element('h3', '', t(key)), list);
        return [node, list];
    };

    const overlay = element('div', 'modal-overlay vst3-settings-overlay');
    const dialog = element('div', 'vst3-settings-dialog');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'vst3-settings-title');
    dialog.tabIndex = -1;
    const title = element('h2', '', t('vst3.settings.title'));
    title.id = 'vst3-settings-title';
    const status = element('p', 'vst3-settings-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const [standardSection, standardList] = section('vst3.settings.standardFolders');
    const [addedSection, addedList] = section('vst3.settings.addedFolders');
    const [failedSection, failedList] = section('vst3.settings.failedPlugins');
    const error = element('p', 'vst3-settings-error', t('vst3.settings.actionFailed'));
    error.setAttribute('role', 'alert');
    error.hidden = true;

    let snapshot = null;
    let busy = false;
    const actionButtons = [];
    const run = async task => {
        if (busy) return;
        busy = true;
        error.hidden = true;
        render();
        try {
            const result = await task();
            if (result?.ok === false && !result.cancelled) error.hidden = false;
            snapshot = await api.catalog();
        } catch (failure) {
            console.error('[VST 3] Settings action failed:', failure);
            error.hidden = false;
        } finally {
            busy = false;
            if (overlay.isConnected) render();
        }
    };
    const add = button('vst3.action.add', () => run(() => api.addFolder()));
    const rescan = button('vst3.action.rescan', () => run(() => api.rescan()));
    const close = button('dialog.config.close', () => dismiss());
    const addButtons = element('div', 'dialog-buttons');
    addButtons.appendChild(add);
    addedSection.appendChild(addButtons);
    const footer = element('div', 'dialog-buttons vst3-settings-footer');
    footer.append(rescan, close);
    dialog.append(title, status, standardSection, addedSection, failedSection, error, footer);
    overlay.appendChild(dialog);

    const row = (text, action) => {
        const item = element('li');
        item.appendChild(element('span', 'vst3-settings-label', text));
        if (action) {
            const actions = element('div', 'dialog-buttons');
            actions.appendChild(action);
            item.appendChild(actions);
            actionButtons.push(action);
        }
        return item;
    };
    function render() {
        actionButtons.length = 0;
        const folders = snapshot?.folders || { standard: [], added: [] };
        const failures = snapshot?.failures || [];
        status.textContent = !snapshot || snapshot.scanning
            ? t('vst3.settings.scanning')
            : t('vst3.settings.count', { count: snapshot.classes.length });
        standardList.replaceChildren(...folders.standard.map(label => row(label)));
        standardSection.hidden = folders.standard.length === 0;
        addedList.replaceChildren(...folders.added.map(folder =>
            row(folder.label, button('vst3.action.remove', () => run(() => api.removeFolder(folder.id))))));
        addedList.hidden = folders.added.length === 0;
        failedList.replaceChildren(...failures.map(failure =>
            row(`${failure.file} · ${t(FAILURE_REASON_KEYS[failure.reason] || 'vst3.failure.load')}`,
                button('vst3.action.retry', () => run(() => api.retry(failure.fid))))));
        failedSection.hidden = failures.length === 0;
        for (const control of [...actionButtons, add, rescan]) control.disabled = busy || !snapshot || snapshot.scanning;
    }

    const handleKeydown = event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            dismiss();
        } else if (event.key === 'Tab') {
            const controls = [...overlay.querySelectorAll('button')].filter(control => !control.disabled && control.getClientRects().length > 0);
            const first = controls[0];
            const last = controls.at(-1);
            const active = doc.activeElement;
            if (event.shiftKey && (active === first || active === dialog)) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && (active === last || active === dialog)) {
                event.preventDefault();
                first.focus();
            }
        }
    };
    const stopListening = api.onCatalogChanged(next => {
        snapshot = next;
        render();
    });
    function dismiss() {
        if (!overlay.isConnected) return;
        stopListening?.();
        doc.removeEventListener('keydown', handleKeydown, true);
        overlay.remove();
        previousFocus?.focus?.();
    }
    overlay.addEventListener('click', event => { if (event.target === overlay) dismiss(); });
    overlay.addEventListener('keydown', event => event.stopPropagation());
    doc.addEventListener('keydown', handleKeydown, true);
    render();
    doc.body.appendChild(overlay);
    dialog.focus();
    api.catalog().then(next => {
        snapshot = next;
        if (overlay.isConnected) render();
    }).catch(failure => {
        console.error('[VST 3] Could not load the plug-in catalog:', failure);
        error.hidden = false;
    });
    return { close: dismiss };
}
