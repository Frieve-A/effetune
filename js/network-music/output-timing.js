import { FEEDBACK_FRESHNESS_MS } from './live-protocol.js';

const SAMPLE_RATE = 44100;
const CHANNELS = 2;
export const L0_MS = 2000;
export const L0_MAX_MS = 6000;
export const MAX_TRIM_MS = 2000;
const MAX_SYNC_DELAY_MS = L0_MAX_MS + MAX_TRIM_MS;
const DELAY_TRANSITION_FRAMES = 256;
export const framesForMs = (ms, rate = SAMPLE_RATE) => Math.round(ms * rate / 1000);
const msForFrames = (frames, rate = SAMPLE_RATE) => frames * 1000 / rate;
export const cappedDelay = ms => Math.max(0, Math.min(MAX_SYNC_DELAY_MS, ms));

// Fixed-length interleaved delay line. The first `frames` frames of output are
// silence, so trimmed audio is never sent ahead of real time.
export class DelayLine {
  constructor(frames, sampleRate = SAMPLE_RATE, bitDepth = 16) {
    this.sampleRate = sampleRate;
    this.Samples = bitDepth === 24 ? Int32Array : Int16Array;
    this.buffer = null;
    this.frames = 0;
    this.appliedFrames = 0;
    this.position = 0;
    this.remaining = 0;
    this.nextFrames = null;
    this.capacity = 0;
    this.setDelay(frames);
  }
  setDelay(frames, smooth = false) {
    const capacity = smooth ? framesForMs(MAX_SYNC_DELAY_MS, this.sampleRate) : frames;
    if (capacity !== this.capacity) {
      const next = capacity ? new this.Samples((capacity + 1) * CHANNELS) : null;
      if (this.buffer && next) {
        const count = Math.min(capacity, this.capacity) * CHANNELS;
        const end = this.position;
        const start = (end - count + this.buffer.length) % this.buffer.length;
        const firstCount = Math.min(count, this.buffer.length - start);
        next.set(this.buffer.subarray(start, start + firstCount), next.length - count);
        next.set(this.buffer.subarray(0, count - firstCount), next.length - count + firstCount);
      }
      this.buffer = next;
      this.capacity = capacity;
      this.position = 0;
    }
    if (smooth && this.remaining) {
      this.nextFrames = frames === this.frames ? null : frames;
      return;
    }
    this.nextFrames = null;
    if (smooth && this.frames !== frames) {
      this.remaining = frames === this.appliedFrames ? 0 : DELAY_TRANSITION_FRAMES;
    } else if (!smooth) {
      this.remaining = 0;
      this.appliedFrames = frames;
    }
    this.frames = frames;
  }
  process(input) {
    if (!this.remaining && this.nextFrames !== null) {
      this.frames = this.nextFrames;
      this.nextFrames = null;
      if (this.frames !== this.appliedFrames) this.remaining = DELAY_TRANSITION_FRAMES;
    }
    const buffer = this.buffer;
    if (!buffer) return input;
    const output = this.frames || this.remaining ? new this.Samples(input.length) : input;
    const length = buffer.length;
    const delay = this.frames * CHANNELS;
    const previousDelay = this.appliedFrames * CHANNELS;
    let position = this.position;
    for (let index = 0; index < input.length; index += CHANNELS) {
      buffer[position] = input[index]; buffer[position + 1] = input[index + 1];
      if (output !== input) {
        let read = position - delay;
        if (read < 0) read += length;
        if (this.remaining) {
          let previous = position - previousDelay;
          if (previous < 0) previous += length;
          const fade = --this.remaining / DELAY_TRANSITION_FRAMES;
          output[index] = Math.round(buffer[read] * (1 - fade) + buffer[previous] * fade);
          output[index + 1] = Math.round(buffer[read + 1] * (1 - fade) + buffer[previous + 1] * fade);
          if (!this.remaining) this.appliedFrames = this.frames;
        } else {
          output[index] = buffer[read]; output[index + 1] = buffer[read + 1];
        }
      }
      position += CHANNELS; if (position === length) position = 0;
    }
    this.position = position;
    return output;
  }
}

