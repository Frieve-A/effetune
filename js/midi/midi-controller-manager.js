import { MidiMappingStore, MIDI_SOURCE_KINDS } from './midi-mapping-store.js';
import { ParamAdapter } from './param-adapter.js';
import { MidiMappingEngine } from './midi-mapping-engine.js';
import { LocalInputSources } from './local-input-sources.js';
import { McuProtocol } from './mcu-protocol.js';
import { AutomationScheduler } from './automation-scheduler.js';
import { isAndroidHost, getAndroidBridge } from '../android/bridge.js';
import { getIOSBridge, isIOSHost } from '../ios/bridge.js';
import { requestAndroidMidiAccess, prepareAndroidMidiConfiguration, subscribeAndroidMidiActions } from '../android/midi.js';

const DUPLICATE_DEVICE_SEPARATOR = '\0';

function createPortSlotRegistry() {
  return {
    slotsById: new Map(),
    slotsByName: new Map(),
    slotsByKey: new Map(),
    slotsByPort: new WeakMap()
  };
}

function portId(port) {
  return typeof port.id === 'string' && port.id ? port.id : null;
}

function knownPortSlot(port, registry) {
  const id = portId(port);
  const slot = id ? registry.slotsById.get(id) : registry.slotsByPort.get(port);
  return slot?.name === (port.name || '') ? slot : null;
}

// A port without a usable slot takes over the first same-name slot that no
// connected port holds, so a device that returns under a new port ID keeps its
// key while same-name devices connected together keep numbered keys. Native
// hosts assign the key themselves.
function assignPortSlot(port, registry, held) {
  const name = port.name || '';
  const nativeKey = typeof port.key === 'string' && port.key ? port.key : '';
  const slots = registry.slotsByName.get(name) || [];
  let slot = nativeKey ? registry.slotsByKey.get(nativeKey) : slots.find(candidate => !held.has(candidate));
  if (!slot) {
    const ordinal = slots.length;
    slot = {
      name,
      key: nativeKey || (ordinal === 0 ? name : `${name}${DUPLICATE_DEVICE_SEPARATOR}${ordinal + 1}`)
    };
    slots.push(slot);
    registry.slotsByName.set(name, slots);
    registry.slotsByKey.set(slot.key, slot);
  }
  const id = portId(port);
  if (id) registry.slotsById.set(id, slot);
  return slot;
}

// Known ports keep their slots first; one key never belongs to two connected ports.
function portEntries(portMap, registry) {
  const ports = Array.from(portMap?.values?.() || []);
  const held = new Set();
  const knownSlots = ports.map(port => {
    const slot = knownPortSlot(port, registry);
    if (!slot || port.state === 'disconnected') return slot;
    if (held.has(slot)) return null;
    held.add(slot);
    return slot;
  });
  return ports.map((port, index) => {
    const connected = port.state !== 'disconnected';
    let slot = knownSlots[index];
    if (!slot) {
      slot = assignPortSlot(port, registry, held);
      if (connected) held.add(slot);
    }
    registry.slotsByPort.set(port, slot);
    return { port, name: port.name || '', key: slot.key, index, connected };
  });
}

function portList(portMap, registry) {
  return portEntries(portMap, registry).map(({ port, ...entry }) => entry);
}

// requestMIDIAccess() can hang for the whole session when a MIDI driver
// blocks the browser's MIDI service (some software synthesizers raise modal
// dialogs from their driver). The request is therefore bounded so the rest of
// the controller mapping runtime keeps working without it.
const DEFAULT_MIDI_ACCESS_TIMEOUT_MS = 15000;
const MIDI_ACCESS_TIMED_OUT = Symbol('midi-access-timed-out');

function createMidiStallError(timeoutMs) {
  const error = new Error(`MIDI access request did not complete within ${timeoutMs} ms`);
  error.name = 'TimeoutError';
  return error;
}

