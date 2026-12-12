import { isTextEditingTarget } from './library/library-view-shared.js';
import { isStandardSelectOpen } from './standard-select.js';

const REGION = '[data-dpad-region]';
const TRAP = '[role="dialog"], [role="alertdialog"], [role="menu"], [data-dpad-trap]';
const FOCUSABLE = 'button, a[href], input, select, textarea, summary, [tabindex], [contenteditable]';
const ADJUSTING = 'data-dpad-adjusting';
const ARROWS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const backEvents = new WeakSet();

export function isDpadBackEvent(event) {
    return backEvents.has(event);
}

export function isDpadControlVisible(element) {
    if (typeof element.checkVisibility === 'function') {
        return element.checkVisibility({ checkVisibilityCSS: true });
    }
    return element.getClientRects().length > 0 &&
        element.ownerDocument.defaultView.getComputedStyle(element).visibility === 'visible';
}

function visibleRect(element) {
    if (!element || element.closest('[inert], [aria-hidden="true"]') ||
        !isDpadControlVisible(element)) return null;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? rect : null;
}

function scrollParent(element) {
    for (let parent = element?.parentElement; parent; parent = parent.parentElement) {
        const style = parent.ownerDocument.defaultView.getComputedStyle(parent);
        if ((/^(auto|scroll)$/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight) ||
            (/^(auto|scroll)$/.test(style.overflowX) && parent.scrollWidth > parent.clientWidth)) return parent;
    }
    return null;
}

function candidates(documentRef, active, trap) {
    const root = trap || documentRef;
    const selector = trap ? FOCUSABLE : `${REGION} :is(${FOCUSABLE})`;
    const scroll = scrollParent(active);
    const { innerWidth, innerHeight } = documentRef.defaultView;
    const options = new Map();
    for (const element of root.querySelectorAll(selector)) {
        if (element.tabIndex < 0 || element.matches(':disabled')) continue;
        const composite = element.parentElement?.closest('[data-dpad-composite]');
        if (composite && !composite.contains(active)) continue;
        const rect = visibleRect(element);
        if (!rect) continue;
        if ((rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight) &&
            !(scroll && scroll.contains(element) && scrollParent(element) === scroll)) continue;
        options.set(element, rect);
    }
    // Apply the composite rule before dropping focusable containers in favor of their children.
    for (const element of options.keys()) {
        for (let parent = element.parentElement; parent; parent = parent.parentElement) options.delete(parent);
    }
    return options;
}

function nearest(documentRef, active, trap, key) {
    const origin = active.getBoundingClientRect();
    const horizontal = key === 'ArrowLeft' || key === 'ArrowRight';
    const start = horizontal ? 'left' : 'top';
    const end = horizontal ? 'right' : 'bottom';
    const forward = key === 'ArrowRight' || key === 'ArrowDown';
    const crossStart = horizontal ? 'top' : 'left';
    const crossEnd = horizontal ? 'bottom' : 'right';
    let best = null;
    let bestAligned = false;
    let bestDistance = Infinity;
    for (const [element, rect] of candidates(documentRef, active, trap)) {
        if (element === active) continue;
        const gap = forward ? rect[start] - origin[end] : origin[start] - rect[end];
        if (gap < -1) continue; // Allow fractional-pixel rounding along a shared edge.
        const offset = Math.max(origin[crossStart] - rect[crossEnd], rect[crossStart] - origin[crossEnd]);
        const aligned = offset < 0;
        const distance = Math.max(0, gap) + 2 * Math.max(0, offset);
        if ((aligned && !bestAligned) || (aligned === bestAligned && distance < bestDistance)) {
            best = element;
            bestAligned = aligned;
            bestDistance = distance;
        }
    }
    return best;
}

function initialFocus(documentRef) {
    const modal = [...documentRef.querySelectorAll(`:is(${TRAP})[aria-modal="true"]`)].findLast(visibleRect);
    if (modal) return candidates(documentRef, null, modal).keys().next().value;
    if (documentRef.body.classList.contains('layout-mobile')) {
        const mobile = documentRef.querySelector('.mobile-bottom-button[aria-current="page"]');
        if (visibleRect(mobile)) return mobile;
    }
    if (documentRef.body.classList.contains('view-library')) {
        const content = [...documentRef.querySelectorAll('.library-content')].find(visibleRect);
        if (content) {
            return [...content.querySelectorAll('.library-paged-row[tabindex="0"]')].find(visibleRect) || content;
        }
    }
    const view = documentRef.querySelector('.view-switch-button[aria-pressed="true"]');
    if (visibleRect(view)) return view;
    return candidates(documentRef, null, null).keys().next().value;
}

