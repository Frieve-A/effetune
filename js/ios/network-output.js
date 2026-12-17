import { CastPcmConverter } from '../ui/audio-player/live-pcm-core.js';
import { bytesToBase64 } from '../android/bridge.js';
import { supportsProtocol } from '../network-music/upnp/host-core.js';
import { FEEDBACK_FRESHNESS_MS, dlnaFormat, networkFormat, processingRate } from '../network-music/live-protocol.js';
import { DelayLine, L0_MS, framesForMs, observeCastLatency, packetSourceTiming, planOutputDelays } from '../network-music/output-timing.js';
import { createLiveFlacEncoder } from '../network-music/live-flac.js';
import { didl, didlItem, service } from '../network-music/upnp/protocol.js';

const STORAGE = 'effetune.ios.networkOutput.v1';
const FIRST_GET_TIMEOUT_MS = 30000;
const RETRY_MS = 30000;
const RESYNC_TIMEOUT_MS = 30000;
export function hasSavedIOSUPnPOutput(storage) {
  try {
    const saved = JSON.parse(storage?.getItem(STORAGE));
    return saved?.enabled === true && saved.targets?.some(row => row?.type === 'upnp' && row.enabled === true && typeof row.id === 'string');
  } catch { return false; }
}
const trim = (value, min = 0) => Math.max(min, Math.min(2000, Math.round(Number(value) || 0)));

export class IOSNetworkOutput {
  constructor(bridge, win) {
    Object.assign(this, { bridge, win, listeners: new Set(), sessions: new Map(), active: false, revision: 0,
      castDevices: new Map(), configuration: { enabled: false, localEnabled: true, localTrimMs: 0, targets: [] } });
    try {
      const value = JSON.parse(win.localStorage.getItem(STORAGE));
      if (value && Array.isArray(value.targets)) this.configuration = this.normalize(value);
    } catch { /* Storage may be unavailable. */ }
    this.contextRate = 44100;
    this.format = networkFormat(this.configuration, this.contextRate);
    this.detachState = bridge.on('ios-stream-state', ({ id, generation, state, pcm }) => {
      const session = this.sessions.get(id);
      if (!session || session.generation !== generation || session.state === 'unreachable') return;
      if (state === 'unreachable') { this.fail(id, session); return; }
      if (state === 'playing') clearTimeout(session.connectTimer);
      session.state = state;
      session.wantsPcm = pcm === true;
      this.applyDelays();
      this.emit();
    });
    this.detachLatency = bridge.on('ios-stream-latency', ({ id, generation, revision, latencyMs }) => {
      const session = this.sessions.get(id);
      if (!session || session.generation !== generation || session.state !== 'playing') return;
      if (session.type === 'cast') {
        const confirming = session.latencyCandidate != null;
        const value = observeCastLatency(session, latencyMs);
        if (value === 'restart') this.fail(id, session, ++session.failures < 3 ? 0 : RETRY_MS);
        else if (typeof value === 'number') this.acceptLatency(session, value);
        else if (value === 'unchanged' && session.resyncing) this.acceptLatency(session, session.heldLatencyMs ?? session.latencyMs);
        else if (confirming !== (session.latencyCandidate != null)) this.emit();
        return;
      }
      if (revision !== this.route?.revision || !Number.isFinite(latencyMs) || latencyMs < 0 || latencyMs > 10000) return;
      const now = performance.now();
      if (session.measurementRevision !== revision || now - session.measuredAt > FEEDBACK_FRESHNESS_MS) session.history = [];
      session.measurementRevision = revision;
      session.measuredAt = now;
      session.history.push(latencyMs);
      if (session.history.length > 9) session.history.shift();
      const median = [...session.history].sort((a, b) => a - b)[session.history.length >> 1];
      this.acceptLatency(session, session.history.length === 1 || Math.abs(median - session.latencyMs) >= 20 ? Math.round(median) : session.latencyMs);
    });
    this.detachCodec = bridge.on('ios-stream-flac', event => { void this.changeEncoder(event); });
    win.addEventListener('pagehide', () => { this.dispose(); }, { once: true });
  }

