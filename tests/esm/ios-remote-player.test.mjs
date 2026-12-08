import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createIOSRemoteApi } from '../../js/ios/remote-player.js';
import { PwaNetworkMusicTransport } from '../../js/network-music/pwa-transport.js';
import { createFakeDocument } from '../helpers/fake-dom.mjs';

function remotePanelDocument() {
    const doc = createFakeDocument();
    const createElement = doc.createElement;
    doc.createElement = tag => {
        const node = createElement(tag);
        node.focus = () => { doc.activeElement = node; };
        node.remove = () => node.parentNode?.removeChild(node);
        node.replaceChildren = (...children) => {
            for (const child of [...node.children]) node.removeChild(child);
            for (const child of children) node.appendChild(child);
        };
        node.removeAttribute = name => { delete node[name]; };
        node.style.removeProperty = name => { delete node.style[name]; };
        node.classList.toggle = () => {};
        node.querySelector = selector => {
            assert.equal(selector, '[role="dialog"]');
            return node.children.find(child => child.getAttribute('role') === 'dialog');
        };
        return node;
    };
    doc.registerElementsFromHTML = (html, overlay) => {
        for (const [, tag, attributes] of html.matchAll(/<(\w+)\b([^>]*)>/g)) {
            const id = /\bid="([^"]+)"/.exec(attributes)?.[1];
            const role = /\brole="([^"]+)"/.exec(attributes)?.[1];
            if (!id && role !== 'dialog') continue;
            const node = overlay.appendChild(doc.createElement(tag));
            if (role) node.setAttribute('role', role);
            node.hidden = /\bhidden\b/.test(attributes);
            node.disabled = /\bdisabled\b/.test(attributes);
            if (id) doc.elementsById.set(id, node);
        }
    };
    return doc;
}

test('the iOS Remote Control panel keeps pairing, clipboard and keyboard actions in sync with native status', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(console, 'error', () => {});
    const document = remotePanelDocument();
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const listeners = new Map(), copies = [], joins = [];
    const initialStatus = Promise.withResolvers(), oldQr = Promise.withResolvers();
    const address = '192.168.1.3', link = `http://${address}:47300/?t=original`;
    const rotatedLink = `http://${address}:47300/?t=rotated`;
    const status = { enabled: true, running: true, port: 47300, clients: 0, devices: [],
        addresses: [{ address, name: 'EffeTune', webUrl: link }] };
    const qrUrl = 'data:image/png;base64,cm90YXRlZA==';
    let activeLink = link;
    const bridge = {
        on(event, fn) { listeners.set(event, fn); return () => listeners.delete(event); },
        async request(command, payload) {
            switch (command) {
            case 'remote.getStatus': return initialStatus.promise;
            case 'remote.linkQr': return activeLink === link ? oldQr.promise : { url: qrUrl };
            case 'remote.rotateToken':
                activeLink = rotatedLink;
                return { ...status, addresses: [{ ...status.addresses[0], webUrl: activeLink }] };
            case 'remote.copyLink': copies.push(activeLink); return { copied: true };
            case 'remote.join': joins.push(payload.link); return { ok: payload.link === rotatedLink };
            case 'remote.configure':
                assert.deepEqual(payload, { enabled: false });
                return { ...status, enabled: false, running: false, addresses: [] };
            case 'remote.rendererUnavailable': return {};
            default: assert.fail(`Unexpected bridge command ${command}`);
            }
        }
    };
    const api = createIOSRemoteApi({ document, setTimeout, clearTimeout, uiManager: { t: key => key.split('.').at(-1) } }, bridge);
    t.after(() => api.rendererUnavailable());
    const control = name => document.getElementById(`remote-control-${name}`);
    await api.openPanel();
    const dialog = document.activeElement;
    assert.equal(dialog.getAttribute('role'), 'dialog');
    assert.equal(control('status').textContent, 'loading');
    assert.equal(control('enabled').disabled, true);

    initialStatus.resolve(status);
    await flush();
    assert.equal(control('link').textContent, link);
    assert.equal(control('network-field').hidden, true);
    assert.equal(control('pairing').hidden, false);
    listeners.get('remote-status')({ ...status, clients: 1, devices: [{ app: 'EffeTune', address: '192.168.1.4' }] });
    assert.equal(control('devices').children[0].textContent, 'EffeTune · 192.168.1.4');
    await control('token').dispatchEvent('click');
    assert.equal(control('link').textContent, rotatedLink);
    assert.equal(control('qr').src, qrUrl);
    oldQr.resolve({ url: 'data:image/png;base64,b2xk' });
    await flush();
    assert.equal(control('qr').src, qrUrl);

    await control('copy').dispatchEvent('click');
    assert.deepEqual(copies, [rotatedLink]);
    assert.equal(control('copy').textContent, 'copied');
    t.mock.timers.tick(1500);
    assert.equal(control('copy').textContent, 'copy');

    const input = control('join-input');
    input.value = 'invalid';
    await control('join').dispatchEvent('click');
    assert.equal(control('error').textContent, 'joinFailed');
    assert.equal(input.value, 'invalid');
    input.value = rotatedLink;
    await input.dispatchEvent('keydown', { key: 'Enter', preventDefault() {} });
    await flush();
    assert.deepEqual(joins, ['invalid', rotatedLink]);
    assert.equal(input.value, '');
    assert.equal(control('error').hidden, true);

    control('enabled').checked = false;
    await control('enabled').dispatchEvent('change');
    await flush();
    assert.equal(control('status').textContent, 'off');
    assert.equal(control('pairing').hidden, true);
    await document.dispatchEvent('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(document.body.children, [opener]);
    assert.equal(document.activeElement, opener);
    assert.equal(document.listenerCount('keydown'), 0);
    assert.equal(listeners.has('remote-status'), false);
});