function moveFocus(event, element) {
    if (!element) return;
    event.preventDefault();
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function leaveAdjustment(event) {
    event.currentTarget.removeAttribute(ADJUSTING);
}

function isModified(event) {
    return event.shiftKey || event.ctrlKey || event.altKey || event.metaKey;
}

function keepsCaret(active, key) {
    if (active.isContentEditable || active.matches('textarea')) return true;
    if (!active.matches('input') || !isTextEditingTarget(active) || active.type === 'number') return false;
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
        const { selectionStart, selectionEnd, value } = active;
        if (selectionStart === null) {
            // Email fields expose their selected text but not selectionStart.
            // Probe one character and collapse back to the original caret.
            const selection = active.ownerDocument.getSelection();
            if (active.type !== 'email' || !selection?.modify) return value.length > 0;
            if (selection.toString()) return true;
            const left = key === 'ArrowLeft';
            selection.modify('extend', left ? 'left' : 'right', 'character');
            if (!selection.toString()) return false;
            selection.modify('move', left ? 'right' : 'left', 'character');
            return true;
        }
        const rtl = active.ownerDocument.defaultView.getComputedStyle(active).direction === 'rtl';
        const towardStart = (key === 'ArrowLeft') !== rtl;
        return selectionStart !== selectionEnd || (towardStart ? selectionStart > 0 : selectionEnd < value.length);
    }
    return false;
}

export function installDpadNavigation(documentRef) {
    const windowRef = documentRef.defaultView;
    if (!windowRef?.addEventListener) return;

    windowRef.addEventListener('keydown', event => {
        if (event.isComposing || event.defaultPrevented) return;
        if (!['BrowserBack', 'GoBack', 'Backspace', 'Escape', 'Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        const active = documentRef.activeElement || documentRef.body;
        const trap = active.closest(TRAP);
        const scoped = trap || active.closest(REGION);
        const back = event.key === 'BrowserBack' || event.key === 'GoBack' ||
            (event.key === 'Backspace' && scoped && !isTextEditingTarget(event.target));
        if (back || (event.key === 'Escape' && active.hasAttribute(ADJUSTING))) {
            event.preventDefault();
            event.stopImmediatePropagation();
            if (active.hasAttribute(ADJUSTING)) {
                active.removeAttribute(ADJUSTING);
            } else {
                const escape = new windowRef.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
                backEvents.add(escape);
                active.dispatchEvent(escape);
            }
            return;
        }
        if (!scoped) return;
        if (event.key === 'Enter' && event.repeat) {
            event.preventDefault();
            event.stopPropagation();
        } else if (!isModified(event) && (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
            active.matches('select[data-standard-select="true"]') && !isStandardSelectOpen(documentRef)) {
            event.preventDefault();
            event.stopPropagation();
            moveFocus(event, nearest(documentRef, active, trap, event.key));
        }
    }, true);

    windowRef.addEventListener('keydown', event => {
        if (event.defaultPrevented || event.isComposing || isModified(event)) return;
        const active = documentRef.activeElement;
        if (event.key === 'Home' || event.key === 'End') {
            if (active?.matches('input[type="range"]') && !active.hasAttribute(ADJUSTING) &&
                active.closest(`${REGION}, ${TRAP}`)) event.preventDefault();
            return;
        }
        if (event.key !== 'Enter' && !ARROWS.has(event.key)) return;
        if (active === documentRef.body || !visibleRect(active)) {
            moveFocus(event, initialFocus(documentRef));
            return;
        }
        const trap = active.closest(TRAP);
        if (!trap && !active.closest(REGION)) return;
        if (event.key === 'Enter') {
            if (active.matches('input[type="checkbox"], input[type="radio"]')) {
                event.preventDefault();
                active.click();
            } else if (active.matches('input[type="range"]')) {
                event.preventDefault();
                if (active.toggleAttribute(ADJUSTING)) active.addEventListener('blur', leaveAdjustment, { once: true });
            }
            return;
        }
        if (keepsCaret(active, event.key)) return;
        if (active.hasAttribute(ADJUSTING)) {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') return;
            active.removeAttribute(ADJUSTING);
        }
        if (active.matches('select[data-standard-select="true"]') && isStandardSelectOpen(documentRef)) {
            event.preventDefault();
            return;
        }
        if (active.matches('input[type="range"], input[type="number"], input[type="radio"], select[data-standard-select="true"]')) {
            event.preventDefault();
        }
        moveFocus(event, nearest(documentRef, active, trap, event.key));
    });
}