  normalize(value) {
    return { ...dlnaFormat(value), enabled: value.enabled === true, localEnabled: value.localEnabled !== false, localTrimMs: trim(value.localTrimMs, -2000),
      targets: value.targets.filter(row => ['upnp', 'cast'].includes(row?.type) && typeof row.id === 'string').slice(0, 128)
        .map(({ id, name, type, enabled, trimMs }) => ({ id, name: String(name ?? id), type, enabled: enabled === true, trimMs: trim(trimMs) })) };
  }

  devices() {
    const direct = this.win.uiManager?.networkMusic?.api?.direct;
    if (direct && !this.direct) {
      this.direct = direct;
      this.detachDevices = direct.onNetworkMusicState(() => { this.reconcile(); this.emit(); });
    }
    return direct?.discovery.devices ?? new Map();
  }

  status() {
    const settings = this.configuration;
    const targets = new Map(settings.targets.map(target => [target.id, { ...target, present: false }]));
    for (const device of this.devices().values()) {
      if (device.available && service(device, 'AVTransport')) targets.set(device.id, { trimMs: 0, enabled: false, ...targets.get(device.id),
        id: device.id, name: device.name, type: 'upnp', present: true });
    }
    for (const device of this.castDevices.values()) targets.set(device.id, { trimMs: 0, enabled: false, ...targets.get(device.id),
      id: device.id, name: device.name, type: 'cast', present: true });
    const plan = this.delayPlan();
    const selected = [...targets.values()].map(row => ({ ...row, state: this.sessions.get(row.id)?.state ?? 'searching',
      note: this.sessions.get(row.id)?.note, syncState: plan?.targets.get(row.id)?.state }));
    return { ...settings, targets: selected, localDelayMs: plan?.localDelayMs ?? 0, syncDelayMs: plan?.goal ?? 0,
      syncRevision: this.revision, syncing: Boolean(this.resyncTimer) || [...this.sessions.values()].some(session =>
        session.state === 'connecting' || session.type === 'cast' && session.state === 'playing' &&
        (session.latencyMs == null || session.latencyCandidate != null)), resyncing: Boolean(this.resyncTimer),
      ...(plan ? { networkTiming: { measured: plan.measured, arrivalMs: plan.arrivalMs, revision: this.route?.revision } } : {}) };
  }

  delayPlan(now = performance.now()) {
    if (!this.active || !this.configuration.enabled || !this.sessions.size) return null;
    const targets = new Map();
    const fresh = Math.abs(now - this.route?.frameTimeMs) <= FEEDBACK_FRESHNESS_MS;
    for (const [id, session] of this.sessions) {
      if (session.state === 'unreachable') continue;
      const measured = session.type !== 'cast' && fresh && session.measurementRevision === this.route?.revision &&
        now - session.measuredAt <= FEEDBACK_FRESHNESS_MS;
      targets.set(id, { known: measured, fallbackMs: (measured || session.type === 'cast' ? session.latencyMs : null) ?? L0_MS,
        delay: session.delay, trimMs: session.trimMs });
    }
    return targets.size ? planOutputDelays({ includesLocal: this.configuration.localEnabled && this.route?.localReachable !== false,
      localMs: this.localOutputMs, localTrimMs: this.configuration.localTrimMs, targets }) : null;
  }

  applyDelays() {
    const plan = this.delayPlan();
    for (const target of plan?.targets.values() ?? []) target.delay.setDelay(target.frames, true);
    const key = JSON.stringify([this.route?.revision, plan?.localDelayMs, ...(plan ? [...plan.targets].map(([id, entry]) =>
      [id, entry.frames, entry.state]) : [])]);
    if (key !== this.planKey) { this.planKey = key; this.revision++; this.emit(); }
  }

