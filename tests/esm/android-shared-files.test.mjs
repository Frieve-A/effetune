import test from 'node:test';
import assert from 'node:assert/strict';
import { installAndroidSharedFiles } from '../../js/android/shared-files.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

test('shared playback handles a background start refusal and reports other failures', async () => {
  for (const code of ['visible-start-required', 'document-unavailable']) {
    const errors = [];
    let options;
    const bridge = { on() {}, async request() {
      return { files: [{ uri: 'content://test/song', name: 'song.wav', size: 10 }] };
    } };
    const manager = {
      async createAudioPlayer(files, replace, value) {
        options = value;
        throw Object.assign(new Error('failed'), { code });
      },
      setError: (...args) => errors.push(args)
    };
    installAndroidSharedFiles(manager, bridge);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(options.waitForLoad, true);
    assert.equal(errors.length, code === 'visible-start-required' ? 0 : 1);
  }
});

test('shared document batches preserve successful files and wait for the previous selection', async () => {
  const batches = [
    { files: ['one', 'two'].map(name => ({ uri: 'content://test/' + name, name: name + '.wav' })), failed: 1 },
    { files: [{ uri: 'content://test/three', name: 'three.wav' }] }
  ];
  const opened = [];
  const errors = [];
  let notify;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const bridge = {
    on(event, listener) { assert.equal(event, 'shared-document'); notify = listener; },
    async request(command) { assert.equal(command, 'documents.takeShared'); return batches.shift(); }
  };
  installAndroidSharedFiles({
    async createAudioPlayer(files) {
      opened.push(files.map(file => file.name));
      if (opened.length === 1) await held;
    },
    setError: (...args) => errors.push(args)
  }, bridge);
  await new Promise(resolve => setImmediate(resolve));
  notify();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, [['one.wav', 'two.wav']]);
  assert.equal(batches.length, 1);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened, [['one.wav', 'two.wav'], ['three.wav']]);
  assert.deepEqual(errors, [['error.sharedFilesUnavailable', true]]);
});

test('iOS drains CUE discs received before startup separately and releases only each disc’s imports', async () => {
  const batches = ['one', 'two'].map((disc, i) => ({
    files: ['cue', 'wav'].map(ext => ({
      uri: 'content://effetune-ios/tree/' + disc + ext, name: disc + '.' + ext, size: 40,
      browserImportToken: ext === 'wav' ? 'import-' + disc : undefined
    })),
    failed: i, hasMore: i === 0
  }));
  const events = [];
  let notify;
  const bridge = {
    on(_event, listener) { notify = listener; },
    async request() { return batches.shift() ?? { files: [], failed: 0, hasMore: false }; }
  };
  const manager = {
    async openWebPlaybackSelection(files) { events.push(files.map(file => file.name)); },
    setError(key) { events.push(key); },
    async getPlaybackSessionStore() {
      return { async finishBrowserDownloadImports(host, tokens) {
        assert.equal(host, bridge);
        events.push(tokens);
      } };
    }
  };
  const window = {
    location: { origin: 'http://127.0.0.1:18765', pathname: '/effetune.html' },
    webkit: { messageHandlers: { effetuneIOS: { postMessage: async () => ({}) } } }
  };
  await withGlobals({ window }, async () => {
    installAndroidSharedFiles(manager, bridge);
    await new Promise(resolve => setImmediate(resolve));
    notify();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, [
      ['one.cue', 'one.wav'], ['import-one'], ['two.cue', 'two.wav'],
      'error.sharedFilesUnavailable', ['import-two'], []
    ]);
  });
});
