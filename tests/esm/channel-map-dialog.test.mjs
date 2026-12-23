import assert from 'node:assert/strict';
import test from 'node:test';

import { channelMapFor, outputChannelMapFor, withChannelMap } from '../../js/audio/device-channel-maps.js';
import { channelMapSummary, openChannelMapDialog } from '../../js/electron/channel-map-dialog.js';
import { createFakeDocument } from '../helpers/fake-dom.mjs';
import { withGlobals } from '../helpers/global-test-utils.mjs';

const t = (key, { channels, channel } = {}) => `${key.split('.').at(-1)}${channels ?? channel ?? ''}`;

async function withDialog(options, callback) {
  const document = createFakeDocument();
  await withGlobals({ document }, async () => {
    const result = openChannelMapDialog({ direction: 'output', physical: { count: 4, names: ['Main L'] }, rows: 2, t, ...options });
    const select = row => document.allElements.find(element => element.id === `channel-map-select-${row}`);
    const el = id => document.getElementById(`channel-map-${id}`);
    await callback({
      result, select, el, document,
      choose: (row, value) => { select(row).value = value; return select(row).dispatchEvent('change'); },
      values: () => Array.from({ length: options.rows ?? 2 }, (_, row) => select(row).value),
      click: id => el(id).dispatchEvent('click')
    });
    assert.equal(document.body.children.length, 0);
    assert.equal(document.listenerCount('keydown'), 0);
  });
}

test('channel assignments are kept per device and direction', () => {
  let preferences = { outputChannels: 2, deviceChannelMaps: '' };
  assert.equal(withChannelMap(preferences, 'output', 'a', undefined), preferences);
  preferences = withChannelMap(preferences, 'output', 'a', [2, 3, 0]);
  preferences = withChannelMap(preferences, 'input', 'a', [1]);
  assert.deepEqual(channelMapFor(preferences, 'output', 'a'), [2, 3, 0]);
  assert.deepEqual(outputChannelMapFor(preferences, 'a'), [2, 3]);
  assert.deepEqual(channelMapFor(preferences, 'input', 'a'), [1]);
  assert.equal(channelMapFor(preferences, 'output', 'b'), undefined);
  preferences = withChannelMap(preferences, 'output', 'a', undefined);
  assert.equal(channelMapFor(preferences, 'output', 'a'), undefined);
  assert.deepEqual(channelMapFor(preferences, 'input', 'a'), [1]);
});

test('the summary shows the assignment in pipeline order', () => {
  assert.equal(channelMapSummary({ direction: 'output', rows: 2, t }), 'output1, 2');
  assert.equal(channelMapSummary({ direction: 'output', map: [4], rows: 2, t }), 'output5, –');
  assert.equal(channelMapSummary({ direction: 'input', map: [4], rows: 2, t }), 'input5');
});

test('channels start in order, and choosing a used channel swaps the assignments', async () => {
  await withDialog({}, async ({ result, select, values, choose, click }) => {
    assert.deepEqual(values(), ['0', '1']);
    assert.match(select(0).children[0].textContent, /Main L/);
    await choose(0, '1');
    assert.deepEqual(values(), ['1', '0']);
    await choose(1, '3');
    await click('ok');
    assert.deepEqual(await result, { map: [1, 3] });
  });
  await withDialog({ map: [2, 3] }, async ({ result, values, click }) => {
    assert.deepEqual(values(), ['2', '3']);
    await click('reset');
    await click('ok');
    assert.deepEqual(await result, { map: undefined });
  });
});

test('only the last assigned channel can be left unused', async () => {
  await withDialog({ rows: 3 }, async ({ result, select, choose, click }) => {
    assert.equal(select(1).children[0].disabled, true);
    await choose(2, '');
    await choose(1, '');
    assert.equal(select(2).disabled, true);
    await click('ok');
    assert.deepEqual(await result, { map: [0] });
  });
});

test('an unavailable channel stays visible and must be replaced before confirming', async () => {
  await withDialog({ map: [0, 9] }, async ({ result, select, el, choose, click }) => {
    assert.equal(select(1).children.at(-1).textContent, 'missingoutput10');
    assert.equal(el('ok').disabled, true);
    await choose(1, '2');
    assert.equal(el('ok').disabled, false);
    await click('cancel');
    assert.equal(await result, null);
  });
});

test('Enter stays inside the channel dialog', async () => {
  await withDialog({}, async ({ result, click, document }) => {
    let stopped = 0;
    let prevented = 0;
    await document.dispatchEvent('keydown', { key: 'Enter', preventDefault() { prevented += 1; }, stopPropagation() { stopped += 1; } });
    assert.deepEqual([stopped, prevented], [1, 0]);
    await click('cancel');
    assert.equal(await result, null);
  });
});

test('App Audio guidance appears unless the output is the first stereo pair', async () => {
  await withDialog({ rows: 3, appAudioNeedsFirstOutputs: true }, async ({ result, el, choose, document }) => {
    assert.equal(el('app-audio').textContent, 'appAudio');
    await choose(2, '');
    assert.equal(el('app-audio').textContent, '');
    await choose(0, '1');
    assert.equal(el('app-audio').textContent, 'appAudio');
    await document.dispatchEvent('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.equal(await result, null);
  });
});
