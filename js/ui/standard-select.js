const managers = new WeakMap();
const TAP_MOVE_TOLERANCE = 10;

function dispatchSelectEvent(select, type) {
  const EventConstructor = select.ownerDocument?.defaultView?.Event;
  if (typeof EventConstructor === 'function') {
    select.dispatchEvent(new EventConstructor(type, { bubbles: true }));
  }
}

class StandardSelectManager {
  constructor(documentRef) {
    this.document = documentRef;
    this.window = documentRef.defaultView;
    this.activeSelect = null;
    this.activeIndex = -1;
    this.activeValue = null;
    this.typeAhead = '';
    this.typeAheadTimer = null;
    this.pointerSelect = null;
    this.pendingTouch = null;
    this.nextListId = 1;
    this.list = documentRef.createElement('div');
    this.list.className = 'standard-select-list';
    this.list.hidden = true;
    this.list.setAttribute('role', 'listbox');
    documentRef.body.appendChild(this.list);
    this.optionObserver = new this.window.MutationObserver(() => this.refreshOptions());

    this.handlePointerDown = this.handlePointerDown.bind(this);
    this.handleClick = this.handleClick.bind(this);
    this.handleKeyDown = this.handleKeyDown.bind(this);
    this.handleViewportChange = this.handleViewportChange.bind(this);
    documentRef.addEventListener('pointerdown', this.handlePointerDown, true);
    documentRef.addEventListener('pointermove', event => {
      const touch = this.pendingTouch;
      if (touch?.pointerId === event.pointerId &&
          Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > TAP_MOVE_TOLERANCE) touch.moved = true;
    }, { capture: true, passive: true });
    documentRef.addEventListener('pointerup', event => {
      const touch = this.pendingTouch;
      if (touch?.pointerId !== event.pointerId) return;
      this.pendingTouch = null;
      if (touch.moved || event.target !== touch.select ||
          Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > TAP_MOVE_TOLERANCE) return;
      event.preventDefault();
      this.focusSelect(touch.select);
      // A completed touch toggles the list in handleClick, after hit testing.
      this.pointerSelect = null;
    }, true);
    documentRef.addEventListener('pointercancel', event => {
      if (this.pendingTouch?.pointerId === event.pointerId) this.pendingTouch = null;
    }, true);
    documentRef.addEventListener('click', this.handleClick, true);
    documentRef.addEventListener('keydown', this.handleKeyDown, true);
    documentRef.addEventListener('focusin', event => this.enhance(event.target));
    this.window.addEventListener('resize', this.handleViewportChange);
    this.window.addEventListener('scroll', this.handleViewportChange, true);
  }

  enhance(select) {
    if (select?.tagName !== 'SELECT' || select.multiple || select.size > 1) return null;
    if (select.dataset.standardSelect === 'true') return select;
    select.dataset.standardSelect = 'true';
    select.setAttribute('aria-haspopup', 'listbox');
    select.setAttribute('aria-expanded', 'false');
    return select;
  }

  focusSelect(select) {
    // Focusing during a tap can open WKWebView's native picker over our list.
    if (typeof this.window.webkit?.messageHandlers?.effetuneIOS?.postMessage !== 'function') {
      select.focus({ preventScroll: true });
    }
  }

  handlePointerDown(event) {
    this.pendingTouch = null;
    this.pointerSelect = null;
    const select = this.enhance(event.target?.closest?.('select'));
    if (select && !select.disabled && event.button === 0) {
      event.preventDefault();
      this.pointerSelect = select;
      if (event.pointerType === 'touch' && this.document.body.classList.contains('layout-mobile')) {
        this.pendingTouch = { select, pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
        return;
      }
      this.focusSelect(select);
      if (this.activeSelect === select) this.close();
      else this.open(select);
      return;
    }
    if (this.activeSelect && !this.list.contains(event.target)) this.close();
  }

  handleClick(event) {
    const select = this.enhance(event.target?.closest?.('select'));
    if (!select || select.disabled) return;
    event.preventDefault();
    if (this.pointerSelect === select && event.detail !== 0) {
      this.pointerSelect = null;
      return;
    }
    if (this.activeSelect === select) this.close();
    else this.open(select, event.detail === 0);
  }

  handleKeyDown(event) {
    const select = this.enhance(event.target);
    if (!select || select.disabled) return;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (this.activeSelect !== select) this.open(select, true);
      else this.moveActive(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      if (this.activeSelect !== select) this.open(select, true);
      this.activateBoundary(event.key === 'Home' ? 1 : -1);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (this.activeSelect === select) this.commitActive();
      else this.open(select, true);
      return;
    }
    if (event.key === 'Escape') {
      if (this.activeSelect === select) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.close();
      }
      return;
    }
    if (event.key === 'Tab') {
      this.close();
      return;
    }
    if (event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      this.handleTypeAhead(select, event.key);
    }
  }

