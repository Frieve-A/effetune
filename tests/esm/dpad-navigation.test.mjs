import assert from 'node:assert/strict';
import test from 'node:test';

import { installDpadNavigation, isDpadBackEvent } from '../../js/ui/dpad-navigation.js';

class TestKeyboardEvent extends Event {
  constructor(type, { key, shiftKey = false, ...options }) {
    super(type, options);
    this.key = key;
    this.shiftKey = shiftKey;
  }
}

test('direction keys skip hidden controls without checkVisibility and Back dispatches Escape', () => {
  const windowRef = Object.assign(new EventTarget(), {
    KeyboardEvent: TestKeyboardEvent,
    innerWidth: 400,
    innerHeight: 300,
    getComputedStyle: element => ({
      visibility: element.visibility,
      overflowX: 'visible',
      overflowY: 'visible'
    })
  });
  const body = { classList: { contains: () => false } };
  const documentRef = { defaultView: windowRef, body, activeElement: body };
  const region = { ownerDocument: documentRef, closest: () => null };
  const revealed = [];

  function control(left, { visibility = 'visible', rendered = true } = {}) {
    const rect = { left, right: left + 30, top: 20, bottom: 50, width: 30, height: 30 };
    return Object.assign(new EventTarget(), {
      tagName: 'BUTTON',
      tabIndex: 0,
      ownerDocument: documentRef,
      parentElement: region,
      visibility,
      closest: selector => selector === '[data-dpad-region]' ? region : null,
      matches: () => false,
      hasAttribute: () => false,
      getBoundingClientRect: () => rect,
      getClientRects: () => rendered ? [rect] : [],
      focus() { documentRef.activeElement = this; },
      scrollIntoView() { revealed.push(this); }
    });
  }

  const start = control(10);
  const withoutBox = control(50, { rendered: false });
  const cssHidden = control(90, { visibility: 'hidden' });
  const next = control(130);
  documentRef.querySelector = () => start;
  documentRef.querySelectorAll = selector => selector.endsWith('[aria-modal="true"]')
    ? [] : [start, withoutBox, cssHidden, next];
  const press = (key, options) => windowRef.dispatchEvent(
    new TestKeyboardEvent('keydown', { key, cancelable: true, ...options })
  );
  const escapes = [];
  next.addEventListener('keydown', event => {
    escapes.push([event.key, event.bubbles, event.cancelable, isDpadBackEvent(event)]);
  });
  installDpadNavigation(documentRef);

  assert.equal(press('ArrowRight'), false);
  assert.equal(documentRef.activeElement, start);
  assert.equal(press('ArrowRight', { shiftKey: true }), true);
  assert.equal(documentRef.activeElement, start);
  assert.equal(press('ArrowRight'), false);
  assert.equal(documentRef.activeElement, next);
  assert.deepEqual(revealed, [start, next]);
  assert.equal(press('Backspace'), false);
  assert.deepEqual(escapes, [['Escape', true, true, true]]);
});
