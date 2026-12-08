import { base64ToBytes, bytesToBase64 } from '../android/bridge.js';

const features = ['origin', 'savePreset', 'irSync', 'sync1', 'irSelection', 'describe1'];
const mutations = new Set(['chain', 'params', 'bypass', 'edit', 'history', 'slot', 'copySlot', 'loadPreset', 'selectIR']);
const chunkSize = 512 * 1024;
const maximumIR = 64 * 1024 * 1024;

async function writeMessage(bridge, clientId, message) {
    const text = JSON.stringify(message);
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > 4 * 1024 * 1024) throw new Error('response too large');
    if (bytes.length < 256 * 1024) return bridge.request('remoteSocket.send', { clientId, text });
    for (let offset = 0; offset < bytes.length; offset += 256 * 1024) {
        const part = bytes.subarray(offset, offset + 256 * 1024);
        await bridge.request('remoteSocket.sendPart', { clientId, offset, total: bytes.length, data: bytesToBase64(part) });
    }
}

export function createIOSRemoteEffects(bridge, createMusicService, loadProtocol = () => import('../android/remote-music-protocol.js')) {
    const clients = new Map(), requests = new Map();
    let snapshot = {}, snapshotText = '', revision = 0, reserved = 0, listener, actions = Promise.resolve();
    const state = extra => ({ op: 'state', rev: revision, host: 'EffeTune (iOS)', ...snapshot, ...extra });
    function send(client, message) {
        const done = client.writes.then(() => {
            if (clients.get(client.id) !== client) throw new Error('disconnected');
            return writeMessage(bridge, client.id, message);
        });
        client.writes = done.catch(() => {});
        return done;
    }
    // State changes supersede each other while a slow client drains an earlier message.
    function notify(client, message) {
        client.notifications.set(message.op, message);
        if (client.flushing) return;
        client.flushing = true;
        void (async () => {
            try {
                while (client.notifications.size && clients.get(client.id) === client) {
                    const [op, next] = client.notifications.entries().next().value;
                    client.notifications.delete(op);
                    await send(client, next);
                }
            } catch { /* The socket may close during the write. */ }
            finally { client.flushing = false; }
        })();
    }
    function change(value) {
        if (!value) return false;
        const text = JSON.stringify(value);
        if (text === snapshotText) return false;
        snapshot = value;
        snapshotText = text;
        revision++;
        return true;
    }
    function dropUpload(client, id) {
        const upload = client.uploads.get(id);
        if (!upload) return;
        reserved -= upload.bytes;
        client.uploads.delete(id);
    }
    function uploadPart(client, message) {
        const { id, bytes, total, index, data } = message;
        if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > maximumIR ||
            !Number.isInteger(total) || total < 1 || total > 1024 || !Number.isInteger(index) || index < 0 || index >= total ||
            typeof data !== 'string' || data.length > Math.ceil(chunkSize / 3) * 4) throw new Error('invalid IR chunk');
        const part = base64ToBytes(data);
        if (!part.length || part.length > chunkSize) throw new Error('invalid IR chunk');
        if (index === 0) {
            dropUpload(client, id);
            if (reserved + bytes > maximumIR || client.uploads.size >= 2) throw new Error('too many uploads');
            const name = typeof message.name === 'string' ? message.name.trim().slice(0, 512) : '';
            const ext = String(message.ext || '').toLowerCase().replace(/^\./, '');
            if (!name || !/^[a-z0-9]{1,10}$/.test(ext)) throw new Error('invalid IR filename');
            client.uploads.set(id, { bytes, total, parts: [], size: 0, name, ext });
            reserved += bytes;
        }
        const entry = client.uploads.get(id);
        if (!entry || entry.total !== total || entry.bytes !== bytes || entry.parts.length !== index || entry.size + part.length > bytes) {
            throw new Error('chunk out of order');
        }
        entry.parts.push(part);
        entry.size += part.length;
        if (index + 1 !== total) return null;
        if (entry.size !== bytes) throw new Error('size mismatch');
        const joined = new Uint8Array(bytes);
        let offset = 0;
        for (const item of entry.parts) { joined.set(item, offset); offset += item.length; }
        dropUpload(client, id);
        return { op: 'putIR', id, name: entry.name, ext: entry.ext, data: joined };
    }
    async function respond(result) {
        const request = requests.get(result.requestId);
        if (!request) return;
        const { client, message, seq } = request;
        const ack = (ok, extras = {}) => send(client, { op: 'ack', seq, ok, ...extras });
        if (!result.ok) { await ack(false, { error: result.error || 'unavailable' }); return; }
        const changed = change(result.snapshot);
        if (message.op === 'getIR') {
            const data = result.data;
            if (!(data instanceof Uint8Array) || data.length > maximumIR) { await ack(false, { error: 'ir unreadable' }); return; }
            const total = Math.ceil(data.length / chunkSize);
            for (let index = 0; index < total; index++) {
                await send(client, { op: 'irChunk', seq, id: message.id, name: result.name, ext: result.ext, index, total,
                    bytes: data.length, data: bytesToBase64(data.subarray(index * chunkSize, (index + 1) * chunkSize)) });
            }
        }
        const mutating = mutations.has(message.op);
        await ack(true, mutating ? { rev: revision, ...(result.skipped?.length && { skipped: result.skipped }) } : {});
        if (changed || mutating) for (const other of clients.values()) {
            if (other === client && ['get', 'hello'].includes(message.op)) continue;
            notify(other, state({ origin: mutating ? 'remote' : 'local', ...(mutating && other === client && { seq }) }));
        }
        switch (message.op) {
        case 'hello': await send(client, state({ origin: 'remote', seq, appName: 'EffeTune',
            features: client.limited ? features : [...features, 'music1'], effects: result.effects ?? [] })); break;
        case 'get': await send(client, state({ origin: 'remote', seq })); break;
        case 'listPresets': await send(client, { op: 'presets', seq, names: result.names ?? [] }); break;
        case 'getPreset': await send(client, { op: 'preset', seq, name: result.name, pipeline: result.pipeline }); break;
        case 'listIRs': await send(client, { op: 'irs', seq, items: result.items }); break;
        case 'presets': await send(client, { op: 'presets', seq, presets: result.presets }); break;
        case 'describeEffects': await send(client, { op: 'effects', seq, effects: result.effects }); break;
        }
    }
    async function handle({ clientId, requestId, text }) {
        const client = clients.get(clientId);
        if (!client) return;
        const args = { clientId, requestId };
        const isCurrent = () => clients.get(clientId) === client;
        const authorize = async () => {
            if (!isCurrent()) throw new Error('unauthorized');
            await bridge.request('remoteSocket.authorize', args);
            if (!isCurrent()) throw new Error('unauthorized');
            return true;
        };
        let message, seq;
        try {
            await authorize();
            try { message = JSON.parse(text); } catch { throw new Error('invalid-json'); }
            if (!message || Array.isArray(message) || typeof message.op !== 'string') throw new Error('invalid-message');
            seq = Number.isSafeInteger(message.seq) ? message.seq : undefined;
            if (message.op === 'hello') {
                if (message.v !== undefined && message.v !== 1) throw new Error('unsupported-version');
                client.sync = message.sync === 1;
                const info = Object.fromEntries(['app', 'version', 'build'].filter(key => typeof message[key] === 'string')
                    .map(key => [key, message[key].replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80)]));
                await bridge.request('remoteSocket.hello', { ...args, ...info });
            }
            const { MUSIC_OPS, dispatchMusic } = await loadProtocol();
            if (MUSIC_OPS.has(message.op)) {
                if (client.limited) throw new Error('unauthorized');
                await send(client, { op: 'ack', ok: true, seq });
                const service = createMusicService(authorize, isCurrent);
                const reply = await dispatchMusic(service, { controlId: 'local', name: 'EffeTune (iOS)', available: true },
                    message, isCurrent, authorize);
                await authorize();
                await send(client, { op: 'musicResult', seq, ...reply });
                return;
            }
            requests.set(requestId, { client, message, seq });
            if (message.op === 'putIR') {
                message = uploadPart(client, message);
                if (!message) { await send(client, { op: 'ack', seq, ok: true }); return; }
            }
            await listener({ requestId, message, mutationOptions: { beforeCommit: authorize, isCurrent, remoteRequestId: requestId } });
        } catch (error) {
            if (message?.op === 'putIR') dropUpload(client, message.id);
            if (isCurrent()) await send(client, { op: 'ack', seq, ok: false, error: error.message || 'request failed' });
        } finally {
            requests.delete(requestId);
            if (isCurrent()) await bridge.request('remoteSocket.finish', args);
        }
    }
    function disconnect({ clientId }) {
        const client = clients.get(clientId);
        if (client) for (const id of client.uploads.keys()) dropUpload(client, id);
        clients.delete(clientId);
    }
    const off = [bridge.on('ios-remote-connected', ({ clientId, effectsOnly }) => {
        clients.set(clientId, { id: clientId, limited: effectsOnly, sync: false, uploads: new Map(),
            notifications: new Map(), writes: Promise.resolve() });
    }), bridge.on('ios-remote-closed', disconnect), bridge.on('ios-remote-frame', frame => {
        actions = actions.then(() => handle(frame)).catch(error => console.debug('iOS remote connection ended', error));
    })];
    return { onRequest(callback) { listener = callback; return () => { listener = null; }; }, respond,
        async publishState(value) { if (change(value)) for (const client of clients.values()) notify(client, state({ origin: 'local' })); },
        async notifyPresets() { for (const client of clients.values()) if (client.sync) notify(client, { op: 'presetsChanged' }); },
        async notifyIrs() { for (const client of clients.values()) if (client.sync) notify(client, { op: 'irsChanged' }); },
        dispose() { off.forEach(remove => remove()); for (const clientId of clients.keys()) disconnect({ clientId }); }
    };
}