  handleTypeAhead(select, character) {
    if (this.activeSelect !== select) this.open(select, true);
    clearTimeout(this.typeAheadTimer);
    this.typeAhead += character.toLocaleLowerCase();
    this.typeAheadTimer = this.window.setTimeout(() => {
      this.typeAhead = '';
      this.typeAheadTimer = null;
    }, 700);
    const options = Array.from(select.options);
    const start = Math.max(0, this.activeIndex + 1);
    for (let offset = 0; offset < options.length; offset++) {
      const index = (start + offset) % options.length;
      if (!options[index].disabled && options[index].textContent.trim().toLocaleLowerCase().startsWith(this.typeAhead)) {
        this.setActive(index);
        break;
      }
    }
  }

  open(select, keyboard = false) {
    this.close();
    if (!select.isConnected || select.disabled || select.options.length === 0) return;
    this.activeSelect = select;
    const dialogLayer = select.closest('.library-dialog-backdrop, .modal-overlay, .routing-dialog');
    (dialogLayer || this.document.body).appendChild(this.list);
    const listId = `standard-select-list-${this.nextListId++}`;
    this.list.id = listId;
    this.list.toggleAttribute('data-keyboard-active', keyboard);
    select.setAttribute('aria-controls', listId);
    select.setAttribute('aria-expanded', 'true');
    this.list.style.font = this.window.getComputedStyle(select).font;
    this.list.hidden = false;
    this.refreshOptions();
    this.optionObserver.observe(select, {
      childList: true,
      subtree: true,
      characterData: true,
      attributeFilter: ['disabled', 'selected', 'style']
    });
  }

  refreshOptions() {
    const select = this.activeSelect;
    if (!select?.isConnected || select.disabled || select.options.length === 0) {
      this.close();
      return;
    }
    // Keep the candidate the user moved to when the options are rebuilt while open.
    const keptIndex = this.activeValue === null ? -1
      : Array.from(select.options).findIndex(option => !option.disabled && option.value === this.activeValue);
    this.activeIndex = keptIndex >= 0 ? keptIndex
      : select.selectedIndex >= 0 ? select.selectedIndex : this.firstEnabledIndex();
    if (this.activeIndex < 0) select.removeAttribute('aria-activedescendant');
    this.render();
    this.position();
    this.updateActive();
  }

  close() {
    this.optionObserver.disconnect();
    clearTimeout(this.typeAheadTimer);
    this.typeAhead = '';
    this.typeAheadTimer = null;
    if (this.activeSelect) {
      this.activeSelect.setAttribute('aria-expanded', 'false');
      this.activeSelect.removeAttribute('aria-controls');
      this.activeSelect.removeAttribute('aria-activedescendant');
    }
    this.activeSelect = null;
    this.activeIndex = -1;
    this.activeValue = null;
    this.list.hidden = true;
    this.list.removeAttribute('data-keyboard-active');
    this.list.replaceChildren();
  }

