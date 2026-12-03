import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createShareUrl,
  decodePipelineState,
  encodePipelineState,
  placePipelineParam,
  readPipelineParam
} from '../../js/utils/pipeline-state-codec.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

test('createShareUrl builds a link to the web app with the given parameter', () => {
  assert.equal(createShareUrl('v', 'a+b/c='), 'https://effetune.frieve.com/effetune.html?v=a%2Bb%2Fc%3D');
});

test('pipeline placement counts the encoded request target and keeps other URL state', () => {
  const payload = 'a+b/c=';
  const base = new URL('https://example.test/音?tag=試#section');
  base.searchParams.set('p', payload);
  const length = base.pathname.length + base.search.length;
  for (const bytes of [4096, 4097]) {
    const url = new URL(base);
    const encoded = payload + 'a'.repeat(bytes - length);
    placePipelineParam(url, encoded, false);
    assert.equal(readPipelineParam(url), encoded);
    assert.equal(url.searchParams.has('p'), bytes === 4096);
    assert.equal(url.hash.includes('p='), bytes === 4097);
    assert.equal(url.searchParams.get('tag'), '試');
    if (bytes === 4097) {
      assert.ok(url.hash.includes('a%2Bb%2Fc%3D'));
      url.searchParams.set('p', 'obsolete');
      assert.equal(readPipelineParam(url), encoded);
    }
    placePipelineParam(url, 'short', false);
    assert.equal(url.hash, '#section');
    assert.deepEqual(url.searchParams.getAll('p'), ['short']);
  }
  assert.equal(new URL(createShareUrl('p', payload, true)).hash, '#p=a%2Bb%2Fc%3D');
});

test('encodePipelineState and decodePipelineState round-trip unicode state with native encoders', () => {
  const state = {
    name: '測定 Preset 🎧',
    pipeline: [
      { name: 'Volume', enabled: true, parameters: { gain: -3.5 } },
      { name: 'EQ', enabled: false, parameters: { label: '低域' } }
    ]
  };

  assert.deepEqual(decodePipelineState(encodePipelineState(state)), state);
});

test('encodePipelineState chunks large UTF-8 payloads without corrupting data', () => {
  const state = {
    name: 'Large',
    payload: 'a'.repeat(0x9000) + '終端'
  };

  assert.deepEqual(decodePipelineState(encodePipelineState(state)), state);
});

test('codec falls back when TextEncoder and TextDecoder are unavailable', async () => {
  const state = {
    name: 'Fallback',
    pipeline: [{ name: 'Stereo', parameters: { comment: '日本語' } }]
  };

  await withGlobals({
    TextEncoder: undefined,
    TextDecoder: undefined
  }, async () => {
    assert.deepEqual(decodePipelineState(encodePipelineState(state)), state);
  });
});