export function planOutputDelays({ includesLocal, localMs, localTrimMs, targets }) {
  let goal = includesLocal ? Math.max(0, (localMs ?? 0) - localTrimMs) : 0;
  for (const target of targets.values()) goal = Math.max(goal, target.fallbackMs);
  const requestedLocalMs = includesLocal ? goal - (localMs ?? 0) + localTrimMs : 0;
  const localLimited = requestedLocalMs > MAX_SYNC_DELAY_MS;
  let measured = true;
  let arrivalMs = 0;
  for (const target of targets.values()) {
    const requested = goal - target.fallbackMs + target.trimMs;
    target.frames = framesForMs(cappedDelay(requested), target.delay?.sampleRate);
    const applied = target.delay?.appliedFrames;
    target.state = requested > MAX_SYNC_DELAY_MS || localLimited ? 'limited' : target.known &&
      applied === target.frames && !target.delay.remaining && target.delay.nextFrames === null && (!includesLocal || localMs !== null) ? 'synced' : 'unmeasured';
    measured &&= target.state === 'synced';
    if (target.known && Number.isFinite(applied)) arrivalMs = Math.max(arrivalMs, target.fallbackMs + msForFrames(applied, target.delay.sampleRate));
  }
  return { goal, localDelayMs: cappedDelay(requestedLocalMs), targets, measured, arrivalMs: measured ? arrivalMs : null };
}

export function packetSourceTiming(message, route, now) {
  const { contextFrame, contextFrameStep, contextSampleRate, routeRevision, routeRevisionEnd } = message;
  if (!route || route.revision !== routeRevision || (routeRevisionEnd !== undefined && routeRevisionEnd !== routeRevision) ||
      !Number.isFinite(contextFrame) || contextFrame < 0 || !Number.isFinite(contextSampleRate) ||
      contextSampleRate < 8000 || contextSampleRate > 384000 ||
      !Number.isFinite(contextFrameStep) || Math.abs(contextFrameStep - contextSampleRate / (message.sampleRate ?? SAMPLE_RATE)) > 0.01) return null;
  const firstFrameTimeMs = route.frameTimeMs + (contextFrame - route.contextFrame) * 1000 / contextSampleRate;
  if (Math.abs(now - route.frameTimeMs) > FEEDBACK_FRESHNESS_MS || firstFrameTimeMs > now + route.clockUncertaintyMs ||
      now - firstFrameTimeMs > FEEDBACK_FRESHNESS_MS) return null;
  return { firstFrameTimeMs, frameDurationMs: contextFrameStep * 1000 / contextSampleRate,
    revision: routeRevision, uncertaintyMs: route.clockUncertaintyMs };
}

export const LATENCY_TOLERANCE_MS = 20;
export const LATENCY_SAMPLES = 21;

// Cast reports can arrive late. Use the floor of stable, advancing positions,
// then confirm a changed floor for a second window before moving other outputs.
export function observeCastLatency(session, latencyMs) {
  if (!Number.isFinite(latencyMs) || latencyMs < 0) return null;
  if (latencyMs > L0_MAX_MS) {
    session.castOverLimit = (session.castOverLimit || 0) + 1;
    return session.castOverLimit >= 8 ? 'restart' : null;
  }
  session.castOverLimit = 0;
  const samples = session.latencySamples;
  samples.push(latencyMs);
  if (samples.length > LATENCY_SAMPLES) samples.shift();
  if (samples.length < LATENCY_SAMPLES) return null;
  const floorMs = Math.min(...samples);
  if (Math.max(...samples) - floorMs > 1000) {
    session.latencyCandidate = null;
    return null;
  }
  session.failures = 0;
  const currentMs = session.heldLatencyMs ?? session.latencyMs;
  if (currentMs != null && Math.abs(floorMs - currentMs) < LATENCY_TOLERANCE_MS) {
    session.latencyCandidate = null;
    return 'unchanged';
  }
  const candidate = session.latencyCandidate;
  if (!candidate || Math.abs(floorMs - candidate.ms) >= LATENCY_TOLERANCE_MS) {
    session.latencyCandidate = { ms: floorMs, count: 1 };
    return null;
  }
  if (++candidate.count < LATENCY_SAMPLES) return null;
  session.latencyCandidate = null;
  return floorMs;
}