  render() {
    const select = this.activeSelect;
    this.list.replaceChildren();
    Array.from(select.options).forEach((option, index) => {
      const row = this.document.createElement('button');
      row.type = 'button';
      row.id = `${this.list.id}-option-${index}`;
      row.className = 'standard-select-option';
      row.textContent = option.textContent;
      if (option.style.backgroundImage) {
        const preview = this.document.createElement('span');
        preview.className = 'standard-select-gradient-preview';
        preview.style.backgroundImage = option.style.backgroundImage;
        preview.setAttribute('aria-hidden', 'true');
        row.prepend(preview);
      }
      row.disabled = option.disabled;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(index === select.selectedIndex));
      row.addEventListener('pointermove', () => {
        if (!row.disabled) this.setActive(index, false);
      });
      row.addEventListener('pointerdown', event => event.preventDefault());
      row.addEventListener('click', () => this.commit(option));
      this.list.appendChild(row);
    });
  }

  firstEnabledIndex() {
    return Array.from(this.activeSelect?.options || []).findIndex(option => !option.disabled);
  }

  moveActive(direction) {
    const options = Array.from(this.activeSelect?.options || []);
    if (options.length === 0) return;
    let index = this.activeIndex;
    for (let count = 0; count < options.length; count++) {
      index = (index + direction + options.length) % options.length;
      if (!options[index].disabled) {
        this.setActive(index);
        return;
      }
    }
  }

  activateBoundary(direction) {
    const options = Array.from(this.activeSelect?.options || []);
    const start = direction > 0 ? 0 : options.length - 1;
    for (let index = start; index >= 0 && index < options.length; index += direction) {
      if (!options[index].disabled) {
        this.setActive(index);
        return;
      }
    }
  }

  setActive(index, keyboard = true) {
    this.list.toggleAttribute('data-keyboard-active', keyboard);
    this.activeIndex = index;
    this.activeValue = this.activeSelect?.options[index]?.value ?? null;
    this.updateActive();
  }

  updateActive() {
    Array.from(this.list.children).forEach((row, index) => {
      const active = index === this.activeIndex;
      row.classList.toggle('active', active);
      if (active) {
        this.activeSelect?.setAttribute('aria-activedescendant', row.id);
        row.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  commitActive() {
    this.commit(this.activeSelect?.options[this.activeIndex]);
  }

  commit(option) {
    const select = this.activeSelect;
    if (!select || !option || option.disabled || option.closest('select') !== select) return;
    const index = option.index;
    const changed = select.selectedIndex !== index;
    select.selectedIndex = index;
    this.close();
    this.focusSelect(select);
    if (changed) {
      dispatchSelectEvent(select, 'input');
      dispatchSelectEvent(select, 'change');
    }
  }

  position() {
    const select = this.activeSelect;
    if (!select?.isConnected || this.list.hidden) return;
    const computedZoom = Number.parseFloat(
      this.document.body ? this.window.getComputedStyle?.(this.document.body)?.zoom : ''
    );
    const inlineZoom = Number.parseFloat(this.document.body?.style?.zoom);
    const bodyZoom = Number.isFinite(computedZoom) && computedZoom > 0
      ? computedZoom
      : (Number.isFinite(inlineZoom) && inlineZoom > 0 ? inlineZoom : 1);
    const viewportWidth = (
      this.window.innerWidth || this.document.documentElement.clientWidth || 0
    ) / bodyZoom;
    const viewportHeight = (
      this.window.innerHeight || this.document.documentElement.clientHeight || 0
    ) / bodyZoom;
    if (viewportWidth <= 0 || viewportHeight <= 0) return;
    const renderedRect = select.getBoundingClientRect();
    const rect = {
      left: renderedRect.left / bodyZoom,
      right: renderedRect.right / bodyZoom,
      top: renderedRect.top / bodyZoom,
      bottom: renderedRect.bottom / bodyZoom,
      width: renderedRect.width / bodyZoom
    };
    const margin = 8;
    const gap = 4;
    const availableBelow = Math.max(0, viewportHeight - rect.bottom - gap - margin);
    const availableAbove = Math.max(0, rect.top - gap - margin);
    // Clear a previous opening's inline cap so the shared CSS limit applies
    // while measuring and a short list can shrink back to its content.
    this.list.style.maxHeight = '';
    const contentHeight = this.list.scrollHeight;
    const verticalChrome = this.list.offsetHeight - this.list.clientHeight;
    const cssMaxHeight = Number.parseFloat(this.window.getComputedStyle(this.list).maxHeight);
    const standardMaxHeight = Number.isFinite(cssMaxHeight) ? cssMaxHeight : viewportHeight;
    const viewportMaxHeight = Math.max(0, viewportHeight - 40);
    const desiredHeight = Math.min(contentHeight + verticalChrome, standardMaxHeight, viewportMaxHeight);
    const openAbove = desiredHeight > availableBelow && availableAbove > availableBelow;
    const availableHeight = openAbove ? availableAbove : availableBelow;
    const height = Math.min(desiredHeight, availableHeight);
    this.list.style.maxHeight = `${height}px`;
    const previewWidth = this.list.querySelector('.standard-select-gradient-preview') ? 180 : 0;
    let preferredWidth = Math.max(rect.width, previewWidth);
    if (this.document.body.classList.contains('layout-mobile')) {
      this.list.style.width = 'max-content';
      preferredWidth = Math.max(preferredWidth, Math.ceil(this.list.getBoundingClientRect().width / bodyZoom));
    }
    const width = Math.min(preferredWidth, Math.max(0, viewportWidth - margin * 2));
    const left = Math.min(Math.max(margin, rect.left), viewportWidth - margin - width);
    const top = openAbove ? rect.top - gap - height : rect.bottom + gap;
    Object.assign(this.list.style, {
      left: `${left}px`,
      top: `${Math.max(margin, top)}px`,
      width: `${width}px`
    });
  }

  handleViewportChange() {
    if (this.pendingTouch) this.pendingTouch.moved = true;
    if (!this.activeSelect) return;
    if (!this.activeSelect.isConnected) this.close();
    else this.position();
  }
}

function managerFor(documentRef) {
  if (!documentRef?.defaultView || !documentRef.body || typeof documentRef.body.getBoundingClientRect !== 'function') {
    return null;
  }
  let manager = managers.get(documentRef);
  if (!manager) {
    manager = new StandardSelectManager(documentRef);
    managers.set(documentRef, manager);
  }
  return manager;
}

export function enableStandardSelect(select) {
  managerFor(select?.ownerDocument)?.enhance(select);
  return select;
}

export function enableStandardSelects(root) {
  const manager = managerFor(root?.ownerDocument || root);
  root?.querySelectorAll?.('select').forEach(select => manager?.enhance(select));
}

export function closeStandardSelect(documentRef) {
  managers.get(documentRef)?.close();
}

export function isStandardSelectOpen(documentRef) {
  return Boolean(managers.get(documentRef)?.activeSelect);
}