export class MidiControllerManager {
  constructor({
    windowRef = globalThis.window,
    navigatorRef = globalThis.navigator,
    store,
    adapter,
    engine,
    localInputSources,
    mcuProtocol,
    automationScheduler,
    midiAccessTimeoutMs = DEFAULT_MIDI_ACCESS_TIMEOUT_MS
  } = {}) {
    this.window = windowRef;
    this.navigator = navigatorRef;
    this.adapter = adapter || new ParamAdapter();
    this.store = store || new MidiMappingStore({
      pluginManager: windowRef?.pluginManager,
      adapter: this.adapter,
      isElectron: Boolean(windowRef?.electronIntegration?.isElectron),
      onPersistenceFailure: () => {
        windowRef?.uiManager?.setError?.('error.controllerMappingSaveFailed', true);
      }
    });
    this.engine = engine || new MidiMappingEngine({ store: this.store, adapter: this.adapter, windowRef });
    this.automationScheduler = automationScheduler || new AutomationScheduler({ engine: this.engine });
    this.localInputs = localInputSources || new LocalInputSources({
      engine: this.engine,
      store: this.store,
      windowRef,
      navigatorRef
    });
    this.mcu = mcuProtocol || new McuProtocol({
      engine: this.engine,
      adapter: this.adapter,
      store: this.store,
      getOutput: key => this.findOutput(key),
      windowRef
    });
    this.midiAccess = null;
    this.midiAccessError = null;
    this.midiRequest = null;
    this.midiAccessTimer = null;
    this.midiAccessStalled = false;
    this.midiAccessTimeoutMs = midiAccessTimeoutMs;
    this.midiStateListening = false;
    this.inputPortSlots = createPortSlotRegistry();
    this.outputPortSlots = createPortSlotRegistry();
    this.mappingDialogOpen = false;
    this.deviceListOpen = false;
    this.learnActive = false;
    this.learnCallback = null;
    this.performanceInputKey = '';
    this.performanceInputCallback = null;
    this.outputDeviceKey = '';
    this.disposed = false;
    this.changeListeners = new Set();
    if (isAndroidHost(this.window)) this.unsubscribeNativeActions = subscribeAndroidMidiActions(this.window);
    this.handleStateChange = () => {
      if (this.disposed) return;
      this.bindInputs();
      this.mcu.startFeedbackPoller();
      this.emitChange();
    };
    this.unsubscribeStore = this.store.subscribe(() => {
      if (this.disposed) return;
      this.automationScheduler.sync(isAndroidHost(this.window) ? [] : this.store.mappings);
      void this.syncRuntime().catch(error => {
        console.error('Controller mapping activation failed:', error);
        this.window?.uiManager?.setError?.('error.controllerMappingSaveFailed', true);
      });
    });
  }

  async initialize(initialConfig = this.window?.appConfig) {
    if (this.disposed) return this;
    await this.store.initialize(initialConfig);
    if (this.disposed) return this;
    this.automationScheduler.sync(isAndroidHost(this.window) ? [] : this.store.mappings);
    await this.syncRuntime();
    return this;
  }

  isSupported() {
    return isAndroidHost(this.window) || isIOSHost(this.window) || typeof this.navigator?.requestMIDIAccess === 'function';
  }

  listInputs() {
    return portList(this.midiAccess?.inputs, this.inputPortSlots);
  }

  listOutputs() {
    return portList(this.midiAccess?.outputs, this.outputPortSlots);
  }

  listGamepads() {
    return Array.from(this.navigator?.getGamepads?.() || [])
      .filter(gamepad => gamepad && gamepad.connected !== false)
      .map(gamepad => ({ name: gamepad.id, connected: true }));
  }

  getDeviceDisplayName(key) {
    const slot = this.inputPortSlots.slotsByKey.get(key) || this.outputPortSlots.slotsByKey.get(key);
    if (slot) return slot.name;
    return key.split(DUPLICATE_DEVICE_SEPARATOR, 1)[0];
  }

