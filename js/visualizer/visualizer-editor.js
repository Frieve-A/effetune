import { getSettingsStorage } from '../settings-storage.js';
import { ASPECTS, MOD_SOURCES, ITEM_TYPES, VISUAL_TYPES, TEXT_STYLE_TYPES, GRADIENT_DIRECTION_TYPES, MAX_ITEMS, MAX_EFFECTS, MAX_TEXT_LENGTH, MIN_ITEM_SIZE, MAX_ITEM_SIZE, REFERENCE_WIDTH, SHAPES, RHYTHM_SPANS, EFFECT_CATALOG, TRANSFORM_PARAMETERS, COLOR_ADJUST_PARAMETERS, FONT_FAMILIES, COUNTER_FONT_FAMILIES, COUNTER_APPEARANCES, applyCounterAppearance, TEXT_DECORATION_DEFAULTS, RHYTHM_BEAT_STYLE_DEFAULTS, THEME_COLOR_ROLES, DEFAULT_THEME_COLORS, DEFAULT_TRACE_COLOR, GUITAR_TUNINGS, GUITAR_SCALES, PICTURE_TYPES, VIDEO_FITS, createItem, isRecord, normalizeEffect, normalizeLayout, paletteModesForType } from './visualizer-model.js';
import { GRADIENT_PRESETS } from './visualizer-palette-presets.js';
import { normalizeView } from './visualizer-3d-math.js';
import { TYPES_3D, VIEW_BUTTONS, VIEW_PARAMS, baseType, naturalView, paramsOf } from './visualizer-3d-types.js';
import { PLAYBACK_ACTIONS, PLAYBACK_APPEARANCES, SEEK_APPEARANCES, NOTE_TEXT_TYPES } from './visualizer-model.js';
import { copyTextToClipboard } from '../utils/clipboard-utils.js';
import { clampMenuToViewport } from '../ui/library/library-view-shared.js';
import { bindNumberInput, updateRangeFill } from '../ui/range-fill.js';

// Identifies copied Visualizer items in clipboard text.
const CLIPBOARD_KEY = 'effetuneVisualizerItems';
// Mac turns Ctrl+click into a secondary click, so Cmd+click selects behind there, as in Illustrator.
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const selectsBehind = event => (IS_MAC ? event.metaKey : event.ctrlKey) && !event.shiftKey;

const ACTION_ICONS = {
    up: ['move-up-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" draggable="false"><path d="M12 8l5.4 8.8H6.6z"/></svg>'],
    down: ['move-down-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" draggable="false"><path d="M12 16l5.4-8.8H6.6z"/></svg>'],
    front: ['header-button bring-to-front-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" draggable="false" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="1.5"/><rect x="9" y="9" width="10" height="10" rx="1.5" fill="currentColor"/></svg>'],
    back: ['header-button send-to-back-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" draggable="false" aria-hidden="true"><path d="M6.5 5h7A1.5 1.5 0 0 1 15 6.5V9h-4.5A1.5 1.5 0 0 0 9 10.5V15H6.5A1.5 1.5 0 0 1 5 13.5v-7A1.5 1.5 0 0 1 6.5 5z" fill="currentColor"/><rect x="9" y="9" width="10" height="10" rx="1.5"/></svg>'],
    delete: ['delete-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="M6 6l12 12M18 6L6 18"/></svg>'],
    left: ['header-button align-left-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" draggable="false" aria-hidden="true"><path d="M4 3v18"/><rect x="7" y="6" width="12" height="4" rx="1"/><rect x="7" y="14" width="7" height="4" rx="1"/></svg>'],
    hcenter: ['header-button align-hcenter-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" draggable="false" aria-hidden="true"><path d="M12 3v18"/><rect x="5" y="6" width="14" height="4" rx="1"/><rect x="8" y="14" width="8" height="4" rx="1"/></svg>'],
    right: ['header-button align-right-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" draggable="false" aria-hidden="true"><path d="M20 3v18"/><rect x="5" y="6" width="12" height="4" rx="1"/><rect x="10" y="14" width="7" height="4" rx="1"/></svg>'],
    top: ['header-button align-top-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" draggable="false" aria-hidden="true"><path d="M3 4h18"/><rect x="6" y="7" width="4" height="12" rx="1"/><rect x="14" y="7" width="4" height="7" rx="1"/></svg>'],
    vcenter: ['header-button align-vcenter-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" draggable="false" aria-hidden="true"><path d="M3 12h18"/><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="8" width="4" height="8" rx="1"/></svg>'],
    bottom: ['header-button align-bottom-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" draggable="false" aria-hidden="true"><path d="M3 20h18"/><rect x="6" y="5" width="4" height="12" rx="1"/><rect x="14" y="10" width="4" height="7" rx="1"/></svg>'],
    rotateView: ['header-button', '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" draggable="false" aria-hidden="true"><path d="M21 9.5C19.8 7.4 16.2 6 12 6 6.5 6 2 8.7 2 12s4.5 6 10 6h1"/><path d="m10 15 3 3-3 3"/><path d="M9.5 21C7.4 19.8 6 16.2 6 12c0-5.5 2.7-10 6-10s6 4.5 6 10v1"/><path d="m15 10 3 3 3-3"/></svg>']
};
const STYLE_ICONS = {
    flipX: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v18M8 6 2 12l6 6V6zm8 0 6 6-6 6V6z"/></svg>',
    flipY: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h18M6 8l6-6 6 6H6zm0 8 6 6 6-6H6z"/></svg>',
    bold: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4h6a4 4 0 0 1 0 8H7zm0 8h7a4 4 0 0 1 0 8H7z"/></svg>',
    italic: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6M4 20h6M17 4 7 20"/></svg>'
};
const THEME_COLOR_LABELS = {
    'graph-bg-deep': 'Graph base', 'graph-base-soft': 'Soft graph fill', 'graph-grid-subtle': 'Fine grid',
    'graph-grid-soft': 'Soft grid', 'graph-grid-strong': 'Major grid', 'graph-label': 'Graph labels',
    'text-primary': 'Axis titles', 'graph-trace-tertiary': 'Meter ticks'
};
// Every choice is divisible by 4 so the quarter guide lines stay on the snap grid.
const GRID_DIVISIONS = [4, 8, 20, 40, 80];
const MIN_ZOOM = .1, MAX_ZOOM = 4, FIT_MARGIN = 32;
const DRAG_THRESHOLD = 4;
const DISTANCE_LIMITS = VIEW_PARAMS.find(({ key }) => key === 'distance');
const DISTANCE_STEP = 10, ROTATE_STEP = 5, ROTATE_DEGREES_PER_PIXEL = .5;
// Wheel input has no end event, so a pause of this length closes its Undo step.
const WHEEL_COMMIT_DELAY = 300;
const is3d = type => Object.hasOwn(TYPES_3D, type);
// Settings that decide which other settings of a 3D item are shown.
const REBUILD_KEYS_3D = ['preferMidi', 'shape', 'layout', 'motion'];
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const midiNoteName = midi => `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
// Note names such as E2, F#3, or Bb1; NaN for anything else.
const parseNoteName = text => {
    const match = /^([A-G])([#b]?)(-?\d)$/i.exec(text);
    return match ? NOTE_NAMES.indexOf(match[1].toUpperCase()) + (match[2] === '#' ? 1 : match[2] ? -1 : 0) +
        (Number(match[3]) + 1) * 12 : NaN;
};
const GUITAR_TUNING_LABELS = {
    standard: 'Standard (E A D G B E)', 'drop-d': 'Drop D', 'half-step-down': 'Half Step Down',
    'd-standard': 'D Standard', 'drop-c': 'Drop C', dadgad: 'DADGAD', 'open-g': 'Open G', 'open-d': 'Open D',
    'open-e': 'Open E', '7-string': '7-String', '8-string': '8-String', bass: 'Bass (4-String)',
    'bass-drop-d': 'Bass Drop D', 'bass-5': 'Bass (5-String)', 'bass-6': 'Bass (6-String)', ukulele: 'Ukulele (G C E A)'
};
const GUITAR_SCALE_LABELS = {
    major: 'Major', minor: 'Natural Minor', 'harmonic-minor': 'Harmonic Minor',
    'major-pentatonic': 'Major Pentatonic', 'minor-pentatonic': 'Minor Pentatonic', blues: 'Blues'
};
const round = value => Math.round(value * 1000000) / 1000000;
// Catalog choices are listed alphabetically by their displayed name.
const byLabel = values => values.sort((a, b) => a[1].localeCompare(b[1]));
// Copies every value of source that differs from base onto target. Nested objects are compared key by key,
// so one changed parameter leaves the others alone; arrays such as effects or color stops are copied whole.
const copyChanges = (source, base, target, skip = []) => {
    for (const [key, value] of Object.entries(source)) {
        if (skip.includes(key)) continue;
        if (isRecord(value) && isRecord(base?.[key]) && isRecord(target[key])) copyChanges(value, base[key], target[key]);
        else if (JSON.stringify(value) !== JSON.stringify(base?.[key])) target[key] = structuredClone(value);
    }
};
const RANGE_ENDPOINTS = { notes: ['mn', 'mx'], 'live-staff': ['mn', 'mx'], guitar: ['fm', 'fx'], chroma: ['lo', 'hi'], 'rhythm-analyzer': ['mn', 'mx'],
    ...Object.fromEntries(Object.entries(TYPES_3D).flatMap(([type, { ranges }]) => ranges.map(pair => [type, pair]))) };
// The Rhythm Analyzer keeps Max BPM >= 1.25 x Min BPM so the tempo search range stays
// non-degenerate (see normalizeParams).
const RANGE_MIN_RATIO = { 'rhythm-analyzer': 1.25 };
// Keep the edited endpoint and move its partner only when the range would invert or become
// narrower than the type's minimum ratio.
const adjustRangeEndpoint = (item, key) => {
    const endpoints = Object.hasOwn(RANGE_ENDPOINTS, item.type) ? RANGE_ENDPOINTS[item.type] : [];
    const [low, high] = endpoints, ratio = RANGE_MIN_RATIO[item.type] ?? 1, params = item.params;
    if (!endpoints.includes(key) || params[high] >= params[low] * ratio) return null;
    if (key === low) params[high] = Math.ceil(params[low] * ratio);
    else params[low] = Math.floor(params[high] / ratio);
    return key === low ? high : low;
};
const rectStyle = rect => ({ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%` });
// Bounding box of the given items in normalized stage units.
const itemsBox = items => ({
    x0: Math.min(...items.map(({ rect }) => rect.x)), y0: Math.min(...items.map(({ rect }) => rect.y)),
    x1: Math.max(...items.map(({ rect }) => rect.x + rect.w)), y1: Math.max(...items.map(({ rect }) => rect.y + rect.h))
});
const CONTROLS = 'button, input, select, textarea, summary';
// Describes a control by its name and the titles around it, because its id changes whenever the panels are rebuilt.
const controlKey = control => {
    const names = [control.getAttribute('aria-label') ?? (control.labels?.[0] ?? control).textContent];
    for (let part = control.parentElement; part; part = part.parentElement) {
        names.push(part.classList.contains('visualizer-section')
            ? part.querySelector('.visualizer-section-title').textContent : part.getAttribute('aria-label'));
    }
    return JSON.stringify([control.type, control.type === 'radio' && control.value, ...names]);
};

export class VisualizerEditor {
    constructor(view) {
        this.view = view;
        this.navigation = document.createElement('aside');
        this.navigation.className = 'visualizer-editor visualizer-editor-navigation';
        this.navigation.hidden = true;
        this.navigationContent = document.createElement('div');
        this.navigation.appendChild(this.navigationContent);
        this.root = document.createElement('aside');
        this.root.className = 'visualizer-editor visualizer-editor-inspector plugin-parameter-ui';
        this.root.hidden = true;
        // Selected item ids; empty means Background.
        this.selection = new Set();
        const divisions = Number(getSettingsStorage().getItem('effetune_visualizer_grid_divisions'));
        this.gridDivisions = GRID_DIVISIONS.includes(divisions) ? divisions : 0;
        this.itemBounds = document.createElement('div');
        this.itemBounds.className = 'visualizer-item-bounds';
        this.itemBounds.hidden = true;
        this.itemBounds.setAttribute('aria-hidden', 'true');
        view.stage.appendChild(this.itemBounds);
        this.overlay = document.createElement('div');
        this.overlay.className = 'visualizer-selection';
        this.overlay.hidden = true;
        for (const corner of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
            const handle = document.createElement('span');
            handle.className = `visualizer-handle ${corner}`;
            handle.dataset.corner = corner;
            this.overlay.appendChild(handle);
        }
        view.stage.appendChild(this.overlay);
        this.marquee = document.createElement('div');
        this.marquee.className = 'visualizer-marquee';
        this.marquee.hidden = true;
        view.stage.appendChild(this.marquee);
        // Navigation belongs to the editing viewport, never to the saved layout or Undo history.
        this.zoom = 1;
        this.panX = this.panY = 0;
        this.fitted = true;
        const host = view.stageHost || view.stage;
        this.viewportControls = document.createElement('div');
        this.viewportControls.className = 'visualizer-viewport-controls';
        this.viewportControls.hidden = true;
        this.viewportControls.setAttribute('role', 'group');
        this.zoomOutButton = this.button(this.viewportControls, '−', () => this.stepZoom(-1));
        this.zoomOutput = document.createElement('output');
        this.viewportControls.appendChild(this.zoomOutput);
        this.zoomInButton = this.button(this.viewportControls, '+', () => this.stepZoom(1));
        this.fitButton = this.button(this.viewportControls, '', () => this.fitViewport());
        this.handButton = this.button(this.viewportControls, '✋', () => this.setHandTool(!this.handTool));
        this.handButton.setAttribute('aria-pressed', 'false');
        for (const button of [this.zoomOutButton, this.zoomInButton, this.fitButton, this.handButton]) button.className = 'header-button';
        this.rotateButton = this.iconButton(this.viewportControls, 'rotateView', '', () => {
            this.setRotateTool(!this.rotateItemId);
            // The arrow keys turn the view from the stage.
            if (this.rotateItemId) this.view.stage.focus({ preventScroll: true });
        });
        this.rotateButton.setAttribute('aria-pressed', 'false');
        this.rotateButton.hidden = true;
        this.updateUITexts();
        host.appendChild(this.viewportControls);
        host.addEventListener('pointerdown', event => this.startDrag(event));
        host.addEventListener('pointermove', event => this.drag(event));
        host.addEventListener('pointerup', event => this.endDrag(event));
        host.addEventListener('pointercancel', event => this.endDrag(event));
        host.addEventListener('lostpointercapture', event => this.endDrag(event));
        host.addEventListener('contextmenu', event => this.openContextMenu(event));
        host.addEventListener('wheel', event => this.onViewportWheel(event), { passive: false });
        view.stage.tabIndex = -1;
        view.stage.addEventListener('keydown', event => this.onStageKeyDown(event));
        document.addEventListener?.('keyup', event => {
            if (event.code === 'Space' || event.key === ' ') this.setHandTool(false);
            if (this.open && !this.dragging && (event.key.startsWith('Arrow') || ['+', '=', '-'].includes(event.key)) &&
                !event.target?.matches?.('.visualizer-field input')) this.view.commitPending();
        });
        globalThis.addEventListener?.('blur', () => { this.setHandTool(false); this.endDrag(); });
        this.updateZoomControls();
    }

