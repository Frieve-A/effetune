import assert from 'node:assert/strict';
import test from 'node:test';
import { sampleStreamSupply } from '../../js/sfz/sample-stream-supply.js';

const identity = { pluginId: 1, generation: 1, operationRevision: 1, replayEpoch: 0 };
const page = () => ({ pcm: new Float32Array(4) });

test('a timed-out publish acknowledgement keeps the stream alive for re-request', async t => {
  t.mock.method(console, 'warn', () => {});
  const supply = sampleStreamSupply(identity, async () => null);
  assert.equal(await supply.publish(page()), true);
  assert.equal(await supply.publish(page()), true, 'repeat timeouts stay non-fatal');
});

test('a refused publish still fails the page', async () => {
  const supply = sampleStreamSupply(identity, async () => ({ ok: false }));
  assert.equal(await supply.publish(page()), false);
});

test('a timed-out poll reports an empty round instead of failing the stream', async () => {
  const supply = sampleStreamSupply(identity, async () => null);
  const provider = { requestPages: async () => { throw new Error('must not run'); } };
  assert.equal(await supply.poll(provider), 0);
});

test('a failed poll reply still ends the stream', async () => {
  const supply = sampleStreamSupply(identity, async () => ({ ok: false }));
  await assert.rejects(() => supply.poll({ requestPages: async () => {} }), /channel was closed/);
});

test('a retired stream publishes nothing and reports null polls', async () => {
  const supply = sampleStreamSupply(identity, async () => ({ ok: true, requests: [] }), () => false);
  assert.equal(await supply.publish(page()), false);
  assert.equal(await supply.poll({ requestPages: async () => {} }), null);
});
