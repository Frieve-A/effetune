import { base64ToBytes, bytesToBase64 } from '../android/bridge.js';
import { NativeMeasurement } from '../../features/measurement/audio-utils/native-measurement.js';
import { getIOSBridge } from './bridge.js';

export class IOSMeasurement extends NativeMeasurement {
    constructor(bridge = getIOSBridge()) {
        super('ios', bridge);
    }

    listDevices() {
        return this.bridge.request('measurement.devices');
    }

    async openDevices(options, signal) {
        signal.throwIfAborted();
        const requestId = crypto.randomUUID();
        const setup = new AbortController();
        this.opening = setup;
        const abort = () => setup.abort(signal.reason);
        setup.signal.addEventListener('abort', () => {
            void this.bridge.request('measurement.abortOpen', { requestId })
                .catch(error => console.warn('Could not cancel iOS measurement setup:', error));
        }, { once: true });
        signal.addEventListener('abort', abort, { once: true });
        try {
            return await super.openDevices({ ...options, requestId }, setup.signal);
        } finally {
            signal.removeEventListener('abort', abort);
            this.opening = null;
        }
    }

    close() {
        this.opening?.abort();
        return super.close();
    }

    connectClient() {
        const lifetime = new AbortController();
        const request = async ({ type, attachment, ...payload }) => {
            lifetime.signal.throwIfAborted();
            if (attachment) payload.pcm = bytesToBase64(new Uint8Array(attachment));
            const reply = await this.bridge.request('measurement.' + type, payload);
            if (reply.pcm) reply.attachment = base64ToBytes(reply.pcm).buffer;
            return reply;
        };
        return { request, send: request, lifetime, close: () => lifetime.abort() };
    }
}