    t(key, fallback) { return this.view.t?.(key, fallback) ?? fallback; }
    updateUITexts() {
        const zoom = this.t('visualizer.zoomLevel', 'Zoom');
        this.viewportControls.setAttribute('aria-label', zoom);
        this.zoomOutput.setAttribute('aria-label', zoom);
        for (const [button, key, fallback] of [
            [this.zoomOutButton, 'zoomOut', 'Zoom out'],
            [this.zoomInButton, 'zoomIn', 'Zoom in'],
            [this.fitButton, 'fitView', 'Fit'],
            [this.handButton, 'handTool', 'Hand tool'],
            [this.rotateButton, 'rotateView', 'Rotate view']
        ]) {
            button.title = this.t(`visualizer.${key}`, fallback);
            button.setAttribute('aria-label', button.title);
        }
        this.fitButton.textContent = this.fitButton.title;
        const hint = this.t('visualizer.navigationHint', 'Scroll to pan · Ctrl/⌘+scroll to zoom · Space+drag to pan');
        this.viewportControls.title = hint;
        this.view.stage.setAttribute('aria-description', hint);
        if (this.open) this.render();
    }
    setOpen(open) {
        if (!open) { this.setHandTool(false); this.endDrag(); }
        else if (!this.open) this.fitted = true;
        this.open = open;
        if (!open) this.closeContextMenu();
        this.navigation.hidden = !open;
        this.root.hidden = !open;
        this.view.stage.classList.toggle('editing', open);
        this.updateGrid();
        this.view.stage.tabIndex = open ? 0 : -1;
        this.view.root.classList.toggle('is-editing', open);
        this.view.stageHost?.classList.toggle('editing', open);
        this.viewportControls.hidden = !open;
        if (!open) Object.assign(this.view.stage.style, { left: '', top: '' });
        else this.fitViewport();
        if (open) this.render();
        this.updateSelection();
    }
    bodyZoom() { return parseFloat(document.body?.style?.zoom) || 1; }
    // Sizes are unzoomed CSS pixels; normalized item coordinates always refer to the artboard.
    updateViewport(width, height) {
        const [aw, ah] = this.view.layout.aspect.split(':').map(Number);
        this.viewport = { width, height, aspect: aw / ah };
        if (this.fitted) {
            this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM,
                Math.min(Math.max(1, width - FIT_MARGIN * 2), Math.max(1, height - FIT_MARGIN * 2) * this.viewport.aspect) / REFERENCE_WIDTH));
            this.panX = this.panY = 0;
        }
        return this.applyViewport();
    }
    applyViewport() {
        if (!this.viewport) return null;
        const width = REFERENCE_WIDTH * this.zoom, height = width / this.viewport.aspect;
        // Keep a visible portion of the artboard even after panning, zooming, or resizing.
        const limitX = (this.viewport.width + width) / 2 - Math.min(64, this.viewport.width, width);
        const limitY = (this.viewport.height + height) / 2 - Math.min(64, this.viewport.height, height);
        this.panX = Math.max(-limitX, Math.min(limitX, this.panX));
        this.panY = Math.max(-limitY, Math.min(limitY, this.panY));
        Object.assign(this.view.stage.style, {
            width: `${width}px`, height: `${height}px`,
            left: `${(this.viewport.width - width) / 2 + this.panX}px`,
            top: `${(this.viewport.height - height) / 2 + this.panY}px`
        });
        this.updateZoomControls();
        return { width, height };
    }
    fitViewport() {
        this.fitted = true;
        const host = this.view.stageHost?.getBoundingClientRect();
        if (host) this.updateViewport(host.width / this.bodyZoom(), host.height / this.bodyZoom());
        else if (this.viewport) this.updateViewport(this.viewport.width, this.viewport.height);
    }
    zoomAt(zoom, clientX, clientY) {
        if (!this.open || !this.viewport) return;
        zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
        const host = this.view.stageHost.getBoundingClientRect(), bodyZoom = this.bodyZoom();
        const x = clientX === undefined ? this.viewport.width / 2 : (clientX - host.left) / bodyZoom;
        const y = clientY === undefined ? this.viewport.height / 2 : (clientY - host.top) / bodyZoom;
        const ratio = zoom / this.zoom;
        // Preserve the artboard point beneath the cursor; button and key zoom use the viewport center.
        this.panX = x - this.viewport.width / 2 - (x - this.viewport.width / 2 - this.panX) * ratio;
        this.panY = y - this.viewport.height / 2 - (y - this.viewport.height / 2 - this.panY) * ratio;
        this.zoom = zoom;
        this.fitted = false;
        this.applyViewport();
    }
    panBy(dx, dy) {
        if (!this.open || !this.viewport) return;
        this.panX += dx;
        this.panY += dy;
        this.fitted = false;
        this.applyViewport();
    }
    onViewportWheel(event) {
        if (!this.open || event.target.closest('button')) return;
        event.preventDefault();
        // Keep Electron's page zoom handler from also consuming this gesture.
        event.stopPropagation();
        if (this.dragging || this.marqueeStart || this.panning) return;
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewport?.height || 1 : 1;
        const rotating = this.rotateItem();
        if (rotating) {
            const { distance } = rotating.params;
            // Continue from the unrounded value so small trackpad steps add up.
            const start = Math.round(this.wheelDistance) === distance ? this.wheelDistance : distance;
            this.wheelDistance = start * Math.exp(event.deltaY * unit * .002);
            this.setDistance(this.wheelDistance, true);
            clearTimeout(this.wheelTimer);
            this.wheelTimer = setTimeout(() => this.view.commitPending(), WHEEL_COMMIT_DELAY);
            return;
        }
        if (event.ctrlKey || event.metaKey) this.zoomAt(this.zoom * Math.exp(-event.deltaY * unit * .002), event.clientX, event.clientY);
        else {
            const dx = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
            const dy = event.shiftKey && !event.deltaX ? 0 : event.deltaY;
            this.panBy(-dx * unit / this.bodyZoom(), -dy * unit / this.bodyZoom());
        }
    }
    updateZoomControls() {
        const label = `${Math.round(this.zoom * 100)}%`;
        if (this.zoomOutput.textContent !== label) this.zoomOutput.textContent = label;
        this.zoomOutButton.disabled = !this.rotateItemId && this.zoom <= MIN_ZOOM;
        this.zoomInButton.disabled = !this.rotateItemId && this.zoom >= MAX_ZOOM;
    }
    setHandTool(active) {
        if (active && this.rotateItemId) this.setRotateTool(false);
        this.handTool = active;
        this.handButton.setAttribute('aria-pressed', String(active));
        this.view.stageHost?.classList.toggle('hand-tool', active);
    }
    // While on, gestures over the selected 3D item change its saved view and the renderer holds the camera still.
    setRotateTool(active) {
        if (active) this.setHandTool(false);
        this.rotateItemId = active ? this.selectedItems()[0].id : null;
        this.rotateButton.setAttribute('aria-pressed', String(active));
        this.view.stageHost?.classList.toggle('rotate-tool', active);
        if (this.view.renderer) this.view.renderer.heldViewItemId = this.rotateItemId;
        this.updateZoomControls();
        if (!active && this.dragging?.view) this.endDrag();
    }
    rotateItem() {
        return this.rotateItemId ? this.view.layout.items.find(item => item.id === this.rotateItemId) : null;
    }
    setView(view, continuing = false) {
        Object.assign(this.rotateItem().params, view);
        for (const [key, value] of Object.entries(view)) this.syncRangeField(this.inputs3d[key], value);
        this.changed(false, continuing);
    }
    // Turns the scene from the start view by degrees toward the screen's right and bottom; a flip mirrors the picture.
    turnView({ yaw, elevation }, right, down, continuing = false) {
        const { flipX, flipY } = this.rotateItem();
        this.setView(normalizeView(Math.round(yaw - (flipX ? -right : right)),
            Math.round(elevation + (flipY ? -down : down))), continuing);
    }
    setDistance(distance, continuing = false) {
        const { min, max } = DISTANCE_LIMITS;
        this.setView({ distance: Math.round(Math.max(min, Math.min(max, distance))) }, continuing);
    }
    stepZoom(direction, continuing = false) {
        const rotating = this.rotateItem();
        if (rotating) this.setDistance(rotating.params.distance - direction * DISTANCE_STEP, continuing);
        else this.zoomAt(direction > 0 ? this.zoom * 1.25 : this.zoom / 1.25);
    }
    // Off keeps free placement; arrow and Ctrl+D steps then use the default division.
    gridStep() { return 1 / (this.gridDivisions || 40); }
    updateGrid() {
        this.view.stage.classList.toggle('show-grid', this.open && this.gridDivisions > 0);
        if (this.gridDivisions) this.view.stage.style.setProperty('--visualizer-grid-cell', `${100 / this.gridDivisions}%`);
    }
    // Drags and slider input are continuous; their history entry is recorded when they end.
    changed(structural = false, continuing = false, rangeEndpoint = null) {
        this.applyBulkEdit(rangeEndpoint);
        this.view.changed(continuing || !!this.dragging || !!this.inputActive);
        if (structural) this.render();
        // Inspector value changes leave the overlay geometry and selection intact.
        if (!this.inputActive) this.updateSelection();
    }
    refresh() { this.render(); this.updateSelection(); }
    // With several items of one type selected, the panel edits the first one and its changes are copied to the others.
    // The baseline id guards against a selection that changed after the baseline was taken, such as after a paste.
    applyBulkEdit(rangeEndpoint = null) {
        const [first, ...others] = this.selectedItems();
        if (first && this.baseline?.id === first.id) {
            const endpoints = Object.hasOwn(RANGE_ENDPOINTS, first.type) ? RANGE_ENDPOINTS[first.type] : [];
            const changedEndpoints = endpoints.filter(key => (!rangeEndpoint || key === rangeEndpoint) &&
                first.params[key] !== this.baseline.copy.params[key]);
            const partner = endpoints.includes(rangeEndpoint) ? endpoints.find(key => key !== rangeEndpoint) : null;
            // The first item's partner may have moved to keep its own range valid. Each
            // other item keeps its partner unless the requested endpoint crosses it.
            const source = partner ? { ...first, params: { ...first.params, [partner]: this.baseline.copy.params[partner] } } : first;
            for (const item of others) {
                copyChanges(source, this.baseline.copy, item, ['id', 'type', 'rect']);
                for (const key of changedEndpoints) adjustRangeEndpoint(item, key);
            }
        }
        this.takeBaseline();
    }
    takeBaseline() {
        const selected = this.selectedItems();
        this.baseline = selected.length > 1 && selected.every(item => item.type === selected[0].type)
            ? { id: selected[0].id, copy: structuredClone(selected[0]) } : null;
    }
    // Front and back move the selection as a group; up and down swap each selected item with its unselected neighbor.
    // Returns null when the order would not change.
    reorderedItems(kind) {
        const items = this.view.layout.items, chosen = item => this.selection.has(item.id);
        let next;
        if (kind === 'front') next = [...items.filter(item => !chosen(item)), ...items.filter(chosen)];
        else if (kind === 'back') next = [...items.filter(chosen), ...items.filter(item => !chosen(item))];
        else {
            next = [...items];
            if (kind === 'up') {
                for (let i = 1; i < next.length; i++) if (chosen(next[i]) && !chosen(next[i - 1])) [next[i - 1], next[i]] = [next[i], next[i - 1]];
            } else {
                for (let i = next.length - 2; i >= 0; i--) if (chosen(next[i]) && !chosen(next[i + 1])) [next[i], next[i + 1]] = [next[i + 1], next[i]];
            }
        }
        return next.every((value, index) => value === items[index]) ? null : next;
    }
    applyOrder(next) {
        this.view.layout.items.splice(0, this.view.layout.items.length, ...next);
        this.changed(true);
    }
    // Every item moves inside the selection bounds, so no snapping or clamping is needed.
    align(kind) {
        const items = this.selectedItems(), box = itemsBox(items);
        for (const { rect } of items) {
            if (kind === 'left') rect.x = box.x0;
            else if (kind === 'hcenter') rect.x = round((box.x0 + box.x1 - rect.w) / 2);
            else if (kind === 'right') rect.x = round(box.x1 - rect.w);
            else if (kind === 'top') rect.y = box.y0;
            else if (kind === 'vcenter') rect.y = round((box.y0 + box.y1 - rect.h) / 2);
            else rect.y = round(box.y1 - rect.h);
        }
        this.changed();
    }
    selectedItems() { return this.view.layout.items.filter(item => this.selection.has(item.id)); }
    clearSelection() { this.selection = new Set(); }
    // Escape first ends the Rotate view tool, then clears the selection.
    cancel() { if (this.rotateItemId) this.setRotateTool(false); else this.deselectAll(); }
    deselectAll() { this.clearSelection(); this.refresh(); }
    selectAll() { this.selection = new Set(this.view.layout.items.map(item => item.id)); this.refresh(); }
    // Items under the point, frontmost first.
    itemsAt(point) {
        return this.view.layout.items.filter(({ rect }) => point.x >= rect.x && point.y >= rect.y &&
            point.x <= rect.x + rect.w && point.y <= rect.y + rect.h).reverse();
    }
    // Picks the item a click selects. Ctrl+click steps from the frontmost selected item under the pointer
    // to the one behind it and wraps to the front; with nothing there selected it starts behind the front item.
    clickTarget(hits, event) {
        if (!selectsBehind(event) || !hits.length) return hits[0];
        const current = hits.findIndex(item => this.selection.has(item.id));
        return hits[(Math.max(current, 0) + 1) % hits.length];
    }
    // Applies an item click and returns whether a drag may start from it.
    clickItem(id, event, toggle = event.shiftKey) {
        if (toggle) {
            if (!this.selection.delete(id)) this.selection.add(id);
            return false;
        }
        if (selectsBehind(event) || !this.selection.has(id)) this.selection = new Set([id]);
        return true;
    }
    // Drops gestures and selected ids that no longer match a replaced layout.
    resetForLayout() {
        this.dragging = null;
        this.marqueeStart = null;
        this.panning = null;
        this.releasePointer();
        this.view.stageHost?.classList.remove('panning');
        this.marquee.hidden = true;
        const ids = new Set(this.view.layout.items.map(item => item.id));
        for (const id of this.selection) if (!ids.has(id)) this.selection.delete(id);
    }
    button(parent, label, action) {
        const button = document.createElement('button');
        button.type = 'button'; button.textContent = label;
        button.addEventListener('click', action); parent.appendChild(button); return button;
    }
    iconButton(parent, kind, label, action) {
        const button = this.button(parent, '', action);
        const [className, svg] = ACTION_ICONS[kind];
        button.className = className;
        button.innerHTML = svg;
        button.title = label;
        button.setAttribute('aria-label', label);
        return button;
    }
    field(parent, label, kind, value, action, options = {}) {
        const inInspector = this.root.contains(parent);
        if (kind === 'radio') {
            const group = document.createElement('div');
            group.className = `visualizer-radio${inInspector ? ' parameter-row radio-group' : ''}`;
            group.setAttribute('role', 'group');
            group.setAttribute('aria-label', label);
            const title = document.createElement('span');
            title.className = 'visualizer-radio-title'; title.textContent = label;
            group.appendChild(title);
            const choices = document.createElement('div');
            choices.className = 'visualizer-radio-options'; group.appendChild(choices);
            const name = `visualizer-${crypto.randomUUID()}`;
            for (const entry of options.values) {
                const row = document.createElement('span'), input = document.createElement('input');
                row.className = 'radio-option';
                input.type = 'radio'; input.name = name; input.value = Array.isArray(entry) ? entry[0] : entry;
                input.id = `${name}-${choices.childElementCount}`;
                input.checked = input.value === value; input.disabled = options.disabled === true;
                input.addEventListener('change', () => { if (input.checked) action(input.value); });
                const caption = document.createElement('label');
                caption.htmlFor = input.id; caption.textContent = Array.isArray(entry) ? entry[1] : entry;
                row.append(input, caption); choices.appendChild(row);
            }
            parent.appendChild(group);
            return group;
        }
        const row = document.createElement('div');
        row.className = `visualizer-field${inInspector ? ' parameter-row' : ''}${kind === 'checkbox' ? ' checkbox-row' : ''}`;
        const name = document.createElement('label'); name.textContent = label;
        const input = document.createElement(kind === 'select' || kind === 'textarea' ? kind : 'input');
        input.id = `visualizer-${crypto.randomUUID()}`; name.htmlFor = input.id;
        if (kind === 'select') {
            for (const entry of options.values) {
                const option = document.createElement('option');
                option.value = Array.isArray(entry) ? entry[0] : entry;
                option.textContent = Array.isArray(entry) ? entry[1] : entry;
                if (options.gradientPreview) option.style.backgroundImage = options.gradientPreview(option.value);
                input.appendChild(option);
            }
        } else if (kind !== 'textarea') input.type = kind;
        for (const key of ['min', 'max', 'step', 'accept', 'disabled', 'maxLength', 'rows']) if (options[key] !== undefined) input[key] = options[key];
        if (kind === 'checkbox') input.checked = value; else input.value = value;
        if (kind === 'range') {
            const scale = options.scale ?? 1, unit = options.unit ?? '';
            const embeddedUnit = `(${unit})`;
            const baseLabel = unit && label.trimEnd().endsWith(embeddedUnit)
                ? label.trimEnd().slice(0, -embeddedUnit.length).trimEnd() : label;
            name.textContent = `${baseLabel}${unit ? `(${unit})` : ''}:`;
            const valueInput = document.createElement('input');
            valueInput.type = 'number'; valueInput.id = `${input.id}-value`;
            valueInput.name = valueInput.id; valueInput.autocomplete = input.autocomplete = 'off';
            valueInput.min = options.min * scale; valueInput.max = options.max * scale;
            valueInput.step = options.step * scale; valueInput.value = round(Number(input.value) * scale);
            valueInput.disabled = input.disabled;
            valueInput.setAttribute('aria-label', name.textContent);
            const apply = () => {
                // The range input owns step rounding, including translated display units.
                const next = Number(input.value);
                this.inputActive = true;
                try { action(next); } finally { this.inputActive = false; }
                updateRangeFill(input);
                if (options.hint) valueInput.title = options.hint(next);
            };
            const applied = bindNumberInput(valueInput, input, Number(valueInput.min), Number(valueInput.max),
                Number(valueInput.value), apply, next => next / scale, options.format ?? (next => String(round(next))));
            this.rangeControls ??= new WeakMap();
            this.rangeControls.set(input, { valueInput, applied, scale, hint: options.hint });
            valueInput.addEventListener('input', () => { applied.value = round(Number(input.value) * scale); });
            input.addEventListener('input', () => {
                const next = Number(input.value);
                valueInput.value = round(next * scale); applied.value = Number(valueInput.value);
                apply();
            });
            const commit = () => this.view.commitPending();
            input.addEventListener('change', commit);
            const finishNumberEdit = () => {
                this.syncRangeField(input, Number(input.value));
                commit();
            };
            // Native change precedes blur; commit only after the binding normalizes the value.
            valueInput.addEventListener('blur', finishNumberEdit);
            valueInput.addEventListener('keydown', event => { if (event.key === 'Enter') finishNumberEdit(); });
            if (options.hint) valueInput.title = options.hint(value);
            row.append(name, input, valueInput); parent.appendChild(row);
            updateRangeFill(input);
            return input;
        }
        const continuous = kind === 'color' || kind === 'textarea';
        input.addEventListener(continuous ? 'input' : 'change', () => {
            const next = kind === 'checkbox' ? input.checked : kind === 'number' ? Number(input.value) : kind === 'file' ? input.files[0] : input.value;
            // Continuous input streams become one history entry, recorded on change.
            this.inputActive = continuous;
            try { action(next); } finally { this.inputActive = false; }
        });
        if (continuous) input.addEventListener('change', () => this.view.commitPending());
        row.append(name, input); parent.appendChild(row); return input;
    }
    syncRangeField(input, value) {
        const control = this.rangeControls.get(input);
        input.value = value;
        const canonical = Number(input.value);
        control.valueInput.value = round(canonical * control.scale);
        control.applied.value = Number(control.valueInput.value);
        if (control.hint) control.valueInput.title = control.hint(canonical);
        updateRangeFill(input);
    }
    group(parent, title) {
        const group = document.createElement('section');
        group.className = 'visualizer-section';
        const heading = document.createElement(parent.classList?.contains('visualizer-section') ? 'h4' : 'h3');
        heading.className = 'visualizer-section-title'; heading.textContent = title;
        group.appendChild(heading); parent.appendChild(group); return group;
    }

    styleToggles(parent, item) {
        const label = this.t('visualizer.styleControls', 'Style');
        const row = document.createElement('div');
        row.className = 'visualizer-field parameter-row visualizer-style-row';
        row.setAttribute('role', 'group');
        row.setAttribute('aria-label', label);
        const caption = document.createElement('span');
        caption.textContent = label;
        const controls = document.createElement('div');
        controls.className = 'visualizer-style-toggles';
        const textItem = TEXT_STYLE_TYPES.includes(item.type);
        for (const key of textItem ? ['flipX', 'flipY', 'bold', 'italic'] : ['flipX', 'flipY']) {
            const target = key === 'bold' || key === 'italic' ? item.style : item;
            const name = this.t(key === 'bold' || key === 'italic' ? `visualizer.style.${key}` : `visualizer.${key}`,
                { flipX: 'Flip horizontally', flipY: 'Flip vertically', bold: 'Bold', italic: 'Italic' }[key]);
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.style = key;
            button.innerHTML = STYLE_ICONS[key];
            button.title = name;
            button.setAttribute('aria-label', name);
            button.setAttribute('aria-pressed', String(!!target[key]));
            button.addEventListener('click', () => {
                target[key] = !target[key];
                button.setAttribute('aria-pressed', String(target[key]));
                this.changed();
            });
            controls.appendChild(button);
        }
        row.append(caption, controls);
        parent.appendChild(row);
    }

    // A rebuild replaces every control, so the keyboard focus moves on to the new copy of the control that had it.
    render() {
        const focused = document.activeElement;
        const panel = focused && [this.navigationContent, this.root].find(part => part.contains(focused));
        if (!panel) return this.buildPanels();
        const key = controlKey(focused);
        const equals = () => [...panel.querySelectorAll(CONTROLS)].filter(control => controlKey(control) === key);
        const index = equals().indexOf(focused);
        // Removing the focused control updates the page layout; the other panel must still be full then to keep its scroll position.
        panel.replaceChildren();
        this.buildPanels();
        const copies = equals(), copy = copies[Math.min(index, copies.length - 1)];
        // A copy that is now disabled, such as Move up on the first effect, passes the focus on to its neighbor.
        if (copy) [copy, ...copy.parentElement.querySelectorAll(CONTROLS)].find(control => !control.disabled)?.focus({ preventScroll: true });
    }
    buildPanels() {
        this.navigationContent.replaceChildren();
        this.root.replaceChildren();
        const layout = this.view.layout;
        const scene = this.group(this.navigationContent, this.t('visualizer.layout', 'Layout'));
        this.field(scene, this.t('visualizer.aspect', 'Aspect ratio'), 'select', layout.aspect, value => { layout.aspect = value; this.changed(); }, { values: ASPECTS });
        this.field(scene, this.t('visualizer.graphScale', 'Graph scale'), 'range', layout.graphScale, value => { layout.graphScale = value; this.changed(); },
            { min: 0.5, max: 3, step: 0.05, unit: '×' });
        this.field(scene, this.t('visualizer.grid', 'Snap to grid'), 'select', String(this.gridDivisions), value => {
            this.gridDivisions = Number(value);
            getSettingsStorage().setItem('effetune_visualizer_grid_divisions', value);
            this.updateGrid();
        }, { values: [['0', this.t('visualizer.paramChoice.Off', 'Off')], ...GRID_DIVISIONS.map(value => [String(value), `${value} × ${value}`])] });
        const bg = this.group(this.navigationContent, this.t('visualizer.background', 'Background'));
        this.field(bg, this.t('visualizer.color', 'Color'), 'color', layout.background.color, value => { layout.background.color = value; this.changed(); });
        this.field(bg, this.t('visualizer.image', 'Image'), 'file', '', file => this.importImage(file), { accept: 'image/png,image/jpeg,image/webp' });
        this.button(bg, this.t('visualizer.removeImage', 'Remove image'), () => { layout.background.image = null; this.changed(); });
        const theme = this.group(bg, this.t('visualizer.themeColors', 'Theme colors'));
        theme.classList.add('visualizer-theme-colors');
        for (const role of THEME_COLOR_ROLES) {
            const color = layout.background.themeColors?.[role] ?? DEFAULT_THEME_COLORS[role];
            this.field(theme, this.t(`visualizer.themeColor.${role}`, THEME_COLOR_LABELS[role]), 'color',
                color.slice(0, 7), value => {
                    layout.background.themeColors ||= {};
                    layout.background.themeColors[role] = value + color.slice(7);
                    this.changed();
                });
        }
        this.button(theme, this.t('visualizer.resetThemeColors', 'Use default colors'), () => {
            delete layout.background.themeColors;
            this.changed(true);
        });
        const addRow = document.createElement('div');
        addRow.className = 'visualizer-select-action-row visualizer-navigation-add-row'; scene.appendChild(addRow);
        // All visualizer.type.* labels are fixed English item names, even in localized UI.
        const add = this.field(addRow, this.t('visualizer.item', 'Item'), 'select', 'spectrum', () => {}, { values: byLabel(ITEM_TYPES.map(type => [type, this.t(`visualizer.type.${type}`, type)])) });
        const addItem = this.button(addRow, this.t('visualizer.add', 'Add'), () => {
            if (layout.items.length >= MAX_ITEMS) return;
            const item = createItem(add.value);
            if (!PICTURE_TYPES.includes(item.type) && !is3d(item.type) && !['playback-control', 'seek-bar'].includes(item.type)) item.palette.color = DEFAULT_TRACE_COLOR;
            layout.items.push(item); this.selection = new Set([item.id]); this.changed(true);
        });
        addItem.disabled = layout.items.length >= MAX_ITEMS;
        const items = this.group(this.navigationContent, this.t('visualizer.items', 'Items'));
        const list = document.createElement('div');
        list.className = 'visualizer-item-list';
        list.setAttribute('role', 'group');
        list.setAttribute('aria-label', this.t('visualizer.items', 'Items'));
        items.appendChild(list);
        for (const [id, label] of [['', this.t('visualizer.background', 'Background')],
            ...layout.items.map((value, index) => [value.id, `${index + 1}. ${this.t(`visualizer.type.${value.type}`, value.type)}`])]) {
            const option = this.button(list, label, event => {
                // The list has nothing behind an item, so Ctrl+click toggles there like Shift+click.
                if (id) this.clickItem(id, event, event.shiftKey || event.ctrlKey || event.metaKey); else this.clearSelection();
                this.refresh();
                if (id) this.view.stage.focus({ preventScroll: true });
            });
            const active = id ? this.selection.has(id) : this.selection.size === 0;
            option.className = 'player-playlist-item';
            option.classList.toggle('active', active);
            option.setAttribute('aria-pressed', String(active));
        }
        const selected = this.selectedItems();
        const [item] = selected, single = selected.length === 1;
        this.takeBaseline();
        const header = document.createElement('div');
        header.className = 'visualizer-item-header';
        this.root.appendChild(header);
        const heading = document.createElement('h2');
        heading.className = 'visualizer-item-name plugin-name';
        heading.textContent = single
            ? `${layout.items.indexOf(item) + 1}. ${this.t(`visualizer.type.${item.type}`, item.type)}`
            : selected.length ? this.t('visualizer.selectedCount', '{count} items selected').replace('{count}', selected.length)
                : this.t('visualizer.background', 'Background');
        heading.title = heading.textContent;
        header.appendChild(heading);
        if (!selected.length) {
            this.effects(this.root, layout.background.effects, 'background');
            return;
        }
        const order = document.createElement('div'); order.className = 'visualizer-editor-actions'; header.appendChild(order);
        for (const [kind, key, fallback] of [['up', 'moveUp', 'Move up'], ['down', 'moveDown', 'Move down'],
            ['front', 'front', 'Bring to front'], ['back', 'back', 'Send to back']]) {
            const next = this.reorderedItems(kind);
            this.iconButton(order, kind, this.t(`visualizer.${key}`, fallback), () => this.applyOrder(next)).disabled = !next;
        }
        this.iconButton(order, 'delete', this.t('visualizer.delete', 'Delete'), () => this.deleteSelected());
        if (!single) {
            const alignment = document.createElement('div');
            alignment.className = 'visualizer-align-actions';
            this.root.appendChild(alignment);
            for (const [kind, fallback] of [['left', 'Align left edges'], ['hcenter', 'Align horizontal centers'], ['right', 'Align right edges'],
                ['top', 'Align top edges'], ['vcenter', 'Align vertical centers'], ['bottom', 'Align bottom edges']]) {
                this.iconButton(alignment, kind, this.t(`visualizer.align.${kind}`, fallback), () => this.align(kind));
            }
            // Mixed item types have no shared settings to show.
            if (!this.baseline) return;
            const note = document.createElement('p');
            note.className = 'visualizer-bulk-note';
            note.textContent = this.t('visualizer.bulkEditNote', 'Showing the settings of the first selected item. Changes apply to all selected items.');
            this.root.appendChild(note);
        }
        const properties = this.group(this.root, this.t('visualizer.properties', 'Properties'));
        if (VISUAL_TYPES.includes(item.type) && !['midi', 'midi-event-list'].includes(item.type)) {
            const channels = [['', '1–2'], ['L', 'L'], ['R', 'R'], ...Array.from({ length: 7 }, (_, i) => [`${i * 2 + 3}${i * 2 + 4}`, `${i * 2 + 3}–${i * 2 + 4}`]), ...Array.from({ length: 16 }, (_, i) => [`${i + 1}`, `${i + 1}`])];
            const midiMode = ['notes', 'live-staff', 'drums', 'guitar'].includes(baseType(item.type)) &&
                item.params.preferMidi !== false && this.hasFileMidi();
            this.field(properties, this.t('visualizer.channel', 'Channel'), 'select', item.channel || '', value => { item.channel = value || null; this.changed(); }, { values: channels, disabled: midiMode });
        }
        if (item.type === 'text') this.field(properties, this.t('visualizer.textContent', 'Text'), 'textarea', item.params.text,
            value => { item.params.text = value; this.changed(); }, { maxLength: MAX_TEXT_LENGTH, rows: 4 });
        this.styleToggles(properties, item);
        if ((VISUAL_TYPES.includes(item.type) && !NOTE_TEXT_TYPES.includes(item.type)) || item.type === 'lyrics' || item.type === 'counter') this.parameters(properties, item);
        if (item.type === 'playback-control') this.playbackParameters(properties, item);
        if (item.type === 'seek-bar') this.seekParameters(properties, item);
        if (item.type === 'video') this.videoStyle(properties, item.style);
        if (PICTURE_TYPES.includes(item.type)) this.field(properties, this.t('visualizer.style.rounded', 'Rounded corners'), 'checkbox',
            item.style.rounded, value => { item.style.rounded = value; this.changed(); });
        else if (TEXT_STYLE_TYPES.includes(item.type) && (item.type !== 'playback-control' || item.params.display !== 'icon')) this.textStyle(properties, item.style, item.type, item.params);
        else if (item.type === 'shape') this.shapeStyle(properties, item.style);
        if (!PICTURE_TYPES.includes(item.type)) this.palette(this.root, item.palette, item.type, false, item.params.preferMidi !== false);
        this.effects(this.root, item.effects, 'item', item.type);
    }

    applyParams(type, params) {
        for (const item of this.selectedItems()) {
            if (item.type === type) Object.assign(item.params, typeof params === 'function' ? params(item.params) : params);
        }
        // Every item is already written; keep the bulk edit from copying the first item's changes over them.
        this.takeBaseline();
        this.changed(true);
    }

    seekParameters(parent, item) {
        const params = item.params, label = (key, text) => this.t(`visualizer.seek.${key}`, text);
        let thumbBorderColor;
        const field = (key, text, type, options = {}) => this.field(parent, label(key, text), type, params[key], value => {
            params[key] = value;
            if (key === 'thumbBorderWidth' && thumbBorderColor) thumbBorderColor.disabled = value === 0;
            this.changed(key === 'showThumb');
        }, options);
        this.field(parent, label('preset', 'Appearance'), 'select', '', value => {
            if (!Object.hasOwn(SEEK_APPEARANCES, value)) return;
            this.applyParams(item.type, SEEK_APPEARANCES[value]);
        }, { values: [['', label('preset.custom', 'Choose a preset')], ...Object.keys(SEEK_APPEARANCES).map(key => [key, label(`preset.${key}`, key[0].toUpperCase() + key.slice(1))])] });
        field('trackColor', 'Track color', 'color');
        field('trackOpacity', 'Track opacity', 'range', { min: 0, max: 1, step: .01, unit: '%', scale: 100 });
        field('thickness', 'Track thickness', 'range', { min: 2, max: 40, step: 1, unit: 'px' });
        field('rounding', 'Rounded ends', 'checkbox');
        field('showThumb', 'Show thumb', 'checkbox');
        if (params.showThumb) {
            field('thumbShape', 'Thumb shape', 'select', { values: ['circle', 'square', 'diamond', 'bar']
                .map(key => [key, label(`thumbShape.${key}`, key[0].toUpperCase() + key.slice(1))]) });
            field('thumbSize', 'Thumb size', 'range', { min: 6, max: 64, step: 1, unit: 'px' });
            field('thumbColor', 'Thumb color', 'color');
            field('thumbBorderWidth', 'Thumb border width', 'range', { min: 0, max: 8, step: .5, unit: 'px' });
            thumbBorderColor = field('thumbBorderColor', 'Thumb border color', 'color', { disabled: params.thumbBorderWidth === 0 });
        }
    }

    playbackParameters(parent, item) {
        const params = item.params, label = (key, text) => this.t(`visualizer.playback.${key}`, text);
        const field = (key, text, type, options = {}) => this.field(parent, label(key, text), type, params[key], value => {
            params[key] = value; this.changed(['display', 'shape', 'action'].includes(key));
        }, options);
        const actions = ['Play / Pause', 'Stop', 'Previous track', 'Next track', 'Shuffle', 'Repeat'];
        field('action', 'Action', 'select', { values: PLAYBACK_ACTIONS.map((action, index) => [action, label(`action.${action}`, actions[index])]) });
        this.field(parent, label('preset', 'Appearance'), 'select', '', value => {
            if (!Object.hasOwn(PLAYBACK_APPEARANCES, value)) return;
            this.applyParams(item.type, PLAYBACK_APPEARANCES[value]);
        }, { values: [['', label('preset.custom', 'Choose a preset')], ...Object.keys(PLAYBACK_APPEARANCES).map(key => [key, label(`preset.${key}`, key[0].toUpperCase() + key.slice(1))])] });
        field('display', 'Content', 'select', { values: [['icon', 'Icon'], ['icon-label', 'Icon and label'], ['label', 'Label']].map(([key, text]) => [key, label(`display.${key}`, text)]) });
        if (params.display !== 'icon') field('label', 'Custom label', 'text', { maxLength: 80 });
        field('shape', 'Button shape', 'select', { values: [['rectangle', label('shape.rectangle', 'Rounded rectangle')], ['ellipse', label('shape.ellipse', 'Ellipse')]] });
        for (const [key, text] of [['fill', 'Fill color'], ['border', 'Border color'], ['activeColor', 'Active color']]) field(key, text, 'color');
        field('fillOpacity', 'Fill opacity', 'range', { min: 0, max: 1, step: .01, unit: '%', scale: 100 });
        field('borderWidth', 'Border width', 'range', { min: 0, max: 12, step: .5, unit: 'px' });
        if (params.shape === 'rectangle') field('radius', 'Corner radius', 'range', { min: 0, max: 200, step: 1, unit: 'px' });
        if (params.display !== 'label') field('iconSize', 'Icon size', 'range', { min: 15, max: 85, step: 1, unit: '%' });
        field('depth', 'Surface depth', 'range', { min: 0, max: 1, step: .01, unit: '%', scale: 100 });
    }

    videoStyle(parent, style) {
        const labels = { contain: 'Fit inside', cover: 'Fill and crop', stretch: 'Stretch' };
        this.field(parent, this.t('visualizer.style.fit', 'Fit'), 'select', style.fit, value => { style.fit = value; this.changed(); },
            { values: VIDEO_FITS.map(fit => [fit, this.t(`visualizer.value.video-${fit}`, labels[fit])]) });
        this.field(parent, this.t('visualizer.style.artworkFallback', 'Show artwork when there is no video'), 'checkbox',
            style.artworkFallback, value => { style.artworkFallback = value; this.changed(); });
    }

    shapeStyle(parent, style) {
        const set = key => value => { style[key] = value; this.changed(); };
        const labels = { rectangle: 'Rectangle', ellipse: 'Ellipse', triangle: 'Triangle', line: 'Line' };
        this.field(parent, this.t('visualizer.shape', 'Shape'), 'select', style.shape, value => {
            style.shape = value; this.changed(true);
        }, { values: SHAPES.map(shape => [shape, this.t(`visualizer.shape.${shape}`, labels[shape])]) });
        if (style.shape !== 'line') {
            this.field(parent, this.t('visualizer.backplateFillOpacity', 'Fill opacity'), 'range', style.fillOpacity,
                set('fillOpacity'), { min: 0, max: 1, step: 0.01, unit: '%', scale: 100 });
            this.field(parent, this.t('visualizer.backplateBorder', 'Border color'), 'color', style.borderColor, set('borderColor'));
        }
        this.field(parent, this.t('visualizer.backplateBorderWidth', 'Border width'), 'range', style.borderWidth,
            set('borderWidth'), { min: 0, max: 20, step: 0.5, unit: 'px' });
        this.field(parent, this.t('visualizer.borderOpacity', 'Border opacity'), 'range', style.borderOpacity,
            set('borderOpacity'), { min: 0, max: 1, step: 0.01, unit: '%', scale: 100 });
        if (style.shape === 'rectangle') this.field(parent, this.t('visualizer.backplateRadius', 'Corner radius'), 'range', style.radius,
            set('radius'), { min: 0, max: 200, step: 1, unit: 'px' });
    }

    textStyle(parent, style, type = null, params = null) {
        if (type === 'counter') parent = this.group(parent, this.t('visualizer.counterGroup.text', 'Text'));
        const value = key => style[key] ?? TEXT_DECORATION_DEFAULTS[key] ?? RHYTHM_BEAT_STYLE_DEFAULTS[key];
        const set = key => next => { style[key] = next; this.changed(); };
        const label = (key, fallback) => this.t(`visualizer.style.${key}`, fallback);
        const select = (group, key, fallback, values) => this.field(group, label(key, fallback), 'select', value(key), set(key),
            { values: values.map(([entry, name, key]) => [entry, this.t(key || `visualizer.value.${entry}`, name)]) });
        const range = (group, key, fallback, min, max, step = 1, unit = '', scale = 1) => this.field(group, label(key, fallback), 'range', value(key), set(key),
            { min, max, step, unit, scale });
        if (type === 'rhythm-analyzer') {
            const circle = this.group(parent, label('beatCircle', 'Beat circle'));
            range(circle, 'beatSize', 'Circle size', 10, 100, 1, '%');
            range(circle, 'beatLineWidth', 'Border width', 0, 20, 0.5, 'px');
            range(circle, 'beatFillOpacity', 'Fill opacity', 0, 1, 0.01, '%', 100);
            range(circle, 'beatHoldTime', 'Beat hold time', 0, 1000, 10, 'ms');
            range(circle, 'beatDecayTime', 'Beat decay time', 10, 2000, 10, 'ms');
            range(circle, 'beatStrokeOpacity', 'Border opacity', 0, 1, 0.01, '%', 100);
            this.field(circle, label('beatUsePalette', 'Use palette colors'), 'checkbox', value('beatUsePalette'), next => {
                style.beatUsePalette = next; this.changed(true);
            });
            for (const [key, fallback] of [['beatFillColor', 'Fill color'], ['beatStrokeColor', 'Border color']]) {
                this.field(circle, label(key, fallback), 'color', value(key), set(key), { disabled: value('beatUsePalette') });
            }
            this.field(circle, label('beatOrbitDot', 'Orbit dot'), 'checkbox', value('beatOrbitDot'), set('beatOrbitDot'));
            this.field(circle, label('beatFitBpm', 'Fit BPM inside circle'), 'checkbox', value('beatFitBpm'), set('beatFitBpm'));
        }
        select(parent, 'fontFamily', 'Font', type === 'counter' ? COUNTER_FONT_FAMILIES : FONT_FAMILIES);
        range(parent, 'fontSize', 'Text size', 8, 200, 1, 'px');
        if (type !== 'lyrics' || params?.lyricsView !== 'list' || params?.lyricsMotion !== 'smooth-horizontal') {
            select(parent, 'align', 'Alignment', [['left', 'Left'], ['center', 'Center'], ['right', 'Right']]);
        }
        if (type !== 'lyrics' || params?.lyricsView === 'line' || params?.lyricsMotion?.endsWith('-horizontal')) {
            select(parent, 'verticalAlign', 'Vertical alignment', [['top', 'Top'], ['middle', 'Middle'], ['bottom', 'Bottom']]);
        }
        range(parent, 'letterSpacing', 'Letter spacing', -20, 100, 1, 'px');
        if (type !== 'counter') select(parent, 'textCase', 'Case', [['none', 'None'],['upper', 'UPPERCASE'], ['lower', 'lowercase']]);
        const outline = this.group(parent, this.t('visualizer.style.outline', 'Outline'));
        range(outline, 'outlineWidth', 'Width', 0, 20, 0.5, 'px');
        this.field(outline, this.t('visualizer.color', 'Color'), 'color', value('outlineColor'), set('outlineColor'));
        const shadow = this.group(parent, this.t('visualizer.style.shadow', 'Shadow'));
        this.field(shadow, this.t('visualizer.color', 'Color'), 'color', value('shadowColor'), set('shadowColor'));
        this.field(shadow, label('shadowOpacity', 'Opacity'), 'range', value('shadowOpacity'), set('shadowOpacity'),
            { min: 0, max: 1, step: 0.01, unit: '%', scale: 100 });
        range(shadow, 'shadowBlur', 'Blur', 0, 50, 1, 'px');
        range(shadow, 'shadowX', 'Offset X', -50, 50, 1, 'px');
        range(shadow, 'shadowY', 'Offset Y', -50, 50, 1, 'px');
    }

    hasFileMidi() {
        // A live port can fall back to audio while this panel stays open.
        const midi = this.view?.sources?.getMidiPresentation?.();
        return midi?.hasMidi === true && !midi.live;
    }

    parameters3d(parent, item) {
        const { type, params } = item, inputs = this.inputs3d = {};
        const update = (key, value) => {
            if (key === 'layout') {
                // Judged per item: only a view still natural for its own layout follows the new one.
                this.applyParams(type, current => {
                    const natural = Object.entries(naturalView(type, current.layout)).every(([name, stored]) => current[name] === stored);
                    return { layout: value, ...(natural && naturalView(type, value)) };
                });
                return;
            }
            params[key] = value;
            const partner = adjustRangeEndpoint(item, key);
            if (partner) this.syncRangeField(inputs[partner], params[partner]);
            this.changed(REBUILD_KEYS_3D.includes(key), false, key);
        };
        let view = null;
        for (const { key, kind, values, label, when, group, min, max, step, unit, scale } of paramsOf(type)) {
            if (group === 'view' && !view) {
                view = this.group(parent, this.t('visualizer.view3d', 'View'));
                const buttons = document.createElement('div');
                buttons.className = 'visualizer-view-buttons'; view.appendChild(buttons);
                for (const button of VIEW_BUTTONS) this.button(buttons, this.t(button.label, button.id), () => this.applyParams(type, button.view));
            }
            if (when && !when(params)) continue;
            const note = key === 'mn' || key === 'mx';
            const [control, options] = {
                range: ['range', { min, max, step, unit: note ? 'MIDI' : unit, scale, hint: note ? midiNoteName : null }],
                choice: ['select', { values: values?.map(choice => [choice, this.t(`visualizer.option3d.${choice}`, choice)]) }],
                switch: ['checkbox']
            }[kind];
            inputs[key] = this.field(group === 'view' ? view : parent, this.t(label, key), control, params[key],
                value => update(key, value), options);
        }
    }

    parameters(parent, item) {
        if (is3d(item.type)) { this.parameters3d(parent, item); return; }
        const params = item.params;
        if (item.type === 'counter') {
            this.field(parent, this.t('visualizer.counterAppearance', 'Preset'), 'select', '', value => {
                applyCounterAppearance(item, value); this.changed(true);
            }, { values: [['', this.t('visualizer.counterPreset.custom', 'Choose a preset')],
                ...COUNTER_APPEARANCES.map(([key, label]) => [key, this.t(`visualizer.counterPreset.${key}`, label)])] });
            const field = (group, key, label, kind, options = {}) => this.field(group, this.t(`visualizer.param.${key}`, label), kind, params[key], value => {
                params[key] = value;
                this.changed(['counterFraction', 'counterSubsecond', 'counterMotion', 'counterBackgroundGlyphs', 'counterBoxes'].includes(key));
            }, options);
            const display = this.group(parent, this.t('visualizer.counterGroup.display', 'Display'));
            for (const [key, label] of [['counterIndex', 'Playlist index'], ['counterHours', 'Hours'], ['counterMinutes', 'Minutes'],
                ['counterSeconds', 'Seconds'], ['counterFraction', 'Subseconds']]) field(display, key, label, 'checkbox');
            field(display, 'counterSubsecond', 'Subsecond format', 'select', { disabled: !params.counterFraction, values: [
                ['milliseconds', this.t('visualizer.paramChoice.counterMilliseconds', 'Decimal')],
                ['frames', this.t('visualizer.paramChoice.counterFrames', 'Frames')]
            ] });
            field(display, 'counterDigits', 'Fraction digits', 'range', { min: 1, max: 4, step: 1,
                disabled: !params.counterFraction || params.counterSubsecond === 'frames' });
            field(display, 'counterFps', 'Frame rate', 'range', { min: 1, max: 120, step: 1,
                disabled: !params.counterFraction || params.counterSubsecond !== 'frames' });
            field(display, 'counterWholeDigits', 'Minimum digits', 'range', { min: 1, max: 8, step: 1 });
            field(display, 'counterZeroPad', 'Leading zeros', 'checkbox');
            const separators = this.group(parent, this.t('visualizer.counterGroup.separators', 'Separators'));
            for (const [key, label] of [['counterTimeSeparator', 'Time'], ['counterFractionSeparator', 'Subseconds'],
                ['counterIndexSeparator', 'Index']]) field(separators, key, label, 'text', { maxLength: 8 });
            const transition = this.group(parent, this.t('visualizer.counterGroup.transition', 'Transition'));
            field(transition, 'counterMotion', 'Style', 'select', { values: [
                ['static', this.t('visualizer.paramChoice.counterStatic', 'None')],
                ['tape', this.t('visualizer.paramChoice.counterTape', 'Roll')],
                ['flip', this.t('visualizer.paramChoice.counterFlip', 'Flip')],
                ['crossfade', this.t('visualizer.paramChoice.counterCrossfade', 'Crossfade')]
            ] });
            field(transition, 'counterDuration', 'Duration', 'range', { min: 0, max: 1000, step: 10, unit: 'ms',
                disabled: !['flip', 'crossfade'].includes(params.counterMotion) });
            const background = this.group(parent, this.t('visualizer.counterGroup.background', 'Background'));
            field(background, 'counterBackgroundGlyphs', 'Pattern', 'select', { values: [
                ['none', this.t('visualizer.counterBackground.none', 'None')],
                ['full', this.t('visualizer.counterBackground.full', 'Full pattern')],
                ['all', this.t('visualizer.counterBackground.all', 'All digits')]
            ] });
            field(background, 'counterBackgroundOpacity', 'Opacity', 'range', { min: 0, max: 1, step: .01, unit: '%', scale: 100,
                disabled: params.counterBackgroundGlyphs === 'none' });
            field(background, 'counterBackgroundColor', 'Color', 'color', { disabled: params.counterBackgroundGlyphs === 'none' });
            const windows = this.group(parent, this.t('visualizer.counterGroup.windows', 'Digit windows'));
            field(windows, 'counterBoxes', 'Show', 'checkbox');
            for (const [key, label] of [['counterBoxColor', 'Border color'], ['counterBoxFill', 'Fill color']]) {
                field(windows, key, label, 'color', { disabled: !params.counterBoxes });
            }
            field(windows, 'counterBoxWidth', 'Border width', 'range', { min: 0, max: 10, step: .5, unit: 'px', disabled: !params.counterBoxes });
            field(windows, 'counterBoxOpacity', 'Fill opacity', 'range', { min: 0, max: 1, step: .01, unit: '%', scale: 100, disabled: !params.counterBoxes });
            field(windows, 'counterBoxRadius', 'Corner radius', 'range', { min: 0, max: 20, step: 1, unit: 'px', disabled: !params.counterBoxes });
            field(windows, 'counterWindowShading', 'Inset shading', 'checkbox', { disabled: !params.counterBoxes });
            return;
        }
        const analogMeter = item.type === 'analog-meter';
        const supportsMidi = ['notes', 'live-staff', 'drums', 'guitar', 'rhythm-analyzer'].includes(item.type);
        const midiMode = supportsMidi && params.preferMidi !== false && this.hasFileMidi();
        if (supportsMidi) this.field(parent, this.t('visualizer.param.preferMidi', 'Prefer MIDI'), 'checkbox',
            params.preferMidi !== false, value => { params.preferMidi = value; this.changed(true); });
        const rhythm = item.type === 'rhythm-analyzer';
        const staff = item.type === 'live-staff';
        const guitar = item.type === 'guitar';
        const drums = item.type === 'drums';
        const lyrics = item.type === 'lyrics';
        const update = (key, value) => {
            if (key === 'lyricsPart') params.lyricsVerse = '';
            params[key] = key === 'pt' || (item.type === 'chroma' && key === 'dm') ||
                (analogMeter && ['sc', 'ln', 'ls', 'dc'].includes(key)) || (rhythm && key === 'sp') || (guitar && key === 'ro') ? Number(value) : value;
            // Mode, Detector, and dial choices decide which Analog Meter parameters apply; Peak toggles Peak Hold/Fall Time;
            // a fixed Root enables the Scale Guide.
            this.changed((analogMeter && ['md', 'sc', 'de', 'dc'].includes(key)) || (item.type === 'stereo' && key === 'dm') || key === 'pk' || (guitar && key === 'ro') || key === 'lyricsView' || key === 'lyricsMotion' || key === 'lyricsPart' ||
                (item.type === 'midi' && ['showControllers', 'knobStyle', 'flashChanges', 'keyboardColor', 'showKeyboard', 'showLevel'].includes(key)));
        };
        const disabled = key => (midiMode && (guitar || staff) && ['th', 'cf', 'pitchContour'].includes(key)) ||
            (analogMeter && params.md === 'Custom' && key !== 'md' && !(window.AnalogMeterPlugin?.isParameterActive(key, params) ?? true));
        const select = (key, label, values) => this.field(parent, this.t(`visualizer.param.${key}`, label), 'select', params[key], value => update(key, value), { values, disabled: disabled(key) });
        const orientation = () => select('orientation', 'Orientation', [
            ['horizontal', this.t('visualizer.paramChoice.Horizontal', 'Horizontal')],
            ['vertical', this.t('visualizer.paramChoice.Vertical', 'Vertical')]
        ]);
        const range = (key, label, min, max, step, unit = '', scale = 1, hint = null) => this.field(parent, this.t(`visualizer.param.${key}`, label), 'range', params[key], value => update(key, value), { min, max, step, unit, scale, hint, disabled: disabled(key) });
        const check = (key, label) => this.field(parent, this.t(`visualizer.param.${key}`, label), 'checkbox', params[key], value => update(key, value), { disabled: midiMode && disabled(key) });
        if (item.type === 'midi-event-list') {
            const label = (key, fallback) => this.t(`visualizer.eventList.${key}`, fallback);
            this.field(parent, label('scrollMode', 'Scroll mode'), 'select', params.scrollMode,
                value => update('scrollMode', value), { values: [
                    ['row', label('row', 'Row')], ['smooth', label('smooth', 'Smooth')]
                ] });
            this.field(parent, label('fontFamily', 'Font'), 'select', params.fontFamily,
                value => update('fontFamily', value), { values: FONT_FAMILIES.map(([family, name, key]) =>
                    [family, this.t(key || `visualizer.value.${family}`, name)]) });
            this.field(parent, label('fontSize', 'Text size'), 'range', params.fontSize,
                value => update('fontSize', value), { min: 8, max: 32, step: 1, unit: 'px' });
            this.field(parent, label('rowSpacing', 'Row spacing'), 'range', params.rowSpacing,
                value => update('rowSpacing', value), { min: 1, max: 3, step: .05, unit: '%', scale: 100 });
            return;
        }
        if (item.type === 'midi') {
            const labels = (key, fallback) => this.t(`visualizer.midi.${key}`, fallback);
            const channelFields = {};
            for (const [key, fallback] of [['channelStart', 'First channel'], ['channelEnd', 'Last channel']]) {
                channelFields[key] = this.field(parent, labels(key, fallback), 'range', params[key], value => {
                    params[key] = Math.round(value);
                    if (params.channelStart > params.channelEnd) {
                        const other = key === 'channelStart' ? 'channelEnd' : 'channelStart';
                        params[other] = params[key];
                        this.syncRangeField(channelFields[other], params[other]);
                    }
                    this.changed(false, false, key);
                }, { min: 1, max: 16, step: 1 });
            }
            for (const [key, fallback] of [['showPatch', 'Patch'], ['showKeyboard', 'Sounding notes'],
                ['showLevel', 'Level'], ['showControllers', 'Controllers'], ['showState', 'Mute and Solo'],
                ['showVoices', 'Voices']]) {
                this.field(parent, labels(key, fallback), 'checkbox', params[key], value => update(key, value));
            }
            this.field(parent, labels('knobValuePosition', 'Values'), 'select', params.knobValuePosition,
                value => update('knobValuePosition', value), { disabled: !params.showControllers,
                    values: [['right', labels('right', 'Right')], ['below', labels('below', 'Below')],
                        ['none', labels('none', 'None (knobs only)')]] });
            this.field(parent, labels('knobSize', 'Knob size'), 'range', params.knobSize,
                value => update('knobSize', value), { min: 50, max: 150, step: 5, unit: '%', disabled: !params.showControllers });
            this.field(parent, labels('knobStyle', 'Knob style'), 'select', params.knobStyle,
                value => update('knobStyle', value), { disabled: !params.showControllers,
                    values: [['filled', labels('filled', 'Filled')], ['outline', labels('outline', 'Outline')]] });
            for (const [key, fallback] of [['knobFillColor', 'Knob fill'], ['knobOutlineColor', 'Knob outline'],
                ['knobIndicatorColor', 'Knob indicator']]) {
                this.field(parent, labels(key, fallback), 'color', params[key], value => update(key, value),
                    { disabled: !params.showControllers || key === 'knobFillColor' && params.knobStyle !== 'filled' });
            }
            this.field(parent, labels('flashChanges', 'Flash on MIDI changes'), 'checkbox', params.flashChanges,
                value => update('flashChanges', value));
            this.field(parent, labels('flashColor', 'Flash color'), 'color', params.flashColor,
                value => update('flashColor', value), { disabled: !params.flashChanges });
            this.field(parent, labels('keyboardColor', 'Keyboard color'), 'select', params.keyboardColor,
                value => update('keyboardColor', value), { values: [
                    ['normal', labels('normal', 'Normal')], ['channel', labels('channel', 'Channel')],
                    ['rainbow', this.t('visualizer.noteColors', 'Note Colors')] ] });
            this.field(parent, labels('keyboardActiveColor', 'Sounding key color'), 'color', params.keyboardActiveColor,
                value => update('keyboardActiveColor', value), { disabled: !params.showKeyboard || params.keyboardColor !== 'normal' });
            this.field(parent, labels('fontFamily', 'Font'), 'select', params.fontFamily,
                value => update('fontFamily', value), { values: FONT_FAMILIES.map(([family, name, key]) =>
                    [family, this.t(key || `visualizer.value.${family}`, name)]) });
            this.field(parent, labels('fontSize', 'Text size'), 'range', params.fontSize,
                value => update('fontSize', value), { min: 8, max: 24, step: 1, unit: 'px' });
            if (params.showLevel) {
                const level = this.group(parent, this.t('visualizer.type.level-meter', 'Level Meter'));
                this.parameters(level, { type: 'level-meter', params: params.levelMeter });
                this.palette(level, params.levelPalette, 'level-meter', false, true, null);
            }
            return;
        }
        if (lyrics) {
            const score = this.view?.sources?.getMidiPresentation?.()?.timeline?.lyrics;
            if (score?.source === 'musicxml' || params.lyricsPart || params.lyricsVerse) {
                const auto = ['', this.t('visualizer.paramChoice.lyricsAuto', 'Automatic')];
                const parts = [...new Set((score?.cues || []).map(cue => cue.part))];
                if (params.lyricsPart && !parts.includes(params.lyricsPart)) parts.push(params.lyricsPart);
                select('lyricsPart', 'Part', [auto, ...parts.map(part => [part,
                    score?.parts?.find(entry => entry.id === part)?.name || part])]);
                const selectedPart = params.lyricsPart || parts[0];
                const verses = [...new Set((score?.cues || []).filter(cue => cue.part === selectedPart).map(cue => cue.verse))];
                if (params.lyricsVerse && !verses.includes(params.lyricsVerse)) verses.push(params.lyricsVerse);
                select('lyricsVerse', 'Verse', [auto, ...verses.map(verse => [verse, verse])]);
            }
            select('lyricsView', 'View', [['list', this.t('visualizer.paramChoice.lyricsList', 'List')],
                ['line', this.t('visualizer.paramChoice.lyricsLine', 'Single line')]]);
            if (params.lyricsView === 'line') check('lyricsNext', 'Show next line');
            else {
                select('lyricsMotion', 'Scroll', [['smooth', this.t('visualizer.paramChoice.lyricsSmooth', 'Scroll (vertical)')],
                    ['step', this.t('visualizer.paramChoice.lyricsStep', 'Step (vertical)')],
                    ['smooth-horizontal', this.t('visualizer.paramChoice.lyricsSmoothHorizontal', 'Scroll (horizontal)')],
                    ['step-horizontal', this.t('visualizer.paramChoice.lyricsStepHorizontal', 'Step (horizontal)')]]);
                if (params.lyricsMotion === 'step' || params.lyricsMotion === 'step-horizontal') {
                    range('lyricsStepDuration', 'Step transition time', 0, 2, 0.01, 's');
                }
                range('lyricsPosition', 'Current line position', 0, 100, 1, '%', 1, () =>
                    params.lyricsMotion.endsWith('-horizontal')
                        ? this.t('visualizer.hint.lyricsPositionHorizontal', '0%: left; 50%: center; 100%: right. Sets the horizontal position of the current line.')
                        : this.t('visualizer.hint.lyricsPosition', '0%: top; 50%: center; 100%: bottom. Move up to see more upcoming lines or down to see more previous lines.'));
            }
            range('lyricsLineSpacing', 'Line spacing', 0.5, 3, 0.05, '%', 100);
            check('lyricsRuby', 'Readings');
            check('lyricsWordFill', 'Word highlight');
            range('lyricsOffset', 'Offset', -10, 10, 0.05, 's');
            range('lyricsFadeIn', 'Fade-in time', 0, 10, 0.1, 's');
            range('lyricsFadeOut', 'Fade-out time', 0, 10, 0.1, 's');
        }
        // Integer range endpoints; an endpoint dragged past its partner carries the partner along.
        const rangePair = (entries, unit = '') => {
            const sliders = {};
            for (const [key, label, min, max, labelKey = key] of entries) {
                sliders[key] = this.field(parent, this.t(`visualizer.param.${labelKey}`, label), 'range', params[key], value => {
                    params[key] = Math.round(value);
                    const otherKey = adjustRangeEndpoint(item, key);
                    if (otherKey) {
                        this.syncRangeField(sliders[otherKey], params[otherKey]);
                    }
                    this.changed(false, false, key);
                }, { min, max, step: 1, unit, format: value => String(Math.round(value)) });
            }
        };
        // Bar segment size in dB; 0 draws continuous bars.
        const stepHint = value => value > 0 ? `${value.toFixed(1)} dB` : this.t('visualizer.value.continuous', 'Continuous');
        // Peak Hold and Peak Fall Time only matter while the peak indicator (pk) is shown.
        const peakControls = (fallMin = 0.1) => {
            check('pk', 'Peak');
            if (params.pk) {
                range('ph', 'Peak Hold', 0, 10, 0.1, 's');
                range('pf', 'Peak Fall Time', fallMin, 10, 0.1, 's');
            }
        };
        if (item.type === 'spectrum' || item.type === 'spectrogram') {
            range('dr', 'DB Range', -144, -48, 1, 'dB');
            select('pt', 'Points', Array.from({ length: 7 }, (_, index) => [String(index + 8), String(2 ** (index + 8))]));
            select('sc', 'Frequency Scale', [['log', this.t('visualizer.paramChoice.log', 'Log')], ['log-hq', this.t('visualizer.paramChoice.log-hq', 'Log (HQ)')], ['linear', this.t('visualizer.paramChoice.linear', 'Linear')]]);
            check('kb', 'Keyboard');
            // 100% is half the length of real piano keys; 200% is the real proportion.
            range('kl', 'Keyboard Length', 50, 200, 5, '%');
            range('mf', 'Max Frequency', 1000, 40000, 1000, 'kHz', .001);
            if (item.type === 'spectrum') {
                // Bar-only controls toggle in place, so dragging a slider never rebuilds the panel.
                const disabled = () => ({ bars: params.dm !== 'bar', quantize: params.dm !== 'bar' || params.ds === 0 });
                let bands, segment, quantize;
                const syncBarFields = () => {
                    const state = disabled();
                    for (const input of [bands, segment]) {
                        input.disabled = state.bars;
                        this.rangeControls.get(input).valueInput.disabled = state.bars;
                    }
                    quantize.disabled = state.quantize;
                };
                this.field(parent, this.t('visualizer.param.dm', 'Display'), 'select', params.dm, value => {
                    update('dm', value);
                    syncBarFields();
                }, { values: [['line', this.t('visualizer.paramChoice.line', 'Line')],
                    ['bar', this.t('visualizer.paramChoice.bar', 'Bar')]] });
                bands = this.field(parent, this.t('visualizer.param.bc', 'Bands'), 'range', params.bc,
                    value => update('bc', value), { min: 8, max: 128, step: 1, disabled: disabled().bars });
                segment = this.field(parent, this.t('visualizer.param.ds', 'dB per Segment'), 'range', params.ds, value => {
                    update('ds', value);
                    syncBarFields();
                }, { min: 0, max: 12, step: 0.5, unit: 'dB', hint: stepHint, disabled: disabled().bars });
                quantize = this.field(parent, this.t('visualizer.param.quantizeBars', 'Quantize'),
                    'checkbox', params.quantizeBars, value => update('quantizeBars', value),
                    { disabled: disabled().quantize });
                orientation();
                range('sm', 'Smoothing', 0, 1, 0.01, 'oct');
                range('cf', 'Fall Time', 0, 5, 0.05, 's');
                peakControls();
            }
        } else if (item.type === 'stereo') {
            range('wt', 'Window', 0.01, 1, 0.001, 'ms', 1000);
            select('dm', 'Display', [
                ['classic', this.t('visualizer.paramChoice.classicDots', 'Classic dots')],
                ['dots', this.t('visualizer.paramChoice.crtDots', 'CRT dots')],
                ['lissajous', this.t('visualizer.paramChoice.crtLissajous', 'CRT Lissajous')]
            ]);
            if (params.dm !== 'classic') {
                this.field(parent, this.t('visualizer.param.traceDecay', 'Decay'), 'range', params.dc,
                    value => update('dc', value), { min: 1, max: 1000, step: 1, unit: 'ms' });
            }
            peakControls(1);
            check('showCorrelation', 'Correlation');
            check('showBalance', 'Balance');
        } else if (item.type === 'oscilloscope') {
            range('dt', 'Display Time', 0.001, 10, 0.001, 'ms', 1000);
            select('tm', 'Trigger Mode', ['Auto', 'Normal', 'Off'].map(value =>
                [value, this.t(`visualizer.paramChoice.${value}`, value)]));
            range('tl', 'Trigger Level', -1, 1, 0.01, '');
            select('te', 'Trigger Edge', ['Rising', 'Falling'].map(value =>
                [value, this.t(`visualizer.paramChoice.${value}`, value)]));
            range('ho', 'Holdoff', 0.0001, 0.01, 0.0001, 'ms', 1000);
            range('dl', 'Display Level', -96, 0, 1, 'dB');
            range('vo', 'Vertical Offset', -1, 1, 0.01, '');
        } else if (item.type === 'level-meter') {
            range('dr', 'DB Range', -144, -48, 1, 'dB');
            orientation();
            range('ds', 'dB per Segment', 0, 12, 0.5, 'dB', 1, stepHint);
            check('showLevelValues', 'Level values');
            range('cf', 'Fall Time', 0, 5, 0.05, 's');
            peakControls();
        } else if (item.type === 'notes' || staff) {
            if (staff) {
                select('staff', 'Staff', ['grand', 'continuous', 'treble', 'bass'].map(key => [key, this.t(`visualizer.staff.${key}`, key)]));
                select('spelling', 'Accidentals', [['auto', this.t('visualizer.staff.auto', 'Automatic')],
                    ['signature', this.t('visualizer.staff.signature', 'Key signature')], ['sharp', '♯'], ['flat', '♭']]);
                range('th', 'Threshold', 0.1, 0.9, 0.05, '%', 100);
                range('headSize', 'Notehead size', 60, 130, 5, '%');
                range('trailWidth', 'Sustain line width', 0, 200, 5, '%');
                check('pitchContour', 'Pitch contour');
                check('chordLane', 'Scrolling chord names');
                range('staffOpacity', 'Staff line opacity', 0, 100, 5, '%');
                check('playhead', 'Playhead');
            } else {
                select('pr', 'Pitch Resolution', [['Semitone', this.t('visualizer.paramChoice.Semitone', '1/12 Octave')], ['High', this.t('visualizer.paramChoice.High', 'High')]]);
                select('ly', 'Layout', [['Horizontal', this.t('visualizer.paramChoice.Horizontal', 'Horizontal')], ['Vertical', this.t('visualizer.paramChoice.Vertical', 'Vertical')]]);
                check('ck', 'Chords & Key');
            }
            check('vl', 'Volume');
            range('ts', 'Time Span', 1, 10, 1, 's');
            const noteSliders = {};
            for (const [key, label] of [['mn', 'Lowest note'], ['mx', 'Highest note']]) {
                noteSliders[key] = this.field(parent, this.t(`visualizer.param.${key}`, label), 'range', params[key], value => {
                    const midi = Math.max(21, Math.min(108, Math.round(value)));
                    params[key] = midi;
                    const otherKey = adjustRangeEndpoint(item, key);
                    if (otherKey) {
                        this.syncRangeField(noteSliders[otherKey], midi);
                    }
                    this.changed(false, false, key);
                }, { min: 21, max: 108, step: 1, unit: 'MIDI',
                    format: value => String(Math.round(value)), hint: value => midiNoteName(Math.round(value)) });
            }
            if (staff) return;
            check('kb', 'Keyboard');
            // 100% is half the length of real piano keys; 200% is the real proportion.
            range('kl', 'Keyboard Length', 50, 200, 5, '%');
        } else if (guitar) {
            const preset = Object.keys(GUITAR_TUNINGS).find(key => GUITAR_TUNINGS[key].join() === params.tn.join()) ?? 'custom';
            this.field(parent, this.t('visualizer.param.tn', 'Tuning'), 'select', preset, value => {
                if (value === 'custom') return;
                params.tn = [...GUITAR_TUNINGS[value]];
                this.changed(true);
            }, { values: [...Object.entries(GUITAR_TUNING_LABELS).map(([key, label]) =>
                [key, this.t(`visualizer.guitarTuning.${key}`, label)]), ['custom', this.t('visualizer.guitarTuning.custom', 'Custom')]] });
            // Open strings from the string drawn at the bottom; invalid text restores the current tuning.
            this.field(parent, this.t('visualizer.param.openStrings', 'Open Strings'), 'text', params.tn.map(midiNoteName).join(' '), value => {
                const tuning = value.trim().split(/[\s,]+/).map(parseNoteName);
                if (tuning.length <= 10 && tuning.every(midi => midi >= 21 && midi <= 108)) params.tn = tuning;
                this.changed(true);
            });
            rangePair([['fm', 'Lowest Fret', 0, 24], ['fx', 'Highest Fret', 0, 24]]);
            range('cp', 'Capo', 0, 12, 1, '', 1, value => value ? String(value) : this.t('visualizer.value.none', 'None'));
            select('pm', 'Positions', [['all', this.t('visualizer.guitar.all', 'All Positions')],
                ['shape', this.t('visualizer.guitar.shape', 'One Shape')],
                ['shape-dim', this.t('visualizer.guitar.shape-dim', 'One Shape + Alternatives')],
                ['chord', this.t('visualizer.guitar.chord', 'Chord')]]);
            select('lb', 'Note Labels', [['none', this.t('visualizer.value.none', 'None')],
                ['sharp', this.t('visualizer.guitar.sharp', 'Note Names (♯)')],
                ['flat', this.t('visualizer.guitar.flat', 'Note Names (♭)')],
                ['detected', this.t('visualizer.guitar.detected', 'Note Names (Detected Scale)')],
                ['interval', this.t('visualizer.guitar.interval', 'Intervals')]]);
            select('ro', 'Root', [['-1', this.t('visualizer.guitar.auto', 'Auto (Lowest Note)')],
                ...NOTE_NAMES.map((name, index) => [String(index), name])]);
            if (params.ro >= 0) select('sk', 'Scale Guide', [['none', this.t('visualizer.value.none', 'None')],
                ...Object.keys(GUITAR_SCALES).map(key => [key, this.t(`visualizer.guitar.${key}`, GUITAR_SCALE_LABELS[key])])]);
            range('th', 'Threshold', 0.1, 0.9, 0.05, '%', 100);
            range('cf', 'Fall Time', 0, 2, 0.05, 's');
            select('ly', 'Layout', [['Horizontal', this.t('visualizer.paramChoice.Horizontal', 'Horizontal')], ['Vertical', this.t('visualizer.paramChoice.Vertical', 'Vertical')]]);
            check('vs', 'Size by Volume');
            check('fl', 'Fretless');
            check('rs', 'Realistic Fret Spacing');
            check('fb', 'Fretboard Fill');
            check('mk', 'Fret Markers');
            check('fn', 'Fret Numbers');
            check('sn', 'String Names');
        } else if (item.type === 'chroma') {
            select('dm', 'Display', [['0', this.t('visualizer.value.dots', 'Dots')], ['1', this.t('visualizer.value.fill', 'Fill')]]);
            rangePair([['lo', 'Lowest Octave', 1, 8], ['hi', 'Highest Octave', 1, 9]]);
            range('ft', 'Frequency Tilt', -6, 6, 0.5, 'dB/oct');
            range('lr', 'Level Range', 6, 96, 1, 'dB');
            range('df', 'Display Floor', -120, -24, 1, 'dB');
            range('cf', 'Fall Time', 0, 5, 0.05, 's');
        } else if (item.type === 'phase') {
            select('ax', 'X Axis', [['phase', this.t('visualizer.paramChoice.phase', 'Phase')],
                ['balance', this.t('visualizer.paramChoice.balance', 'Balance')]]);
            range('dr', 'DB Range', -96, -24, 6, 'dB');
            range('ml', 'Reference Floor', -120, -24, 1, 'dB');
            range('pe', 'Persistence', 0.1, 2, 0.1, 's');
        } else if (analogMeter) {
            // Before the effect script loads every parameter is shown; the next rebuild applies its visibility rules.
            const visible = key => window.AnalogMeterPlugin?.isParameterVisible(key, params) ?? true;
            const choices = labels => labels.map((label, index) => [String(index),
                this.t(`visualizer.paramChoice.${label.replace(/ /g, '-').replace('+', '')}`, label)]);
            select('md', 'Mode', ['VU', 'PPM', 'RMS', 'Sample Peak', 'True Peak', 'Loudness', 'Custom'].map(value =>
                [value, this.t(`visualizer.paramChoice.${value.replace(/ /g, '-')}`, value)]));
            if (visible('de')) select('de', 'Detector', ['Average Rectified', 'RMS', 'Sample Peak', 'True Peak'].map(value =>
                [value, this.t(`visualizer.paramChoice.${value.replace(/ /g, '-')}`, value)]));
            if (visible('it')) range('it', 'Integration', 0.05, 3, 0.01, 's');
            if (visible('at')) range('at', 'Attack', 1, 20, 0.1, 'ms');
            if (visible('rt')) range('rt', 'Release', 0.1, 5, 0.01, 's');
            if (visible('nr')) range('nr', 'Needle Response', 1, 3000, 1, 'ms');
            if (visible('os')) range('os', 'Overshoot', 0, 25, 0.05, '%');
            if (visible('dc')) select('dc', 'Dial', choices(['VU', 'DIN', 'BBC', 'dB', 'dBFS']));
            if (visible('rl')) range('rl', 'Reference', -30, 0, 1, 'dBFS');
            if (visible('rg')) range('rg', 'Range', 20, 60, 1, 'dB');
            if (visible('sc')) this.field(parent, this.t('visualizer.param.meterScale', 'PPM Scale'), 'select',
                params.sc, value => update('sc', value), { values: choices(['DIN', 'BBC', 'dB']) });
            if (visible('ph')) range('ph', 'Peak Hold', 0, 10, 0.1, 's');
            if (visible('ln')) select('ln', 'Needle', choices(['Momentary', 'Short-term']));
            if (visible('tg')) range('tg', 'Target', -36, -10, 1, 'LUFS');
            if (visible('ls')) select('ls', 'Scale', choices(['EBU +9', 'EBU +18']));
            this.meterAppearance(parent, item);
        } else if (drums) {
            range('yaw', 'Viewing angle', -180, 180, 1, '°');
            range('elevation', 'Elevation', 5, 80, 1, '°');
            for (const [key, label] of [['shellColor', 'Shell color'], ['cymbalColor', 'Cymbal color'],
                ['hardwareColor', 'Hardware color'], ['headColor', 'Drumhead color']]) {
                this.field(parent, this.t(`visualizer.param.${key}`, label), 'color', params[key], value => update(key, value));
            }
        } else if (rhythm) {
            select('dm', 'Display', [['band', this.t('visualizer.paramChoice.Frequency-bands', 'Frequency bands')],
                ['drums', this.t('visualizer.paramChoice.Drums', 'Drums')]]);
            rangePair([['mn', 'Min BPM', 40, 192, 'bpmMin'], ['mx', 'Max BPM', 50, 240, 'bpmMax']],
                'BPM');
            select('sp', 'Span (beats)', RHYTHM_SPANS.map(value => [String(value), String(value)]));
            check('showBeat', 'Beat');
            check('showBpm', 'BPM');
            check('vt', 'Tempogram');
            check('vm', 'Timing lanes');
            check('ve', 'Echo rows');
            // 'vl' already labels the Notes item's Volume checkbox; the lens checkbox uses its own label key.
            this.field(parent, this.t('visualizer.param.beatLens', 'Beat lens'), 'checkbox', params.vl, value => update('vl', value), { disabled: disabled('vl') });
        } else if (item.type === 'tuning-meter') {
            range('rf', 'Reference A4', 400, 480, 1, 'Hz');
            range('av', 'Averaging Time', 2, 60, 1, 's');
            check('showReadout', 'Numeric reading');
        }
        if (['spectrum', 'spectrogram', 'stereo'].includes(item.type)) range('gainDb', 'Input gain', -24, 24, 1, 'dB');
        if (guitar || drums || lyrics) return;
        check('showAxes', 'Axes and grid');
        check('showAxisNumbers', 'Axis labels and numbers');
    }

    meterAppearance(parent, item) {
        const params = item.params;
        const custom = params.md === 'Custom';
        const vuDial = window.AnalogMeterPlugin?.usesVuDial(params) ?? false;
        const group = (key, label) => this.group(parent, this.t(`visualizer.meter.${key}`, label));
        const field = (parent, key, label, type, options = {}) => this.field(parent,
            this.t(`visualizer.param.${key}`, label), type, params[key], value => {
                params[key] = value; this.changed(key === 'needleTip');
            }, { ...options, disabled: custom && (key === 'arrowAspect' ? params.needleTip !== 'arrow'
                : ['showPercent', 'readoutUnit'].includes(key) && !vuDial) });
        const range = (parent, key, label, min, max, step = 1, unit = '', scale = 1) =>
            field(parent, key, label, 'range', { min, max, step, unit, scale });
        const check = (parent, key, label) => field(parent, key, label, 'checkbox');
        const select = (parent, key, label, entries) => field(parent, key, label, 'select', {
            values: entries.map(([value, label]) => [value, this.t(`visualizer.meter.${value}`, label)])
        });
        const geometry = group('dial', 'Dial geometry');
        range(geometry, 'dialCurvature', 'Dial curvature', 0, 1, 0.01, '%', 100);
        range(geometry, 'dialSweep', 'Dial sweep', 30, 160, 1, '°');
        range(geometry, 'pivotOffset', 'Pivot below dial', 0, 100, 1, '%');
        const needle = group('needle', 'Needle appearance');
        range(needle, 'needleStart', 'Hidden needle base', 0, 90, 1, '%');
        range(needle, 'needleLength', 'Needle length', 50, 120, 1, '%');
        range(needle, 'needleWidth', 'Needle width', 0.5, 8, 0.5, 'px');
        select(needle, 'needleTip', 'Needle tip', [['line', 'Line'], ['taper', 'Tapered'], ['arrow', 'Arrow']]);
        if (custom || params.needleTip === 'arrow') range(needle, 'arrowAspect', 'Arrow tip aspect ratio', 0.25, 4, 0.05,
            ':1');
        range(needle, 'hubSize', 'Pivot hub size', 0, 20, 0.5, 'px');
        const labels = group('labels', 'Dial labels');
        for (const [key, label] of [['showReadout', 'Numeric reading'], ['showChannel', 'Channel heading'],
            ['showMode', 'Mode heading'], ['showSigns', '− / + marks'], ['positiveLabels', 'Positive value signs'],
            ['showRedZone', 'Red zone']]) check(labels, key, label);
        if (custom || vuDial) {
            check(labels, 'showPercent', 'Secondary % scale');
            select(labels, 'readoutUnit', 'Reading unit', [['scale', 'Scale unit'], ['percent', 'Percent']]);
        }
        const face = group('face', 'Meter face');
        select(face, 'faceShape', 'Window shape', [['rectangle', 'Rectangle'], ['ellipse', 'Ellipse'], ['circle', 'Circle']]);
        field(face, 'faceColor', 'Face color', 'color');
        range(face, 'faceOpacity', 'Face opacity', 0, 1, 0.01, '%', 100);
        field(face, 'faceBorderColor', 'Face border color', 'color');
        range(face, 'faceBorderWidth', 'Face border width', 0, 20, 0.5, 'px');
        range(face, 'vignette', 'Vignette', 0, 1, 0.01, '%', 100);
    }

    palette(parent, palette, itemType = null, disabled = false, preferMidi = true, title = this.t('visualizer.palette', 'Palette')) {
        const group = title === null ? parent : this.group(parent, title);
        const octave = ['notes', 'live-staff', 'guitar', 'chroma'].includes(baseType(itemType));
        if (itemType) {
            const labels = {
                solid: this.t('visualizer.solid', 'Solid'),
                gradient: this.t('visualizer.gradient', 'Gradient'),
                'note-colors': this.t('visualizer.noteColors', 'Note Colors'),
                'channel-colors': this.t('visualizer.channelColors', 'Channel Colors'),
                heatmap: this.t('visualizer.heatmap', 'Heatmap')
            };
            const modes = paletteModesForType(itemType)
                .filter(mode => mode !== 'channel-colors' || preferMidi).map(mode => [mode, labels[mode]]);
            const selectedMode = palette.mode === 'channel-colors' && !preferMidi ? 'solid' : palette.mode;
            this.field(group, this.t('visualizer.colorMode', 'Color mode'), 'select', selectedMode, value => {
                if (value === 'gradient' && palette.direction === undefined && !GRADIENT_DIRECTION_TYPES.includes(itemType))
                    palette.direction = 'linear';
                palette.mode = value; this.changed(true);
            }, { values: modes });
            if (palette.mode === 'solid' || palette.mode === 'channel-colors') {
                this.field(group, this.t('visualizer.color', 'Color'), 'color', palette.color,
                    value => { palette.color = value; this.changed(); });
                return;
            }
            if (palette.mode !== 'gradient') return;
        }
        if (is3d(itemType)) {
            const { directions } = TYPES_3D[itemType];
            this.field(group, this.t('visualizer.gradientDirection', 'Gradient direction'), 'radio', palette.direction, value => {
                palette.direction = value; this.changed(true);
            }, { values: directions.map(direction => [direction, this.t(`visualizer.gradientDirection.${direction}`, direction)]) });
        } else if (itemType) {
            const frequency = GRADIENT_DIRECTION_TYPES.includes(itemType);
            this.field(group, this.t('visualizer.gradientDirection', 'Gradient direction'), 'radio', palette.direction ?? (frequency ? 'frequency' : 'linear'), value => {
                palette.direction = value; this.changed(true);
            }, { values: [
                ...(frequency ? [
                    ['frequency', this.t('visualizer.gradientDirection.frequency', 'Frequency')],
                    ['intensity', this.t('visualizer.gradientDirection.intensity', 'Intensity')]
                ] : [['linear', this.t('visualizer.gradientDirection.linear', 'Linear')]]),
                ['radial', this.t('visualizer.gradientDirection.radial', 'Radial')]
            ] });
            if (palette.direction !== 'radial') this.field(group, this.t('visualizer.gradientAngle', 'Gradient angle (°)'), 'range', palette.angle ?? 0, value => {
                palette.angle = value;
                if (!frequency) palette.direction = 'linear';
                this.changed();
            }, { min: -180, max: 180, step: 1, unit: '°' });
        }
        const presetRow = document.createElement('div');
        presetRow.className = 'visualizer-select-action-row'; group.appendChild(presetRow);
        const presets = byLabel(GRADIENT_PRESETS.map(({ id, name }) => [id, name]));
        this.gradientSelections ||= new WeakMap();
        const selectedPreset = this.gradientSelections.get(palette) ?? presets[0][0];
        const choices = this.field(presetRow, this.t('visualizer.gradient', 'Gradient'), 'select', selectedPreset, value => {
            this.gradientSelections.set(palette, value);
        }, {
            values: presets,
            gradientPreview: id => `linear-gradient(90deg, ${GRADIENT_PRESETS.find(entry => entry.id === id).colors.join(', ')})`
        });
        this.button(presetRow, this.t('visualizer.apply', 'Apply'), () => {
            const colors = GRADIENT_PRESETS.find(entry => entry.id === choices.value).colors;
            palette.stops = colors.map((color, i) => ({ pos: colors.length === 1 ? 0 : i / (colors.length - 1), color }));
            if (octave) palette.mapping = 'range';
            this.changed(true);
        });
        if (octave && (palette.direction ?? 'frequency') === 'frequency') this.field(group, this.t('visualizer.paletteMapping', 'Color mapping'), 'radio', palette.mapping, value => { palette.mapping = value; this.changed(true); }, { values: ['range', 'octave'].map(value => [value, this.t(`visualizer.paletteMapping.${value}`, value === 'range' ? 'Full range' : 'One octave')]) });
        palette.stops.forEach((stop, index) => {
            const row = document.createElement('div'); row.className = 'visualizer-stop'; group.appendChild(row);
            const colorRow = document.createElement('div'); colorRow.className = 'visualizer-stop-color-row'; row.appendChild(colorRow);
            this.field(colorRow, this.t('visualizer.color', 'Color'), 'color', stop.color, value => { stop.color = value; this.changed(); });
            const remove = this.button(colorRow, '−', () => { palette.stops.splice(index, 1); this.changed(true); });
            remove.disabled = palette.stops.length === 1;
            remove.setAttribute('aria-label', this.t('visualizer.removeStop', 'Remove color stop'));
            this.field(row, this.t('visualizer.position', 'Position'), 'range', stop.pos, value => { stop.pos = value; this.changed(); }, { min: 0, max: 1, step: .01 });
        });
        const addRow = document.createElement('div');
        addRow.className = 'visualizer-add-stop-row'; group.appendChild(addRow);
        const add = this.button(addRow, this.t('visualizer.addStop', 'Add color stop'), () => { palette.stops.push({ pos: 1, color: '#ffffff' }); this.changed(true); }); // theme-allow: Editable scene palette stop default.
        add.disabled = palette.stops.length >= (octave ? 13 : 8);
        const reverseRow = document.createElement('div');
        reverseRow.className = 'visualizer-add-stop-row'; group.appendChild(reverseRow);
        this.button(reverseRow, this.t('visualizer.reverseGradient', 'Reverse gradient'), () => {
            palette.stops = palette.stops.map(stop => ({ ...stop, pos: round(1 - stop.pos) }))
                .reverse().sort((a, b) => a.pos - b.pos);
            this.changed(true);
        });
        this.field(group, this.t('visualizer.motion', 'Color motion'), 'radio', palette.motion.mode, value => { palette.motion.mode = value; this.changed(true); }, { values: ['none', 'hue', 'scroll'].map(value => [value, this.t(`visualizer.value.${value}`, value)]) });
        if (palette.motion.mode !== 'none') this.field(group, this.t('visualizer.reverseMotion', 'Reverse color motion'), 'checkbox', palette.motion.reverse === true,
            value => { palette.motion.reverse = value; this.changed(); });
        this.field(group, this.t('visualizer.speed', 'Speed'), 'range', palette.motion.speed, value => { palette.motion.speed = value; this.changed(); }, { min: 0, max: 4, step: .05, disabled: palette.motion.mode === 'none' });
        if (disabled) for (const control of group.querySelectorAll('input, select, button')) control.disabled = true;
    }

    effects(parent, effects, target, itemType) {
        const group = this.group(parent, this.t('visualizer.effects', 'Effects'));
        const types = byLabel(Object.entries(EFFECT_CATALOG)
            .filter(([type, entry]) => entry.allowedOn.includes(target) && (type !== 'ken-burns' || target === 'background' || PICTURE_TYPES.includes(itemType)))
            .map(([key, entry]) => [key, this.t(`visualizer.effect.${key}`, entry.label)]));
        const addRow = document.createElement('div');
        addRow.className = 'visualizer-select-action-row'; group.appendChild(addRow);
        const chooser = this.field(addRow, this.t('visualizer.effect', 'Effect'), 'select', types[0][0], () => {}, { values: types });
        const addEffect = this.button(addRow, this.t('visualizer.add', 'Add'), () => {
            if (effects.length >= MAX_EFFECTS) return;
            effects.push(normalizeEffect({ type: chooser.value }, target)); this.changed(true);
        });
        addEffect.disabled = effects.length >= MAX_EFFECTS;
        effects.forEach((effect, index) => {
            const effectName = this.t(`visualizer.effect.${effect.type}`, EFFECT_CATALOG[effect.type].label);
            const block = this.group(group, effectName);
            const heading = block.firstElementChild;
            const headingRow = document.createElement('div'); headingRow.className = 'visualizer-effect-heading';
            block.insertBefore(headingRow, heading);
            const toggle = this.button(headingRow, 'ON', () => { effect.enabled = !effect.enabled; this.changed(true); });
            toggle.classList.add('toggle-button'); toggle.classList.toggle('off', !effect.enabled);
            toggle.setAttribute('aria-pressed', String(effect.enabled));
            toggle.setAttribute('aria-label', `${this.t('ui.title.enableEffect', 'Enable or disable effect')}: ${effectName}`);
            headingRow.appendChild(heading);
            const actions = document.createElement('div');
            actions.className = 'visualizer-effect-actions'; headingRow.appendChild(actions);
            const up = this.iconButton(actions, 'up', this.t('visualizer.moveUp', 'Move up'), () => { [effects[index - 1], effects[index]] = [effects[index], effects[index - 1]]; this.changed(true); });
            up.disabled = index === 0;
            const down = this.iconButton(actions, 'down', this.t('visualizer.moveDown', 'Move down'), () => { [effects[index + 1], effects[index]] = [effects[index], effects[index + 1]]; this.changed(true); });
            down.disabled = index === effects.length - 1;
            this.iconButton(actions, 'delete', this.t('visualizer.delete', 'Delete'), () => { effects.splice(index, 1); this.changed(true); });
            this.field(block, this.t('visualizer.amount', 'Amount'), 'range', effect.amount, value => { effect.amount = value; this.changed(); }, { min: 0, max: 1, step: .01, disabled: !effect.enabled });
            if (effect.type === 'color-adjust') {
                const sliders = {};
                const addParameters = (parent, group) => {
                    for (const { key, label, initial: _initial, group: section, ...options } of COLOR_ADJUST_PARAMETERS) {
                        if (section !== group) continue;
                        sliders[key] = this.field(parent, this.t(`visualizer.colorAdjust.${key}`, label), 'range', effect[key], value => {
                            effect[key] = value;
                            if (key === 'inputBlack' && effect.inputWhite < round(value + .01)) {
                                effect.inputWhite = round(value + .01);
                                this.syncRangeField(sliders.inputWhite, effect.inputWhite);
                            } else if (key === 'inputWhite' && effect.inputBlack > round(value - .01)) {
                                effect.inputBlack = round(value - .01);
                                this.syncRangeField(sliders.inputBlack, effect.inputBlack);
                            }
                            this.changed();
                        }, { ...options, disabled: !effect.enabled });
                    }
                };
                addParameters(block);
                const details = document.createElement('details');
                const summary = document.createElement('summary');
                summary.className = 'visualizer-section-title';
                summary.textContent = this.t('visualizer.colorAdjust.advanced', 'Advanced');
                details.appendChild(summary); block.appendChild(details);
                this.expandedColorAdjust ||= new WeakSet();
                details.open = this.expandedColorAdjust.has(effect);
                summary.addEventListener('click', () => {
                    if (!details.open) this.expandedColorAdjust.add(effect);
                    else this.expandedColorAdjust.delete(effect);
                });
                addParameters(this.group(details, this.t('visualizer.colorAdjust.levels', 'Levels')), 'levels');
                addParameters(this.group(details, this.t('visualizer.colorAdjust.whiteBalance', 'White balance')), 'whiteBalance');
                this.field(details, this.t('visualizer.colorAdjust.invert', 'Invert'), 'checkbox', effect.invert,
                    value => { effect.invert = value; this.changed(); }, { disabled: !effect.enabled });
            }
            if (effect.type === 'color-map') {
                this.field(block, this.t('visualizer.colorMap.steps', 'Steps'), 'select', effect.steps,
                    value => { effect.steps = Number(value); this.changed(true); }, {
                        values: [[0, this.t('visualizer.colorMap.continuous', 'Continuous')],
                            ...Array.from({ length: 15 }, (_, index) => [index + 2, String(index + 2)])],
                        disabled: !effect.enabled
                    });
                this.field(block, this.t('visualizer.colorMap.threshold', 'Threshold'), 'range', effect.threshold,
                    value => { effect.threshold = value; this.changed(); },
                    { min: 0, max: 1, step: .01, unit: '%', scale: 100, disabled: !effect.enabled || effect.steps !== 2 });
                this.palette(block, effect.palette, null, !effect.enabled);
            }
            if (effect.type === 'edge-fade') {
                const note = document.createElement('p');
                note.className = 'visualizer-bulk-note';
                note.textContent = this.t('visualizer.edgeFadeNote', 'Applied last to the whole item, regardless of effect order. Clips anything outside the item area.');
                block.appendChild(note);
                this.field(block, this.t('visualizer.shape', 'Shape'), 'select', effect.shape, value => {
                    effect.shape = value; this.changed(true);
                }, { values: [['rectangle', this.t('visualizer.shape.rectangle', 'Rectangle')],
                    ['circle', this.t('visualizer.shape.circle', 'Circle')]], disabled: !effect.enabled });
                const widths = effect.shape === 'circle'
                    ? [['circleWidth', this.t('visualizer.edgeFadeWidth', 'Fade width')]]
                    : ['top', 'bottom', 'left', 'right'].map(key => [key, this.t(`visualizer.value.${key}`, key[0].toUpperCase() + key.slice(1))]);
                for (const [key, label] of widths) {
                    this.field(block, label, 'range', effect[key], value => { effect[key] = value; this.changed(); },
                        { min: 0, max: 1, step: .01, unit: '%', scale: 100, disabled: !effect.enabled });
                }
            }
            if (effect.type === 'transform') {
                for (const { key, label, min, max, unit } of TRANSFORM_PARAMETERS) {
                    this.field(block, this.t(`visualizer.transform.${key}`, label), 'range', effect[key],
                        value => { effect[key] = value; this.changed(); },
                        { min, max, step: 1, unit, disabled: !effect.enabled });
                }
            }
            if (effect.type === 'trail-feedback') {
                this.field(block, this.t('visualizer.feedbackZoom', 'Zoom'), 'range', effect.zoom ?? 2,
                    value => { effect.zoom = value; this.changed(); },
                    { min: -2, max: 2, step: .05, unit: '%', disabled: !effect.enabled });
                this.field(block, this.t('visualizer.feedbackAngle', 'Rotation angle (°)'), 'range', effect.angle ?? 1.15,
                    value => { effect.angle = value; this.changed(); },
                    { min: -3, max: 3, step: .05, unit: '°', disabled: !effect.enabled });
                for (const [axis, key, label] of [['X', 'flowX', 'Horizontal flow'], ['Y', 'flowY', 'Vertical flow']]) {
                    this.field(block, this.t(`visualizer.feedback${axis}`, label), 'range', effect[key] ?? 0,
                        value => { effect[key] = value; this.changed(); },
                        { min: -1, max: 1, step: .05, unit: '%', disabled: !effect.enabled });
                }
            }
            if (effect.type === 'backplate') {
                const set = key => value => { effect[key] = value; this.changed(); };
                this.field(block, this.t('visualizer.backplateFill', 'Fill color'), 'color', effect.fill, set('fill'), { disabled: !effect.enabled });
                this.field(block, this.t('visualizer.backplateFillOpacity', 'Fill opacity'), 'range', effect.fillOpacity, set('fillOpacity'),
                    { min: 0, max: 1, step: .01, unit: '%', scale: 100, disabled: !effect.enabled });
                this.field(block, this.t('visualizer.backplateBorder', 'Border color'), 'color', effect.border, set('border'), { disabled: !effect.enabled });
                this.field(block, this.t('visualizer.backplateBorderWidth', 'Border width'), 'range', effect.borderWidth, set('borderWidth'),
                    { min: 0, max: 20, step: .5, unit: 'px', disabled: !effect.enabled });
                this.field(block, this.t('visualizer.backplateRadius', 'Corner radius'), 'range', effect.radius, set('radius'),
                    { min: 0, max: 200, step: 1, unit: 'px', disabled: !effect.enabled });
                this.field(block, this.t('visualizer.backplateMargin', 'Margin'), 'range', effect.margin, set('margin'),
                    { min: -200, max: 200, step: 1, unit: 'px', disabled: !effect.enabled });
            }
            this.field(block, this.t('visualizer.modulation', 'Modulation'), 'select', effect.mod.source, value => { effect.mod.source = value; this.changed(true); }, { values: MOD_SOURCES.map(value => [value, this.t(`visualizer.value.${value}`, value)]), disabled: !effect.enabled });
            this.field(block, this.t('visualizer.depth', 'Depth'), 'range', effect.mod.depth, value => { effect.mod.depth = value; this.changed(); }, { min: 0, max: 1, step: .01, disabled: !effect.enabled || effect.mod.source === 'none' });
            this.field(block, this.t('visualizer.speed', 'Speed'), 'range', effect.mod.speed, value => { effect.mod.speed = value; this.changed(); }, { min: 0, max: 8, step: .1, disabled: !effect.enabled || effect.mod.source !== 'time' });
            if (['glow', 'outline', 'particles', 'flash'].includes(effect.type)) this.palette(block, effect.palette);
        });
    }

    async importImage(file) {
        if (!file) return;
        const url = URL.createObjectURL(file);
        try {
            const image = new Image(); image.src = url; await image.decode();
            const canvas = document.createElement('canvas');
            const scale = Math.min(1, 2560 / image.naturalWidth, 2560 / image.naturalHeight);
            canvas.width = Math.max(1, Math.round(image.naturalWidth * scale)); canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
            canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
            const imageData = canvas.toDataURL('image/jpeg', .85);
            const layout = { ...this.view.layout, background: { ...this.view.layout.background, image: imageData } };
            if (new TextEncoder().encode(JSON.stringify(layout)).length > 8 * 1024 * 1024) throw new Error('Visualizer image exceeds the backup size limit');
            this.view.layout.background.image = imageData; this.changed();
        } catch (error) { console.error('Visualizer image import failed:', error); this.view.notice('visualizer.imageFailed', 'This image could not be opened. Try a smaller PNG, JPEG, or WebP image.'); }
        finally { URL.revokeObjectURL(url); }
    }

    point(event) {
        const rect = this.view.canvas.getBoundingClientRect();
        // Both pointer coordinates and the rendered rectangle are viewport units,
        // including Electron body zoom, so the normalized ratio cancels zoom.
        return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
    }
    startDrag(event) {
        if (!this.open || event.target.closest('button') || this.dragging || this.marqueeStart || this.panning) return;
        if (event.button === 1 || ((event.button === 0 || event.button === undefined) && this.handTool)) {
            this.closeContextMenu();
            this.capturePointer(event);
            this.panning = { x: event.clientX, y: event.clientY };
            this.view.stageHost?.classList.add('panning');
            return;
        }
        // Secondary clicks, including Ctrl+click on Mac, are left to the context menu.
        if (event.button > 0 || (IS_MAC && event.ctrlKey)) return;
        const point = this.point(event);
        if (this.rotateItemId && this.itemsAt(point).some(item => item.id === this.rotateItemId)) {
            this.capturePointer(event);
            const { yaw, elevation } = this.rotateItem().params;
            this.dragging = { view: { yaw, elevation }, x: event.clientX, y: event.clientY, moved: false };
            this.view.stageHost?.classList.add('panning');
            return;
        }
        const corner = event.target.dataset.corner;
        const hit = corner ? this.selectedItems()[0] : this.clickTarget(this.itemsAt(point), event);
        // Shift+click only toggles the selection; it never starts a drag.
        if (hit && !corner && !this.clickItem(hit.id, event)) { this.refresh(); return; }
        this.capturePointer(event);
        if (!hit) {
            if (!event.shiftKey) this.clearSelection();
            this.marqueeStart = { point, base: new Set(this.selection) };
            this.refresh();
            return;
        }
        this.refresh();
        this.beginDrag(hit, corner ? [hit] : this.selectedItems(), point, corner, event.altKey === true && !corner);
    }
    beginDrag(grabbed, items, point, corner = null, duplicateOnMove = false) {
        this.dragging = { items, grabbed, point, rect: { ...grabbed.rect }, corner, moved: false,
            starts: items.map(item => ({ ...item.rect })), duplicateOnMove };
    }
    drag(event) {
        if (this.activePointerId != null && event.pointerId != null && event.pointerId !== this.activePointerId) return;
        if (this.panning) {
            this.panBy((event.clientX - this.panning.x) / this.bodyZoom(), (event.clientY - this.panning.y) / this.bodyZoom());
            this.panning = { x: event.clientX, y: event.clientY };
            return;
        }
        if (this.marqueeStart) { this.updateMarquee(event); return; }
        if (!this.dragging) return;
        if (this.dragging.view) {
            const dx = (event.clientX - this.dragging.x) / this.bodyZoom(), dy = (event.clientY - this.dragging.y) / this.bodyZoom();
            if (!this.dragging.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
            this.dragging.moved = true;
            this.turnView(this.dragging.view, dx * ROTATE_DEGREES_PER_PIXEL, dy * ROTATE_DEGREES_PER_PIXEL);
            return;
        }
        const { point, rect, corner, starts } = this.dragging;
        const current = this.point(event), dx = current.x - point.x, dy = current.y - point.y;
        if (!this.dragging.moved) {
            // Ignore click jitter in viewport pixels, independent of artboard and body zoom.
            const bounds = this.view.canvas.getBoundingClientRect();
            if (Math.hypot(dx * bounds.width, dy * bounds.height) < DRAG_THRESHOLD) return;
        }
        this.dragging.moved = true;
        if (this.dragging.duplicateOnMove) {
            const copies = this.insertCopies(this.dragging.items, false);
            if (!copies) { this.dragging = null; return; }
            this.dragging.grabbed = copies[this.dragging.items.indexOf(this.dragging.grabbed)];
            this.dragging.items = copies;
            this.dragging.duplicateOnMove = false;
        }
        // Holding Alt at any point of the drag places the item freely.
        const divisions = event.altKey ? 0 : this.gridDivisions;
        const snap = value => divisions ? Math.round(value * divisions) / divisions : value;
        const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
        if (!corner) {
            // Snap the grabbed item and preserve the spacing of every item in the selection.
            const x = snap(rect.x + dx), y = snap(rect.y + dy);
            this.dragging.items.forEach((item, index) => {
                const start = starts[index];
                item.rect.x = x + (start.x - rect.x);
                item.rect.y = y + (start.y - rect.y);
            });
        } else {
            const item = this.dragging.grabbed;
            const horizontal = corner.includes('w') ? -1 : corner.includes('e') ? 1 : 0;
            const vertical = corner.includes('n') ? -1 : corner.includes('s') ? 1 : 0;
            const centered = event.ctrlKey || event.metaKey;
            const factor = centered ? 2 : 1;
            const edgeX = rect.x + (horizontal > 0 ? rect.w : 0);
            const edgeY = rect.y + (vertical > 0 ? rect.h : 0);
            let width = rect.w + (horizontal ? (snap(edgeX + dx) - edgeX) * horizontal * factor : 0);
            let height = rect.h + (vertical ? (snap(edgeY + dy) - edgeY) * vertical * factor : 0);
            if (event.shiftKey) {
                // Follow the edge with the larger proportional change and limit both dimensions together.
                const scaleX = width / rect.w, scaleY = height / rect.h;
                const scale = clamp(Math.abs(scaleX - 1) > Math.abs(scaleY - 1) ? scaleX : scaleY,
                    Math.max(MIN_ITEM_SIZE / rect.w, MIN_ITEM_SIZE / rect.h),
                    Math.min(MAX_ITEM_SIZE / rect.w, MAX_ITEM_SIZE / rect.h));
                width = rect.w * scale; height = rect.h * scale;
            } else {
                width = clamp(width, MIN_ITEM_SIZE, MAX_ITEM_SIZE);
                height = clamp(height, MIN_ITEM_SIZE, MAX_ITEM_SIZE);
            }
            // Side handles keep the perpendicular center fixed when Shift changes that dimension.
            const x = centered || (!horizontal && event.shiftKey) ? rect.x + (rect.w - width) / 2
                : horizontal < 0 ? rect.x + rect.w - width : rect.x;
            const y = centered || (!vertical && event.shiftKey) ? rect.y + (rect.h - height) / 2
                : vertical < 0 ? rect.y + rect.h - height : rect.y;
            item.rect = { x, y, w: width, h: height };
        }
        this.changed();
    }
    endDrag(event) {
        if (event && this.activePointerId != null && event.pointerId !== this.activePointerId) return;
        this.panning = null;
        this.view.stageHost?.classList.remove('panning');
        this.releasePointer();
        if (this.marqueeStart) { this.marqueeStart = null; this.marquee.hidden = true; }
        const dragging = this.dragging;
        this.dragging = null;
        // Clicking a selected item without moving it selects only that item.
        if (dragging && !dragging.moved && !dragging.corner && this.selection.size > 1) {
            this.selection = new Set([dragging.grabbed.id]);
            this.refresh();
        }
        this.view.commitPending();
    }
    capturePointer(event) {
        event.preventDefault();
        this.view.stage.focus({ preventScroll: true });
        this.activePointerId = event.pointerId;
        this.view.stage.setPointerCapture(event.pointerId);
    }
    releasePointer() {
        const pointer = this.activePointerId;
        this.activePointerId = null;
        if (pointer != null && this.view.stage.hasPointerCapture?.(pointer)) this.view.stage.releasePointerCapture(pointer);
    }
    // Marquee selection changes only the selection, so it records no history.
    updateMarquee(event) {
        const start = this.marqueeStart.point, current = this.point(event);
        const x0 = Math.min(start.x, current.x), x1 = Math.max(start.x, current.x);
        const y0 = Math.min(start.y, current.y), y1 = Math.max(start.y, current.y);
        this.marquee.hidden = false;
        Object.assign(this.marquee.style, rectStyle({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }));
        const next = new Set(this.marqueeStart.base);
        for (const { id, rect } of this.view.layout.items) {
            if (rect.x >= x0 && rect.y >= y0 && rect.x + rect.w <= x1 && rect.y + rect.h <= y1) next.add(id);
        }
        if (next.size === this.selection.size && [...next].every(id => this.selection.has(id))) return;
        this.selection = next;
        this.refresh();
    }
    // Shared by Ctrl+D, Alt+drag, and Paste: inserts deep copies after the frontmost selected item and selects them.
    insertCopies(sources, offset) {
        const items = this.view.layout.items;
        if (items.length + sources.length > MAX_ITEMS) {
            this.view.warn('visualizer.itemLimit', 'A layout can have up to {max} items. Delete some items, then try again.', { max: MAX_ITEMS });
            return null;
        }
        const step = this.gridStep();
        const copies = sources.map(item => {
            const copy = structuredClone(item);
            copy.id = createItem(item.type).id;
            if (offset) { copy.rect.x = round(copy.rect.x + step); copy.rect.y = round(copy.rect.y + step); }
            return copy;
        });
        const last = items.findLastIndex(item => this.selection.has(item.id));
        items.splice(last < 0 ? items.length : last + 1, 0, ...copies);
        this.selection = new Set(copies.map(copy => copy.id));
        this.changed(true);
        return copies;
    }
    async copySelected() {
        const items = this.selectedItems();
        if (!items.length) return false;
        if (!await copyTextToClipboard(JSON.stringify({ [CLIPBOARD_KEY]: items }))) {
            console.error('Failed to copy Visualizer items');
            this.view.warn('visualizer.copyFailed', 'The selected items could not be copied. Try again.');
            return false;
        }
        this.view.uiManager.showTransientMessage(this.t('visualizer.itemsCopied', 'Copied the selected items.'), false, {}, 3000);
        return true;
    }
    // Deletes only after the copy succeeds, and deletes the items that were copied.
    async cutSelected() {
        const ids = new Set(this.selection);
        if (!await this.copySelected()) return;
        this.selection = ids;
        this.deleteSelected();
    }
    // Returns false when the text holds no Visualizer items.
    pasteItems(text) {
        let items;
        try { items = JSON.parse(text)?.[CLIPBOARD_KEY]; } catch { return false; }
        items = normalizeLayout({ items }).items;
        if (!items.length) return false;
        this.insertCopies(items, true);
        return true;
    }
    deleteSelected() {
        const items = this.view.layout.items;
        if (!this.selection.size) return;
        for (let index = items.length - 1; index >= 0; index--) if (this.selection.has(items[index].id)) items.splice(index, 1);
        this.clearSelection();
        this.changed(true);
    }
    // Right-clicking an unselected item selects it first; a selected item or empty space keeps the selection.
    openContextMenu(event) {
        if (!this.open || event.target.closest('button')) return;
        event.preventDefault();
        if (this.panning || this.handTool) return;
        // A touch long press that already moved belongs to the drag or marquee.
        if (this.dragging?.moved || (this.marqueeStart && !this.marquee.hidden)) return;
        this.dragging = null; this.marqueeStart = null;
        this.releasePointer();
        const hit = this.itemsAt(this.point(event))[0];
        if (hit && !this.selection.has(hit.id)) this.selection = new Set([hit.id]);
        this.refresh();
        const { history } = this.view, none = !this.selection.size;
        const front = this.reorderedItems('front'), back = this.reorderedItems('back');
        this.showContextMenu(event, [
            [this.t('ui.title.undo', 'Undo'), !history.canUndo, () => this.view.stepHistory('undo')],
            [this.t('ui.title.redo', 'Redo'), !history.canRedo, () => this.view.stepHistory('redo')],
            null,
            [this.t('visualizer.cut', 'Cut items'), none, () => this.cutSelected()],
            [this.t('visualizer.copy', 'Copy items'), none, () => this.copySelected()],
            [this.t('visualizer.paste', 'Paste items'), false, () => this.view.pasteFromClipboard()],
            [this.t('visualizer.duplicate', 'Duplicate'), none, () => this.insertCopies(this.selectedItems(), true)],
            [this.t('visualizer.delete', 'Delete'), none, () => this.deleteSelected()],
            null,
            [this.t('visualizer.selectAll', 'Select all'), !this.view.layout.items.length, () => this.selectAll()],
            null,
            [this.t('visualizer.front', 'Bring to front'), !front, () => this.applyOrder(front)],
            [this.t('visualizer.back', 'Send to back'), !back, () => this.applyOrder(back)]
        ]);
    }
    // Entries are [label, disabled, action] or null for a separator.
    showContextMenu(event, entries) {
        this.closeContextMenu();
        const menu = document.createElement('div');
        menu.className = 'visualizer-context-menu';
        menu.setAttribute('role', 'menu');
        for (const entry of entries) {
            if (!entry) { menu.appendChild(document.createElement('hr')); continue; }
            const [label, disabled, action] = entry;
            const button = this.button(menu, label, () => { this.closeContextMenu(true); action(); });
            button.setAttribute('role', 'menuitem');
            button.disabled = disabled;
        }
        menu.style.left = `${event.clientX}px`;
        menu.style.top = `${event.clientY}px`;
        document.body.appendChild(menu);
        clampMenuToViewport(menu);
        const dismiss = pointerEvent => { if (!menu.contains(pointerEvent.target)) this.closeContextMenu(); };
        const blur = () => this.closeContextMenu();
        menu.addEventListener('keydown', keyEvent => {
            const items = [...menu.querySelectorAll('button:not(:disabled)')];
            const step = { ArrowDown: 1, ArrowUp: -1 }[keyEvent.key];
            if (keyEvent.key === 'Escape') this.closeContextMenu(true);
            else if (step) items[(items.indexOf(document.activeElement) + step + items.length) % items.length]?.focus();
            else return;
            keyEvent.preventDefault(); keyEvent.stopPropagation();
        });
        document.addEventListener('pointerdown', dismiss, true);
        window.addEventListener('blur', blur);
        this.contextMenu = { menu, dismiss, blur };
        menu.querySelector('button:not(:disabled)')?.focus();
    }
    // Focus returns to the stage when the menu closes from the keyboard or runs an action.
    closeContextMenu(restoreFocus = false) {
        if (!this.contextMenu) return;
        document.removeEventListener('pointerdown', this.contextMenu.dismiss, true);
        window.removeEventListener('blur', this.contextMenu.blur);
        this.contextMenu.menu.remove();
        this.contextMenu = null;
        if (restoreFocus) this.view.stage.focus({ preventScroll: true });
    }
    onStageKeyDown(event) {
        if (!this.open || event.target !== this.view.stage) return;
        if (event.code === 'Space' || event.key === ' ') {
            if (event.ctrlKey || event.metaKey || event.altKey) return;
            event.preventDefault();
            event.stopPropagation();
            if (!this.dragging && !this.marqueeStart) this.setHandTool(true);
            return;
        }
        if (!event.ctrlKey && !event.metaKey && !event.altKey) {
            if (event.key === '+' || event.key === '=' || event.key === '-') {
                event.preventDefault();
                if (!this.dragging && !this.marqueeStart && !this.panning) this.stepZoom(event.key === '-' ? -1 : 1, true);
                return;
            }
            if (event.key === '0') {
                event.preventDefault();
                if (!this.dragging && !this.marqueeStart && !this.panning) this.fitViewport();
                return;
            }
        }
        if (!this.selection.size || this.handTool || this.panning) return;
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'd') {
            event.preventDefault(); event.stopPropagation();
            this.insertCopies(this.selectedItems(), true);
            return;
        }
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const offset = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
        if (!offset) return;
        event.preventDefault();
        if (this.rotateItemId) {
            this.turnView(this.rotateItem().params, offset[0] * ROTATE_STEP, offset[1] * ROTATE_STEP, true);
            return;
        }
        const items = this.selectedItems(), step = this.gridStep();
        for (const { rect } of items) {
            rect.x = round(rect.x + offset[0] * step);
            rect.y = round(rect.y + offset[1] * step);
        }
        // Key repeat merges into one history entry, recorded on keyup.
        this.changed(false, true);
    }
    updateSelection() {
        const selected = this.open ? this.selectedItems() : [];
        const item = selected.length === 1 ? selected[0] : null;
        this.itemBounds.hidden = !this.open;
        this.itemBounds.replaceChildren(...(this.open ? this.view.layout.items.filter(value => value !== item) : []).map(value => {
            const bounds = document.createElement('div');
            bounds.dataset.itemId = value.id;
            bounds.classList.toggle('selected', this.selection.has(value.id));
            Object.assign(bounds.style, rectStyle(value.rect));
            return bounds;
        }));
        this.overlay.hidden = !item;
        if (item) Object.assign(this.overlay.style, rectStyle(item.rect));
        this.rotateButton.hidden = !item || !is3d(item.type);
        if (this.rotateItemId && item?.id !== this.rotateItemId) this.setRotateTool(false);
        this.view.updateEditButtons();
    }
}