test('a paired PWA reads and controls the iOS queue without exposing file access', async () => {
    const callbacks = new Map(), pending = new Map(), executed = [];
    const state = { currentId: 2, seconds: 5, duration: 85, shuffle: false, repeat: false,
        transportState: 'Playing', avTransport: { seekable: true }, volume: { volume: 80, mute: false } };
    const adapter = {
        queue: [{ id: 2, uri: 'content://private', meta: { title: 'Song', artist: 'Artist', secret: 'unused' } }],
        getSnapshot: () => state,
        cancelAction() {},
        enqueueAction(action, respond) {
            executed.push(action);
            if (action.action === 'SetVolume') state.volume.volume = action.args.volume;
            this.commandChain = respond({ ok: true });
        }
    };
    const win = Object.assign(new EventTarget(), {
        document: { getElementById: () => null },
        uiManager: { audioPlayer: { activateOpenHomePlaybackAdapter: () => adapter } }
    });
    const bridge = {
        on(key, listener) { callbacks.set(key, listener); return () => callbacks.delete(key); },
        async request(command, payload) {
            if (command === 'remote.authorize') {
                if (!pending.has(payload.requestId)) throw new Error('revoked');
                return { current: true };
            }
            if (command === 'remote.respond') {
                pending.get(payload.requestId)(Response.json(payload.body, { status: payload.status }));
                pending.delete(payload.requestId);
                return { accepted: true };
            }
            return {};
        }
    };
    const hostId = 'uuid:device';
    const host = createIOSRemoteApi(win, bridge);
    await host.rendererReady();
    const source = new PwaNetworkMusicTransport({ windowRef: null, storage: { setItem() {}, getItem() {} }, fetchImpl: async (target, init) => {
        assert.equal(init.headers.Authorization, 'Bearer abcdef');
        if (new URL(target).pathname === '/pwa/v1/info') return Response.json({
            hostId, libraryId: hostId, playerId: hostId, name: 'EffeTune (iOS)', capabilities: { playback: true, effects: false, sharing: false }
        });
        const requestId = crypto.randomUUID();
        return new Promise(resolve => {
            pending.set(requestId, resolve);
            callbacks.get('ios-player-request')({ requestId, method: init.method, playerId: hostId, body: init.body ? JSON.parse(init.body) : {} });
        });
    } });
    try {
        const { playerId } = await source.register('http://192.168.1.3:47300/?t=abcdef');
        const current = await source.networkMusicGetPlayerState({ playerId });
        assert.equal(current.currentTrack.title, 'Song');
        assert.equal(current.position, 5);
        assert.doesNotMatch(JSON.stringify(current), /private|secret/);
        assert.equal((await source.networkMusicPlayerCommand({ playerId, action: 'volume', value: 30 })).volume, 30);
        assert.deepEqual(executed.map(action => [action.service, action.action]), [['Playlist', 'Snapshot'], ['Volume', 'SetVolume']]);
        await assert.rejects(source.networkMusicPlayerCommand({ playerId, action: 'volume', value: -1 }), { code: 'unsupported' });
        assert.equal(executed.length, 2);
    } finally {
        source.dispose();
        await host.rendererUnavailable();
        assert.equal(callbacks.size, 0);
    }
});

test('iOS accepts another paired library’s track only after checking the player grant', async () => {
    const listeners = new Map(), actions = [], replies = [];
    const hostId = 'uuid:iphone', url = 'http://192.168.1.8:47300/pwa/v1/media/' + 'a'.repeat(32);
    let target = { hostId, playerId: hostId };
    let received;
    const bridge = { on(event, fn) { listeners.set(event, fn); return () => listeners.delete(event); },
        async request(command, payload) {
            if (command === 'upnp.http') {
                assert.equal(payload.url, url.replace('/media/', '/grant/'));
                return { status: 200, text: JSON.stringify({ audience: 'player', target }) };
            }
            if (command === 'gateway.register') return { playbackUrl: 'http://127.0.0.1:18765/upnp-media?token=local' };
            if (command === 'remote.respond') { replies.push(payload); received(); }
            return {};
        } };
    const adapter = { queue: [], getSnapshot: () => ({ avTransport: {}, volume: {} }),
        enqueueAction(action, respond) { actions.push(action); this.commandChain = respond({ ok: true }); } };
    const api = createIOSRemoteApi({ uiManager: { audioPlayer: { activateOpenHomePlaybackAdapter: () => adapter } } }, bridge);
    const body = { action: 'replace', tracks: [{ metadata: '', title: 'Song', uri: url, resources: [{ uri: url, protocolInfo: 'http-get:*:audio/flac:*' }] }] };
    async function submit() {
        const done = new Promise(resolve => { received = resolve; });
        listeners.get('ios-player-request')({ requestId: crypto.randomUUID(), playerId: hostId, route: 'player', method: 'POST', body });
        await done;
        return replies.at(-1).status;
    }
    try {
        assert.equal(await submit(), 200);
        assert.equal(actions[0].action, 'PlayNetworkItems');
        assert.match(actions[0].args.items[0].uri, /127\.0\.0\.1:18765/);
        assert.match(actions[0].args.items[0].metadata, /Song/);
        target = { hostId: 'wrong', playerId: hostId };
        assert.equal(await submit(), 403);
        assert.equal(replies.at(-1).body.error.code, 'forbidden');
        assert.equal(actions.length, 1);
    } finally { await api.rendererUnavailable(); }
});