  getStatus() { return Promise.resolve(this.status()); }
  getClock() { return Promise.resolve(performance.now()); }
  onStatus(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { const state = this.status(); for (const listener of this.listeners) listener(state); }
  async setPickerOpen(open) {
    this.picker = open === true;
    await Promise.all([this.refreshCast(), open ? this.win.uiManager?.networkMusic?.discover(true) : null]);
    return this.status();
  }
  async setConfiguration(patch) {
    const previousCastIds = new Set(this.configuration.targets.filter(row => row.type === 'cast' && row.enabled).map(row => row.id));
    this.configuration = this.normalize({ ...this.configuration, ...patch });
    const wantedCast = this.configuration.targets.filter(row => row.type === 'cast' && row.enabled);
    if (wantedCast.length > 1) {
      const newlySelected = wantedCast.find(row => !previousCastIds.has(row.id)) ?? wantedCast[0];
      for (const row of wantedCast) row.enabled = row === newlySelected;
    }
    this.win.localStorage.setItem(STORAGE, JSON.stringify(this.configuration));
    this.revision++;
    if (patch.enabled) await this.win.uiManager?.networkMusic?.discover(true);
    await this.refreshCast();
    this.reconcile();
    this.emit();
    return this.status();
  }
  setTargetEnabled(id, enabled) {
    return this.setConfiguration({ targets: this.status().targets.map(row => row.id === id ? { ...row, enabled } : row) });
  }
  async updateRoute(route) {
    const changed = this.active !== (route.active === true);
    this.active = route.active === true;
    if (this.active && this.route && route.frameTimeMs < this.route.frameTimeMs) return;
    this.route = this.active ? route : null;
    const suffix = [route.physicalOutputMs, route.softwareOutputMs, route.dspMs];
    this.localOutputMs = suffix.every(Number.isFinite) ? suffix.reduce((sum, value) => sum + value, 0) : null;
    this.reconcile();
    if (changed) this.emit();
  }

  async refreshCast() {
    const search = this.picker || this.configuration.enabled;
    this.castDevices = new Map((await this.bridge.request('stream.castDevices', { search: Boolean(search) })).map(device => [device.id, device]));
    clearTimeout(this.castTimer);
    if (search && !this.closed) this.castTimer = setTimeout(() => {
      void this.refreshCast().then(() => { this.reconcile(); this.emit(); }).catch(error => console.debug('Cast discovery failed', error));
    }, 3000);
  }
  async resync() {
    if (this.resyncTimer) return this.status();
    this.revision++;
    for (const session of this.sessions.values()) {
      session.resyncing = session.state === 'playing' && (session.type === 'cast' || session.measuredAt != null);
      if (session.resyncing) {
        session.latencySamples = [];
        session.latencyCandidate = null;
        session.history = [];
      }
    }
    if ([...this.sessions.values()].some(session => session.resyncing)) {
      this.resyncTimer = setTimeout(() => this.finishResync(), RESYNC_TIMEOUT_MS);
    }
    this.emit();
    return this.status();
  }

  acceptLatency(session, ms) {
    if (this.resyncTimer) {
      session.heldLatencyMs = ms;
      session.resyncing = false;
      if ([...this.sessions.values()].some(other => other.resyncing)) { this.emit(); return; }
      this.finishResync();
    } else {
      session.latencyMs = ms;
      this.applyDelays();
      this.emit();
    }
  }

  finishResync() {
    if (!this.resyncTimer) return;
    clearTimeout(this.resyncTimer);
    this.resyncTimer = null;
    for (const session of this.sessions.values()) {
      session.resyncing = false;
      if (session.heldLatencyMs != null) session.latencyMs = session.heldLatencyMs;
      session.heldLatencyMs = null;
    }
    this.applyDelays();
    this.emit();
  }

  fail(id, session, wait = RETRY_MS) {
    if (session.state === 'unreachable' || this.sessions.get(id) !== session) return;
    clearTimeout(session.connectTimer);
    session.state = 'unreachable';
    session.resyncing = false;
    for (const entry of session.encoders.values()) entry.encoder?.close();
    session.encoders.clear();
    void this.bridge.request('stream.close', { id, generation: session.generation }).catch(() => {});
    if (!session.note) {
      session.retryTimer = setTimeout(() => {
        if (this.sessions.get(id) !== session) return;
        this.sessions.delete(id);
        this.reconcile(id, session.failures);
      }, wait);
    }
    if (![...this.sessions.values()].some(other => other.resyncing)) this.finishResync();
    this.applyDelays();
    this.emit();
  }

  reconcile(retryId, failures = 0) {
    if (this.closed) return;
    const format = networkFormat(this.configuration, this.contextRate);
    if (format.sampleRate !== this.format.sampleRate || format.bitDepth !== this.format.bitDepth) {
      this.format = format;
      for (const id of this.sessions.keys()) this.stop(id);
      this.sendFormat();
    }
    const devices = this.devices();
    const wanted = new Map();
    if (this.active && this.configuration.enabled) for (const target of this.configuration.targets) {
      const device = target.type === 'cast' ? this.castDevices.get(target.id) : devices.get(target.id);
      if (target.enabled && device && (target.type === 'cast' || device.available && service(device, 'AVTransport'))) wanted.set(target.id, { target, device });
    }
    for (const [id, session] of this.sessions) {
      const next = wanted.get(id);
      if (!next || next.device.address !== session.address) this.stop(id);
      else session.trimMs = next.target.trimMs;
    }
    for (const [id, { target, device }] of wanted) {
      if (this.sessions.has(id)) continue;
      if (this.sessions.size >= 16) break;
      const output = target.type === 'cast' ? dlnaFormat({}) : format;
      const session = { generation: crypto.randomUUID(), address: device.address, type: target.type, trimMs: target.trimMs,
        delay: new DelayLine(framesForMs(target.trimMs, output.sampleRate), output.sampleRate, output.bitDepth), state: 'connecting', encoders: new Map(), history: [],
        failures: id === retryId ? failures : 0, latencySamples: [], latencyMs: null };
      this.sessions.set(id, session);
      const current = () => this.sessions.get(id) === session && session.state !== 'unreachable';
      void (async () => {
        try {
          let mime = 'audio/wav';
          if (target.type !== 'cast') {
            const manager = service(device, 'ConnectionManager');
            const info = manager ? await this.direct.invoke(manager, 'GetProtocolInfo', {}, current).catch(() => null) : null;
            if (!current()) return;
            const types = ['audio/flac', 'audio/x-flac'];
            if (format.sampleRate === 44100 && format.bitDepth === 16) types.push('audio/wav');
            mime = types.find(type => !info?.Sink || supportsProtocol(info.Sink, 'http-get:*:' + type + ':*'));
            if (!mime) { session.note = 'format'; throw new Error('No compatible lossless sink'); }
          }
          const uri = await this.bridge.request('stream.open', { id, generation: session.generation, peer: device.address, mime, ...output });
          if (!current()) return;
          if (target.type !== 'cast') {
            const endpoint = service(device, 'AVTransport');
            const metadata = didl([didlItem({ id: 'live', title: 'EffeTune', uri, ...output, streamKind: 'live-pcm-v1', protocolInfo: 'http-get:*:' + mime + ':DLNA.ORG_OP=00;DLNA.ORG_FLAGS=01700000000000000000000000000000' })]);
            await this.direct.invoke(endpoint, 'SetAVTransportURI', { InstanceID: 0, CurrentURI: uri, CurrentURIMetaData: metadata }, current);
            if (!current()) return;
            await this.direct.invoke(endpoint, 'Play', { InstanceID: 0, Speed: 1 }, current);
          }
          if (current() && session.state === 'connecting') {
            session.connectTimer = setTimeout(() => this.fail(id, session), FIRST_GET_TIMEOUT_MS);
          }
        } catch (error) {
          if (current()) this.fail(id, session);
          console.debug('iOS network stream could not start', error);
        }
      })();
    }
    this.applyDelays();
  }

  stop(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    clearTimeout(session.connectTimer);
    clearTimeout(session.retryTimer);
    for (const entry of session.encoders.values()) entry.encoder?.close();
    this.sessions.delete(id);
    if (![...this.sessions.values()].some(other => other.resyncing)) this.finishResync();
    void this.bridge.request('stream.close', { id, generation: session.generation }).catch(error => console.debug('iOS stream cleanup failed', error));
  }

  async changeEncoder({ id, generation, connection, open }) {
    const session = this.sessions.get(id);
    if (!session || session.generation !== generation) return;
    const encoders = session.encoders;
    encoders.get(connection)?.encoder?.close();
    encoders.delete(connection);
    if (!open) return;
    const entry = { pendingBytes: 0 };
    encoders.set(connection, entry);
    const current = () => this.sessions.get(id) === session && encoders.get(connection) === entry;
    const fail = error => {
      if (!current()) return;
      encoders.delete(connection);
      entry.encoder?.close();
      console.debug('iOS live FLAC encoding failed', error);
      void this.bridge.request('stream.flac', { id, generation, connection }).catch(() => {});
    };
    try {
      const encoder = await createLiveFlacEncoder({ ...this.format, load: () => import('../vendor/offline-audio-encoders.mjs'), onError: fail,
        onData: bytes => {
          if (!current()) return;
          if (entry.pendingBytes + bytes.length > 512 * 1024) { fail(new Error('Live FLAC transport is full')); return; }
          entry.pendingBytes += bytes.length;
          void this.bridge.request('stream.flac', { id, generation, connection, data: bytesToBase64(bytes) })
            .catch(fail).finally(() => { entry.pendingBytes -= bytes.length; });
        } });
      if (current()) entry.encoder = encoder;
      else encoder.close();
      entry.fail = fail;
    } catch (error) { fail(error); }
  }

  async sendPacket(data) {
    const samples = this.format.bitDepth === 24 ? new Int32Array(data.data) : new Int16Array(data.data);
    const now = performance.now();
    const timing = packetSourceTiming(data, this.route, now);
    const packets = [];
    let settled = false;
    for (const [id, session] of this.sessions) {
      if (session.state !== 'playing') continue;
      const moving = session.delay.remaining > 0;
      if (session.type === 'cast') session.converter ??= new CastPcmConverter(this.format.sampleRate, this.format.bitDepth);
      const pcm = session.delay.process(session.converter ? session.converter.process(samples) : samples);
      if (!pcm.length) continue;
      settled ||= moving && !session.delay.remaining;
      for (const entry of session.encoders.values()) {
        if (entry.encoder && !entry.encoder.write(pcm)) entry.fail(new Error('Live FLAC encoder is full'));
      }
      if (session.wantsPcm) packets.push({ id, generation: session.generation,
        pcm: bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)) });
    }
    if (settled) this.applyDelays();
    if (packets.length) await this.bridge.request('stream.packet', { packets, revision: timing?.revision ?? -1,
      ageMs: timing ? now - timing.firstFrameTimeMs : 0 });
  }

  sendFormat() {
    this.port?.postMessage({ type: 'setNetworkOutputPort', attached: true, ...this.format });
  }

  async rendererReady() {
    if (this.configuration.enabled && !this.castTimer) void this.refreshCast().catch(error => console.debug('Cast discovery failed', error));
    this.port?.close();
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    port1.onmessage = async ({ data }) => {
      if (data?.type !== 'pcm') return;
      try {
        if (this.configuration.sampleRate === 0 && this.contextRate !== processingRate(data.contextSampleRate)) {
          this.contextRate = processingRate(data.contextSampleRate);
          this.reconcile();
        }
        if ((data.sampleRate ?? 44100) !== this.format.sampleRate || (data.bitDepth ?? 16) !== this.format.bitDepth ||
            data.data?.byteLength !== (this.format.bitDepth === 24 ? 16384 : 8192)) return;
        await this.sendPacket(data);
      } catch (error) { console.debug('iOS network PCM delivery failed', error); }
      finally { port1.postMessage({ type: 'pcm-ack', sourceEpoch: data.sourceEpoch, sourceFrame: data.sourceFrame }); }
    };
    if (this.format.sampleRate !== 44100 || this.format.bitDepth !== 16) this.sendFormat();
    this.win.postMessage({ type: 'effetune-network-output-v1-port' }, this.win.location.origin, [port2]);
    return this.status();
  }

  dispose() {
    this.closed = true;
    clearTimeout(this.castTimer);
    clearTimeout(this.resyncTimer);
    this.resyncTimer = null;
    this.port?.close();
    for (const id of this.sessions.keys()) this.stop(id);
    this.detachState();
    this.detachLatency();
    this.detachCodec();
    this.detachDevices?.();
    this.listeners.clear();
  }
}
