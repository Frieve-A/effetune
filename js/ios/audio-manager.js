import { loadWebAudioPreferences } from '../electron/webSettingsStorage.js';
import { NativeAudioManager } from '../native/audio-manager.js';
import { IOSAudioEngine } from './audio-engine.js';

export class IOSAudioManager extends NativeAudioManager {
    get isElectronNative() { return false; }
    get isIOSCoreAudio() { return true; }
    get supportsNativeAudioUnits() { return this.ready?.[0]?.iosAudioUnits === true; }

    constructor(pipelineManager, { engine = new IOSAudioEngine() } = {}) {
        super(pipelineManager, { bridge: engine });
    }

    get processingContextState() {
        if (!this.session) return 'unavailable';
        return this.deviceStreamState ?? 'suspended';
    }

    receive(frame) {
        if (frame.type === 'sessionState') {
            if (frame.state === 'running') this.deviceStreamState = 'running';
            else if (['stopped', 'closed', 'failed'].includes(frame.state)) this.deviceStreamState = 'suspended';
        }
        super.receive(frame);
    }

    connectEngine(driver, options) { return this.bridge.connect(driver, options); }
    requestMicrophoneAccess() { return this.bridge.requestMicrophoneAccess(); }

    initAudio(preferences) {
        // WebKit feeds the native mixer. Its media playback must not interrupt the Core Audio output.
        const session = globalThis.navigator?.audioSession;
        if (session) session.type = 'ambient';
        return super.initAudio({ ...(preferences ?? loadWebAudioPreferences()), audioDriver: 'coreaudio' });
    }

    setNetworkOutputPort(port) {
        if (this.pendingNetworkPort) this.pendingNetworkPort.close();
        if (port && !this.ready?.[0]) this.pendingNetworkPort = port;
        else {
            this.pendingNetworkPort = null;
            this.bridge.attachNetworkPort(port, this.ready?.[0]?.endpointEpoch);
        }
    }

    restoreEndpoint(endpoint, data, configure) {
        super.restoreEndpoint(endpoint, data, configure);
        if (endpoint.port.branch) return;
        if (this.pendingNetworkPort) {
            const pending = this.pendingNetworkPort;
            this.pendingNetworkPort = null;
            this.bridge.attachNetworkPort(pending, data.endpointEpoch);
        }
    }
}
