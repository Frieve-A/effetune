import { base64ToBytes, bytesToBase64 } from '../android/bridge.js';
import { loadWebAudioPreferences } from '../electron/webSettingsStorage.js';
import { getIOSBridge } from './bridge.js';

const CHUNK_BYTES = 256 * 1024;
const MAX_FEED_PENDING = 256 * 1024;

export function iosAudioDriver(preferences = loadWebAudioPreferences()) {
    return preferences?.iosAudioDriver === 'standard' ? 'standard' : 'coreaudio';
}

// Adapt the iOS host to the same local ports used by the desktop engine.
export class IOSAudioEngine {
    constructor(bridge = getIOSBridge()) {
        this.bridge = bridge;
    }

    requestMicrophoneAccess() {
        return this.bridge.request('engine.microphonePermission').then(result => result.granted === true);
    }

    async connect(driver, { signal } = {}) {
        await this.stop();
        signal?.throwIfAborted();
        const id = crypto.randomUUID();
        const links = ['control', 'feed', 'file'].map(kind => {
            const { port1, port2 } = new MessageChannel();
            return { kind, port1, port2, tail: Promise.resolve() };
        });
        const session = { id, links, feedPending: 0, droppedFeedPackets: 0, failed: false, closed: false };
        this.session = session;
        session.detachFrame = this.bridge.on('engine.frame', frame => {
            if (frame.id !== id || session.closed) return;
            const { kind, message, attachment } = frame;
            const buffer = typeof attachment === 'string' ? base64ToBytes(attachment).buffer : undefined;
            if (kind === 'network') session.network?.postMessage({ ...message, data: buffer });
            else if (kind === 'telemetry') links[0].port2.postMessage({ ...message, packet: buffer, recycle: false });
            else if (kind === 'control') {
                if (message.type === 'powerObservation') {
                    message.droppedFeedPackets = (message.droppedFeedPackets ?? 0) + session.droppedFeedPackets;
                }
                links[0].port2.postMessage(buffer ? { ...message, attachment: buffer } : message);
            }
        });
        session.abort = () => { void this.stop(id).catch(console.warn); };
        signal?.addEventListener('abort', session.abort, { once: true });
        session.signal = signal;
        for (const link of links) {
            link.port2.onmessage = ({ data }) => this.queue(session, link, data);
        }
        session.opening = this.bridge.request('engine.start', { id, backend: driver === 'null' ? 'null' : 'coreaudio' });
        try {
            await session.opening;
            signal?.throwIfAborted();
            return { ports: links.map(link => link.port1), connectionToken: id };
        } catch (error) {
            await this.stop(id).catch(console.warn);
            throw error;
        }
    }

    queue(session, link, { attachment, ...message }) {
        if (session.closed || session.failed) return;
        const size = attachment?.byteLength ?? 0;
        if (link.kind === 'feed') {
            if (session.feedPending + size > MAX_FEED_PENDING) {
                session.droppedFeedPackets++;
                return;
            }
            session.feedPending += size;
        }
        link.tail = link.tail.then(async () => {
            if (session.closed || session.failed) return;
            const frame = { id: session.id, kind: link.kind, message };
            if (size > CHUNK_BYTES) {
                const transfer = crypto.randomUUID();
                const bytes = new Uint8Array(attachment);
                for (let offset = 0; offset < size; offset += CHUNK_BYTES) {
                    if (session.closed) return;
                    await this.bridge.request('engine.upload', { id: session.id, transfer, offset, byteLength: size,
                        data: bytesToBase64(bytes.subarray(offset, offset + CHUNK_BYTES)) });
                }
                frame.transfer = transfer;
            } else if (size) {
                frame.attachment = bytesToBase64(new Uint8Array(attachment));
            }
            if (!session.closed) await this.bridge.request('engine.send', frame);
        }).catch(error => {
            if (session.closed || session.failed) return;
            if (link.kind === 'feed' && message.type === 'feed' && error?.code === 'engine-busy') {
                session.droppedFeedPackets++;
                return;
            }
            session.failed = true;
            console.warn('iOS native audio connection failed:', error);
            session.links[0].port2.postMessage({ type: 'engineFailure', reason: 'connection' });
        }).finally(() => {
            if (link.kind === 'feed') session.feedPending -= size;
        });
    }

    attachNetworkPort(port, endpointEpoch) {
        const session = this.session;
        if (!session || session.closed) { port?.close(); return; }
        session.network?.close();
        session.network = port;
        const control = session.links[0];
        if (port) {
            port.onmessage = ({ data }) => {
                if (data?.type === 'pcm-ack' || data?.type === 'setNetworkOutputPort') this.queue(session, control, { ...data, endpointEpoch });
            };
        }
        this.queue(session, control, { type: 'setNetworkOutputPort', attached: Boolean(port), endpointEpoch });
    }

    async stop(id = this.session?.id) {
        const session = this.session;
        if (!session || id !== session.id) return;
        this.session = null;
        session.closed = true;
        session.signal?.removeEventListener('abort', session.abort);
        session.detachFrame();
        session.network?.close();
        for (const { port1, port2 } of session.links) { port1.close(); port2.close(); }
        await session.opening?.catch(() => {});
        await this.bridge.request('engine.stop', { id });
    }
}