  onChange(listener) {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  emitChange() {
    if (this.disposed) return;
    const state = {
      inputs: this.listInputs(),
      outputs: this.listOutputs(),
      gamepads: this.listGamepads(),
      midiError: this.midiAccessError
    };
    this.changeListeners.forEach(listener => listener(state));
  }

  hasMidiMappings() {
    return this.store.mappings.some(mapping => MIDI_SOURCE_KINDS.has(mapping.source.kind));
  }

  // Controller Mapping is left out: it shows MIDI devices only once something
  // else has obtained access.
  needsMidiAccess() {
    return this.hasMidiMappings() || this.learnActive || this.usesMusicalMidi() || this.deviceListOpen;
  }

  async syncRuntime() {
    if (this.disposed) return;
    if (isAndroidHost(this.window)) {
      await this.syncNativeConfiguration();
      if (this.disposed) return;
    }
    this.localInputs.syncSubscriptions(this.store.mappings, {
      dialogOpen: this.mappingDialogOpen || this.learnActive
    });
    if (this.needsMidiAccess()) await this.ensureMidiAccess();
    if (this.disposed) return;
    this.setMidiRuntimeActive(this.needsMidiAccess() || (this.mappingDialogOpen && Boolean(this.midiAccess)));
    this.mcu.startFeedbackPoller();
    this.emitChange();
  }

  syncNativeConfiguration() {
    const config = prepareAndroidMidiConfiguration(this.store, this.adapter, this.learnActive);
    const pending = (this.nativeConfigPromise || Promise.resolve()).catch(() => {}).then(() =>
      getAndroidBridge().request('midi.configure', config));
    this.nativeConfigPromise = pending;
    return pending;
  }

  async ensureMidiAccess() {
    if (this.disposed) return null;
    const sysex = this.usesMusicalMidi();
    if (!this.isSupported() || this.midiAccess && (!sysex || this.midiAccess.sysexEnabled !== false)) return this.midiAccess;
    if (this.midiRequest) {
      await this.midiRequest;
      return sysex && this.midiAccess?.sysexEnabled === false ? this.ensureMidiAccess() : this.midiAccess;
    }
    // A MIDI request past its deadline means the browser's MIDI service is
    // stuck inside a driver. Asking again would only queue behind it, so no new
    // request starts until that one settles; other input kinds keep working.
    if (this.midiAccessStalled) return null;
    let request;
    try {
      if (isIOSHost(this.window)) request = requestAndroidMidiAccess(getIOSBridge(this.window), { closeInputs: true });
      else if (isAndroidHost(this.window)) request = requestAndroidMidiAccess();
      else request = Promise.resolve(this.navigator.requestMIDIAccess({ sysex }));
    } catch (error) {
      request = Promise.reject(error);
    }
    const outcome = request.then(access => ({ access }), error => ({ error }));
    const timedOut = new Promise(resolve => {
      this.midiAccessTimer = setTimeout(() => resolve(MIDI_ACCESS_TIMED_OUT), this.midiAccessTimeoutMs);
      this.midiAccessTimer?.unref?.();
    });
    this.midiRequest = Promise.race([outcome, timedOut])
      .then(result => {
        clearTimeout(this.midiAccessTimer);
        this.midiAccessTimer = null;
        if (this.disposed) return null;
        if (result === MIDI_ACCESS_TIMED_OUT) {
          this.midiAccessStalled = true;
          this.midiAccessError = createMidiStallError(this.midiAccessTimeoutMs);
          console.warn('MIDI access did not respond in time. MIDI stays off until the request settles; other controller mappings remain active.');
          outcome.then(late => this.adoptLateMidiAccess(late));
          return null;
        }
        return this.settleMidiAccess(result);
      })
      .finally(() => {
        this.midiRequest = null;
        if (!this.disposed) this.emitChange();
      });
    return this.midiRequest;
  }

  settleMidiAccess(result) {
    if (result.error) {
      this.midiAccessError = result.error;
      console.warn('MIDI access is unavailable. Controller mappings remain saved.');
      return null;
    }
    if (this.midiAccess !== result.access) this.setMidiRuntimeActive(false);
    this.midiAccess = result.access;
    this.midiAccessError = null;
    return result.access;
  }

  // A request that settles after its deadline still decides the outcome, so a
  // slow but healthy driver ends up connected and a late failure can be retried.
  adoptLateMidiAccess(result) {
    if (this.disposed) return;
    this.midiAccessStalled = false;
    if (this.settleMidiAccess(result)) void this.syncRuntime();
    else this.emitChange();
  }

  bindInputs() {
    if (this.disposed || !this.midiAccess) return;
    const inputs = portEntries(this.midiAccess.inputs, this.inputPortSlots);
    portEntries(this.midiAccess.outputs, this.outputPortSlots);
    for (const { port: input } of inputs) {
      input.onmidimessage = event => this.onMidiMessage(input, event);
    }
  }

  setMidiRuntimeActive(active) {
    if (!this.midiAccess) return;
    if (active) {
      if (this.disposed) return;
      if (!this.midiStateListening) {
        this.midiAccess.addEventListener?.('statechange', this.handleStateChange);
        if (!this.midiAccess.addEventListener) this.midiAccess.onstatechange = this.handleStateChange;
        this.midiStateListening = true;
      }
      this.bindInputs();
      return;
    }
    if (this.midiStateListening) {
      this.midiAccess.removeEventListener?.('statechange', this.handleStateChange);
      if (this.midiAccess.onstatechange === this.handleStateChange) this.midiAccess.onstatechange = null;
      this.midiStateListening = false;
    }
    for (const input of this.midiAccess.inputs.values()) input.onmidimessage = null;
  }

  parseGenericMessage(data) {
    if (!data || data.length < 2 || data[0] >= 0xf8) return null;
    const type = data[0] & 0xf0;
    const channel = data[0] & 0x0f;
    if (type === 0xb0 && data.length >= 3) {
      return { source: { kind: 'cc', channel, number: data[1] }, value: data[2] };
    }
    if ((type === 0x90 || type === 0x80) && data.length >= 3) {
      const pressed = type === 0x90 && data[2] > 0;
      return {
        source: { kind: 'note', channel, number: data[1] },
        value: { pressed, velocity: data[2] }
      };
    }
    if (type === 0xe0 && data.length >= 3) {
      return {
        source: { kind: 'pitchbend', channel },
        value: (data[2] << 7) | data[1]
      };
    }
    return null;
  }

  onMidiMessage(input, event) {
    if (this.disposed) return;
    const deviceKey = portEntries(this.midiAccess?.inputs, this.inputPortSlots)
      .find(entry => entry.port === input)?.key ?? (input.name || '');
    // Musical input includes program change and pressure, which controller
    // mapping does not decode. Deliver it independently before that filter.
    if (deviceKey === this.performanceInputKey &&
        input === this.findInput(this.performanceInputKey)) {
      this.performanceInputCallback?.({
        data: event.data, timeStamp: event.timeStamp, sourceKey: deviceKey, port: input
      });
    }
    const protocol = this.store.getDeviceProtocol(deviceKey);
    const decoded = protocol === 'mcu'
      ? this.mcu.decode(event.data)
      : this.parseGenericMessage(event.data);
    if (!decoded) return;
    if (this.learnActive) {
      if (protocol !== 'mcu' || decoded.kind !== 'mcuTouch') {
        const source = protocol === 'mcu'
          ? {
              kind: decoded.kind,
              channel: decoded.channel || 0,
              number: decoded.number || 0,
              ...(decoded.delta !== undefined ? { delta: decoded.delta } : {})
            }
          : decoded.source;
        const value = protocol === 'mcu'
          ? (decoded.pressed !== undefined ? { pressed: decoded.pressed } : decoded.value ?? decoded.delta)
          : decoded.value;
        this.captureMidiLearn(deviceKey, source, value, protocol);
      }
      return;
    }
    if (event.nativeConsumed) return;
    if (protocol === 'mcu') {
      if (decoded.kind === 'mcuTouch') {
        this.mcu.setTouched(deviceKey, decoded.channel, decoded.pressed);
        return;
      }
      const source = {
        kind: decoded.kind,
        channel: decoded.channel || 0,
        number: decoded.number || 0,
        ...(decoded.delta !== undefined ? { delta: decoded.delta } : {})
      };
      if (this.mcu.shouldIgnoreInput(deviceKey, source)) return;
      const value = decoded.pressed !== undefined
        ? { pressed: decoded.pressed }
        : decoded.value ?? decoded.delta;
      this.engine.onSourceEvent(deviceKey, source, value);
      return;
    }
    this.engine.onSourceEvent(deviceKey, decoded.source, decoded.value);
  }

  captureMidiLearn(deviceKey, source, value, protocol) {
    if (!this.learnCallback) return false;
    if (source.kind === 'note' && !value?.pressed) return false;
    if (source.kind === 'mcuButton' && !value?.pressed) return false;
    if (source.kind === 'mcuButton' && source.number >= 104 && source.number <= 112) return false;
    const callback = this.learnCallback;
    this.cancelLearn();
    callback({ device: deviceKey, source: { ...source }, protocol });
    return true;
  }

  async startLearn(callback) {
    if (this.disposed) return;
    this.cancelLearn();
    this.learnActive = true;
    this.learnCallback = result => {
      const activeCallback = callback;
      this.cancelLearn();
      activeCallback(result);
    };
    this.localInputs.startLearn(this.learnCallback, () => {
      this.cancelLearn();
      this.emitChange();
    });
    await this.syncRuntime();
  }

  cancelLearn() {
    const wasLearning = this.learnActive;
    this.learnCallback = null;
    this.learnActive = false;
    if (wasLearning && !this.disposed && isAndroidHost(this.window)) {
      void this.syncNativeConfiguration().catch(error => console.error('Android MIDI learn cleanup failed:', error));
    }
    this.localInputs.cancelLearn();
    if (!this.disposed) {
      this.localInputs.syncSubscriptions(this.store.mappings, { dialogOpen: this.mappingDialogOpen });
    }
  }

  // Controller Mapping ('mapping') and the Audio Configuration device list
  // ('devices') keep separate flags so closing one leaves the other's needs intact.
  async setDialogOpen(open, dialog = 'mapping') {
    if (this.disposed) return;
    if (dialog === 'devices') {
      this.deviceListOpen = Boolean(open);
    } else {
      this.mappingDialogOpen = Boolean(open);
      if (!open) this.cancelLearn();
    }
    await this.syncRuntime();
  }

  async setDeviceProtocol(key, protocol) {
    return this.store.setDeviceProtocol(key, protocol);
  }

  findOutput(key) {
    if (!this.midiAccess) return null;
    return portEntries(this.midiAccess.outputs, this.outputPortSlots).find(entry =>
      entry.key === key && entry.connected
    )?.port || null;
  }

  findInput(key) {
    if (!this.midiAccess) return null;
    return portEntries(this.midiAccess.inputs, this.inputPortSlots).find(entry =>
      entry.key === key && entry.connected
    )?.port || null;
  }

  // Musical input and file-playback output carry SysEx and keep the runtime alive for hot-plug.
  usesMusicalMidi() {
    return Boolean(this.performanceInputKey || this.outputDeviceKey);
  }

  async setOutputDevice(key) {
    if (this.disposed) return;
    this.outputDeviceKey = typeof key === 'string' ? key : '';
    await this.syncRuntime();
  }

  getSelectedOutput() {
    return this.outputDeviceKey ? this.findOutput(this.outputDeviceKey) : null;
  }

  async setPerformanceInput(key, callback) {
    if (this.disposed) return;
    this.performanceInputKey = typeof key === 'string' ? key : '';
    this.performanceInputCallback = typeof callback === 'function' ? callback : null;
    await this.syncRuntime();
  }

  async openDialog() {
    const { MidiMappingDialog } = await import('./midi-mapping-dialog.js');
    if (!this.dialog) this.dialog = new MidiMappingDialog({ manager: this, windowRef: this.window });
    return this.dialog.open();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.performanceInputKey = '';
    this.performanceInputCallback = null;
    this.outputDeviceKey = '';
    if (this.midiAccessTimer) {
      clearTimeout(this.midiAccessTimer);
      this.midiAccessTimer = null;
    }
    this.cancelLearn();
    this.unsubscribeStore?.();
    this.unsubscribeNativeActions?.();
    this.automationScheduler.dispose();
    this.localInputs.dispose();
    this.engine.dispose();
    this.mcu.dispose();
    if (this.midiAccess) {
      this.setMidiRuntimeActive(false);
      this.midiAccess.close?.();
    }
    this.changeListeners.clear();
  }
}
