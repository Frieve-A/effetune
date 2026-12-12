const STEREO_FIELD_TAP_FRAME = 6;
const STEREO_FIELD_TELEMETRY_VERSION = 2;
const STEREO_FIELD_PAYLOAD_HEADER_BYTES = 8;
const STEREO_FIELD_MAX_DELTA_SAMPLES = 8000;
const STEREO_FIELD_SAMPLE_BYTES = 8;
const STEREO_FIELD_ENVELOPE_BINS = 360;
const STEREO_FIELD_PAYLOAD_TAIL_BYTES = STEREO_FIELD_ENVELOPE_BINS * 4 + 16;
const STEREO_FIELD_SAMPLE_FLAG_DISCONTINUITY = 1;
const STEREO_FIELD_MAX_SAMPLE_RATE = 768000;
// Gaussian (sigma = 5 degrees) weights for smoothing the 360-degree peak envelope.
const STEREO_METER_PEAK_SIGMA = 5;
const STEREO_METER_PEAK_RANGE = Math.ceil(STEREO_METER_PEAK_SIGMA * 3);
const STEREO_METER_PEAK_WEIGHTS = Float64Array.from({ length: 2 * STEREO_METER_PEAK_RANGE + 1 }, (_, index) => {
  const offset = index - STEREO_METER_PEAK_RANGE;
  return Math.exp(-(offset * offset) / (2 * STEREO_METER_PEAK_SIGMA * STEREO_METER_PEAK_SIGMA));
});
const STEREO_METER_PEAK_WEIGHT_SUM = STEREO_METER_PEAK_WEIGHTS.reduce((sum, weight) => sum + weight, 0);

const STEREO_METER_ALPHA = Uint8ClampedArray.from({ length: 4097 }, (_, i) => {
  const light = i / 4096;
  return 255 * (light <= 0.0031308 ? 12.92 * light : 1.055 * light ** (1 / 2.4) - 0.055);
});

class StereoMeterPlugin extends PluginBase {
  constructor() {
    super('Stereo Meter', 'Stereo balance and phase visualization');

    this.initializeDisplayState();

    // Register the Audio Worklet Processor
    this.registerProcessor(`
    // --- Optimization: Pre-calculate constant ---
    const RADIANS_TO_DEGREES = 180 / Math.PI;
    // --- Optimization: Pre-calculate constant for decay ---
    // -20 dB/s decay corresponds to amplitude multiplication by 10^(-t)
    // Math.pow(10, -t) = Math.exp(-t * Math.LN10)
    const LOG10 = Math.LN10; // Cache Math.LN10
    // Exclude the pipeline's denormal-protection noise from measurements only.
    const DENORMAL_NOISE_OUTPUT_LIMIT = Math.fround(10 ** (-288 / 20));

    // Compute a dynamic buffer size based on the sample rate.
    const maxWindowSec = 1.0; // Maximum window time (1 second)
    // --- Optimization: Use const for parameters that don't change locally ---
    const sampleRate = parameters.sampleRate;
    const requiredSamples = Math.ceil(sampleRate * maxWindowSec);
    let computedBufferSize = 1;
    // Use Math.pow and Math.ceil for potentially clearer intent and potential micro-optimization
    // Although the original while loop is likely very fast anyway as requiredSamples is not excessively large.
    // Let's stick to the original loop for exact behavior matching, as performance gain is negligible here.
    while (computedBufferSize < requiredSamples) {
      computedBufferSize *= 2;
    }

    // Initialize or update state if the buffer size has changed.
    if (!context.initialized || context.bufferSize !== computedBufferSize) {
      context.bufferSize = computedBufferSize;
      // --- Optimization: Removed unused context.buffer allocation ---
      // const { channelCount } = parameters; // channelCount only used for removed buffer
      // context.buffer = new Array(channelCount);
      // for (let i = 0; i < channelCount; i++) {
      //   context.buffer[i] = new Float32Array(context.bufferSize);
      // }
      context.bufferPosition = 0;
      context.initialized = true;
      context.lastPeakUpdateTime = time; // Initialize peak update time
      // Allocate necessary buffers
      context.xBuffer = new Float32Array(context.bufferSize);
      context.yBuffer = new Float32Array(context.bufferSize);
      context.peakBuffer = new Float32Array(360); // Remains 360 regardless of bufferSize
      // --- Optimization: Initialize peakBuffer to 0 explicitly if needed ---
      // Although Float32Array is zero-initialized by default, being explicit can sometimes clarify.
      // context.peakBuffer.fill(0); // Keep implicit zero-init for brevity matching original
    }

    const result = data; // Direct reference instead of copy

    // --- Optimization: Destructure parameters once ---
    // Note: sampleRate already destructured above. channelCount is no longer needed here.
    const { blockSize } = parameters; // Assuming data contains interleaved stereo channels

    // --- Optimization: Alias context properties frequently accessed in the loop ---
    // This reduces property lookups inside the hot loop.
    const xBuffer = context.xBuffer;
    const yBuffer = context.yBuffer;
    const peakBuffer = context.peakBuffer;
    const bufferSize = context.bufferSize;
    // Use a local variable for bufferPosition within the loop
    let currentPosition = context.bufferPosition;
    // --- Optimization: Pre-calculate bufferSize - 1 for bitwise AND ---
    const bufferMask = bufferSize - 1; // Valid because bufferSize is power of 2

    // Process each sample in the current block.
    for (let i = 0; i < blockSize; i++) {
      // --- Optimization: Direct indexing assuming interleaved stereo ---
      // data layout: [L0, R0, L1, R1, ...] -> This is NOT what the original code does.
      // Original code accesses: left = data[i], right = data[i + blockSize]
      // This assumes data layout: [L0, L1, ..., L(blockSize-1), R0, R1, ..., R(blockSize-1)]
      // Assuming channelCount is 2 and data is planar (separate blocks per channel).
      // Let's stick PRECISELY to the original access pattern.
      const inputLeft = data[i];
      const inputRight = data[i + blockSize]; // Assumes planar layout [LLL...RRR...]
      const left = inputLeft >= -DENORMAL_NOISE_OUTPUT_LIMIT &&
        inputLeft <= DENORMAL_NOISE_OUTPUT_LIMIT ? 0 : inputLeft;
      const right = inputRight >= -DENORMAL_NOISE_OUTPUT_LIMIT &&
        inputRight <= DENORMAL_NOISE_OUTPUT_LIMIT ? 0 : inputRight;

      // Calculate x and y values.
      const x = right - left; // x = R - L
      const y = left + right; // y = L + R

      // Store x and y in circular buffers using local alias.
      xBuffer[currentPosition] = x;
      yBuffer[currentPosition] = y;

      // Compute angle (in degrees) and magnitude.
      // --- Optimization: Use pre-calculated constant ---
      const angle = -Math.atan2(y, x) * RADIANS_TO_DEGREES;
      // --- Optimization: Calculation is necessary, sqrt/atan2 are inherent costs ---
      const magnitude = Math.sqrt(x * x + y * y); // Can't avoid sqrt if true magnitude needed

      // Update the peak value for the corresponding angle.
      const angleIndex = ((Math.round(angle) % 360) + 360) % 360;

      // Use local alias for peakBuffer access
      if (magnitude > peakBuffer[angleIndex]) {
        peakBuffer[angleIndex] = magnitude;
      }

      // Advance the circular buffer position using bitwise AND and local variable.
      currentPosition = (currentPosition + 1) & bufferMask;
    }
    // --- Optimization: Update context state variable after the loop ---
    context.bufferPosition = currentPosition;

    // Apply a peak decay of -20 dB/s.
    const lastPeakUpdateTime = context.lastPeakUpdateTime; // Use local var
    const timeDelta = time - lastPeakUpdateTime;

    if (timeDelta > 0) {
      // --- Optimization: Use Math.exp and cached Math.LN10 ---
      // Potentially faster than Math.pow(10, x) on some engines. Behavior is identical.
      const decayFactor = Math.exp(-timeDelta * LOG10);
      // Use local alias for peakBuffer access
      // --- Optimization: Loop unrolling unlikely to help much for 360 iterations ---
      for (let i = 0; i < 360; i++) {
        peakBuffer[i] *= decayFactor;
      }
      context.lastPeakUpdateTime = time; // Update time after applying decay
    }

    // Throttle measurements to 60 FPS (1/60 second intervals)
    const measurementInterval = 1 / 60; // 16.67ms
    if (!context.lastMeasurementTime) {
      context.lastMeasurementTime = 0;
    }
    
    if (time - context.lastMeasurementTime >= measurementInterval) {
      // Attach measurements to the result array.
      // Functionality requires attaching these exact properties.
      result.measurements = {
        xBuffer: context.xBuffer, // Return the buffer from context
        yBuffer: context.yBuffer, // Return the buffer from context
        peakBuffer: context.peakBuffer, // Return the buffer from context
        currentPosition: context.bufferPosition, // Return the final position
        time: time,
        sampleRate: sampleRate // Use the value derived earlier
      };
      context.lastMeasurementTime = time;
    }

    // Return the copied input data with attached measurements.
    return result;
    `);
  }

  initializeDisplayState() {
    // Display parameters
    this.windowTime = 0.1; // 0.1 sec = 100 ms
    this.gainDb = 0;
    this.decayMs = 20;
    this.dm = 'dots';
    this.pk = true;

    // Canvas and drawing setup
    this.canvas = null;
    this.ctx = null;
    this.animationId = null;
    this.animationFrameId = null;
    this.lastDrawTime = 0;
    this.resizeGraphDisposer = null;
    this.graphDpr = 1;
    this.graphCssWidth = 480;

    // Sample rate (will be updated from processor parameters)
    this.sampleRate = 44100;

    // Internal event listener bookkeeping
    this.boundEventListeners = new Map();

    this.traceLayer = null;
    this.observer = null;

    // Persistent buffers for drawing
    this.smoothedPeaks = new Float32Array(360);
    this._drawnState = null;
    this.dspStereoFieldSnapshot = null;
    this.dspXBuffer = null;
    this.dspYBuffer = null;
    this.dspBufferPosition = 0;
    this.dspLastTelemetrySequence = null;
    this._dspTelemetryHub = null;
    this._dspTelemetryTapId = null;
    this._dspTelemetryUnsubscribe = null;
    this._boundDspStereoFieldTelemetry = frame => this.handleDspStereoFieldTelemetry(frame);

  }

  createUI() {
    if (this.observer) {
      this.observer.disconnect();
    }
    if (this.resizeGraphDisposer) {
      this.resizeGraphDisposer();
      this.resizeGraphDisposer = null;
    }
    const container = document.createElement('div');
    container.className = 'plugin-parameter-ui stereo-meter';

    // Two columns on desktop, one on mobile (css/effetune.css and css/effetune-mobile.css).
    const parameters = document.createElement('div');
    parameters.className = 'analyzer-parameters';
    // Use createParameterControl for Window time
    parameters.appendChild(this.createParameterControl(
      'Window', 10, 1000, 1,
      (this.windowTime * 1000).toFixed(0),
      (value) => this.setWindowTime(value / 1000),
      'ms',
      'windowTime', (value) => value * 1000, true // Widget is shown in ms, the model stores seconds
    ));
    parameters.appendChild(this.createParameterControl(
      'Decay', 1, 1000, 1, this.decayMs,
      value => this.setParameters({ dc: Number(value) }),
      'ms', 'decayMs', null, true
    ));
    parameters.appendChild(this.createParameterControl(
      'Gain', 0, 24, 1,
      this.gainDb,
      (value) => this.setGain(value),
      'dB', 'gainDb'
    ));
    parameters.appendChild(this.createRadioGroup('Display', [
      { value: 'dots', label: 'Dots' },
      { value: 'lissajous', label: 'Lissajous' }
    ], this.dm, dm => this.setParameters({ dm }), 'dm'));
    parameters.appendChild(this.createCheckboxControl(
      'Peak', this.pk, pk => this.setParameters({ pk }), 'pk'
    ));
    container.appendChild(parameters);

    // Create the graph container and canvas.
    const graph = this.createResponsiveGraph({
      className: 'local-audio-only',
      maxWidth: 480,
      aspectRatio: '1 / 1',
      onResize: ({ canvas, cssWidth, dpr }) => {
        this.canvas = canvas;
        this.graphCssWidth = cssWidth;
        this.graphDpr = dpr;
        this.ctx = canvas.getContext('2d', { alpha: false });
        this._drawnState = null;
        this.drawMeter();
      }
    });
    const graphContainer = graph.container;
    this.canvas = graph.canvas;
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this.resizeGraphDisposer = graph.dispose;

    container.appendChild(graphContainer);

    if (this.observer == null) {
      this.observer = new IntersectionObserver(this.handleIntersect.bind(this));
    }
    this.observer.observe(this.canvas);

    return container;
  }

  setWindowTime(value) {
    const newValue = typeof value === 'number' ? value : parseFloat(value);
    if (!isNaN(newValue)) {
      // Clamp the value between 10 ms (0.01 sec) and 1000 ms (1 sec).
      this.windowTime = newValue < 0.01 ? 0.01 : (newValue > 1.0 ? 1.0 : newValue);
    }
    this.updateParameters();
  }

  setGain(value) {
    const newValue = typeof value === 'number' ? value : parseFloat(value);
    if (!Number.isFinite(newValue)) return;
    this.gainDb = newValue < 0 ? 0 : (newValue > 24 ? 24 : newValue);
    this.updateParameters();
  }

  getParameters() {
    this.ensureDspTelemetrySubscription();
    return {
      type: this.constructor.name,
      enabled: this.enabled,
      wt: this.windowTime,
      dc: this.decayMs,
      gn: this.gainDb,
      dm: this.dm,
      pk: this.pk
    };
  }

  setParameters(params) {
    if (params.wt !== undefined) this.setWindowTime(params.wt);
    if (Number.isFinite(params.dc)) {
      this.decayMs = params.dc < 1 ? 1 : (params.dc > 1000 ? 1000 : params.dc);
    }
    if (params.gn !== undefined) this.setGain(params.gn);
    if (params.dm === 'dots' || params.dm === 'lissajous' ||
        (params.dm === 'classic' && this.displayOptions)) this.dm = params.dm;
    if (typeof params.pk === 'boolean') this.pk = params.pk;
    this.updateParameters();
  }

  _setupMessageHandler() {
    super._setupMessageHandler();
    this.ensureDspTelemetrySubscription?.();
  }

  ensureDspTelemetrySubscription() {
    const hub = window.dspTelemetryHub;
    const tapId = this.id;
    const validTapId = Number.isInteger(tapId) && tapId >= 0 && tapId <= 0xffffffff;
    const validHub = hub && typeof hub.subscribe === 'function';

    if (!validTapId || !validHub) {
      if (this._dspTelemetryUnsubscribe &&
          (hub !== this._dspTelemetryHub || tapId !== this._dspTelemetryTapId)) {
        this.disposeDspTelemetrySubscription();
      }
      return false;
    }
    if (this._dspTelemetryUnsubscribe &&
        hub === this._dspTelemetryHub && tapId === this._dspTelemetryTapId) {
      return true;
    }

    this.disposeDspTelemetrySubscription();
    try {
      const unsubscribe = hub.subscribe(
        tapId,
        STEREO_FIELD_TAP_FRAME,
        this._boundDspStereoFieldTelemetry
      );
      if (typeof unsubscribe !== 'function') {
        hub.unsubscribe?.(
          tapId,
          STEREO_FIELD_TAP_FRAME,
          this._boundDspStereoFieldTelemetry
        );
        return false;
      }
      this._dspTelemetryHub = hub;
      this._dspTelemetryTapId = tapId;
      this._dspTelemetryUnsubscribe = unsubscribe;
      return true;
    } catch (error) {
      return false;
    }
  }

  disposeDspTelemetrySubscription() {
    const unsubscribe = this._dspTelemetryUnsubscribe;
    this._dspTelemetryHub = null;
    this._dspTelemetryTapId = null;
    this._dspTelemetryUnsubscribe = null;
    if (!unsubscribe) return;
    try {
      unsubscribe();
    } catch (error) {
      // Ignore stale telemetry subscription cleanup failures.
    }
  }

  parseDspStereoFieldTelemetryFrame(frame) {
    if (frame?.frameType !== STEREO_FIELD_TAP_FRAME ||
        frame.formatVersion !== STEREO_FIELD_TELEMETRY_VERSION) {
      return null;
    }
    const payload = frame.payload;
    if (!payload || typeof payload.getUint8 !== 'function' ||
        typeof payload.getUint16 !== 'function' ||
        typeof payload.getFloat32 !== 'function' ||
        !Number.isInteger(payload.byteLength) ||
        payload.byteLength < STEREO_FIELD_PAYLOAD_HEADER_BYTES +
          STEREO_FIELD_PAYLOAD_TAIL_BYTES) {
      return null;
    }

    const sampleRate = payload.getFloat32(0, true);
    const sampleCount = payload.getUint16(4, true);
    const sampleFlags = payload.getUint16(6, true);
    const expectedBytes = STEREO_FIELD_PAYLOAD_HEADER_BYTES +
      sampleCount * STEREO_FIELD_SAMPLE_BYTES + STEREO_FIELD_PAYLOAD_TAIL_BYTES;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0 ||
        sampleRate > STEREO_FIELD_MAX_SAMPLE_RATE ||
        sampleCount > STEREO_FIELD_MAX_DELTA_SAMPLES ||
        (sampleFlags & ~STEREO_FIELD_SAMPLE_FLAG_DISCONTINUITY) !== 0 ||
        payload.byteLength !== expectedBytes) {
      return null;
    }

    const samples = new Float32Array(sampleCount * 2);
    for (let sample = 0; sample < sampleCount; sample++) {
      const offset = STEREO_FIELD_PAYLOAD_HEADER_BYTES +
        sample * STEREO_FIELD_SAMPLE_BYTES;
      const x = payload.getFloat32(offset, true);
      const y = payload.getFloat32(offset + 4, true);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      samples[sample * 2] = x;
      samples[sample * 2 + 1] = y;
    }

    const envelopeOffset = STEREO_FIELD_PAYLOAD_HEADER_BYTES +
      sampleCount * STEREO_FIELD_SAMPLE_BYTES;
    const peakBuffer = new Float32Array(STEREO_FIELD_ENVELOPE_BINS);
    for (let bin = 0; bin < STEREO_FIELD_ENVELOPE_BINS; bin++) {
      const peak = payload.getFloat32(envelopeOffset + bin * 4, true);
      if (!Number.isFinite(peak) || peak < 0) return null;
      peakBuffer[bin] = peak;
    }

    const statisticsOffset = envelopeOffset + STEREO_FIELD_ENVELOPE_BINS * 4;
    const correlation = payload.getFloat32(statisticsOffset, true);
    const balance = payload.getFloat32(statisticsOffset + 4, true);
    const peakL = payload.getFloat32(statisticsOffset + 8, true);
    const peakR = payload.getFloat32(statisticsOffset + 12, true);
    if (!Number.isFinite(correlation) || correlation < -1 || correlation > 1 ||
        !Number.isFinite(balance) ||
        !Number.isFinite(peakL) || peakL < 0 ||
        !Number.isFinite(peakR) || peakR < 0) {
      return null;
    }
    return {
      sampleRate,
      sampleCount,
      sampleFlags,
      samples,
      peakBuffer,
      correlation,
      balance,
      peakL,
      peakR
    };
  }

  ensureDspSampleBuffers(sampleRate) {
    const bufferSize = Math.max(1, Math.ceil(sampleRate));
    if (this.dspXBuffer?.length === bufferSize && this.dspYBuffer?.length === bufferSize) {
      this.sampleRate = sampleRate;
      return false;
    }
    this.dspXBuffer = new Float32Array(bufferSize);
    this.dspYBuffer = new Float32Array(bufferSize);
    this.dspBufferPosition = 0;
    this.sampleRate = sampleRate;
    return true;
  }

  resetDspSampleBuffers() {
    this.dspXBuffer?.fill(0);
    this.dspYBuffer?.fill(0);
    this.dspBufferPosition = 0;
  }

  appendDspSamples(samples) {
    const xBuffer = this.dspXBuffer;
    const yBuffer = this.dspYBuffer;
    if (!xBuffer || !yBuffer) return;
    let position = this.dspBufferPosition;
    for (let source = 0; source < samples.length; source += 2) {
      xBuffer[position] = samples[source];
      yBuffer[position] = samples[source + 1];
      position++;
      if (position === xBuffer.length) position = 0;
    }
    this.dspBufferPosition = position;
  }

  handleDspStereoFieldTelemetry(frame) {
    const snapshot = this.parseDspStereoFieldTelemetryFrame(frame);
    if (!snapshot || !this.enabled || !this._sectionEnabled) return;
    const resized = this.ensureDspSampleBuffers(snapshot.sampleRate);
    const sequence = frame.sequence >>> 0;
    const expectedSequence = this.dspLastTelemetrySequence === null
      ? null
      : (this.dspLastTelemetrySequence + 1) >>> 0;
    const discontinuity = resized || expectedSequence === null ||
      sequence !== expectedSequence || (frame.flags & 1) !== 0 ||
      (snapshot.sampleFlags & STEREO_FIELD_SAMPLE_FLAG_DISCONTINUITY) !== 0;
    if (discontinuity) {
      this.resetDspSampleBuffers();
    }
    this.appendDspSamples(snapshot.samples);
    this.dspLastTelemetrySequence = sequence;
    const measurements = {
      ...snapshot,
      xBuffer: this.dspXBuffer,
      yBuffer: this.dspYBuffer,
      currentPosition: this.dspBufferPosition
    };
    this.dspStereoFieldSnapshot = measurements;
    this.currentMeasurements = measurements;
  }

  onMessage(message) {
    this.ensureDspTelemetrySubscription();
    if (message.type === 'processBuffer' && message.measurements) {
      this.process(message.measurements);
    }
  }

  process(measurements) {
    if (!measurements || !this.enabled) {
      return;
    }
    if (measurements.sampleRate) {
      this.sampleRate = measurements.sampleRate;
    }
    this.dspStereoFieldSnapshot = null;
    this.dspLastTelemetrySequence = null;
    this.currentMeasurements = measurements;
  }

  handleIntersect(entries) {
    entries.forEach(entry => {
      this.isVisible = entry.isIntersecting;
      if (this.isVisible) {
        if (this.canRunAnimation()) this.startAnimation();
        else this.renderPowerUiOnce(() => this.drawMeter());
      } else {
            this.stopAnimation();
        }
    });
  }

  startAnimation() {
      if (!this.enabled || !this._sectionEnabled) return;
    if (this.animationFrameId) return;

    const animate = () => {
        if (!this.isVisible) {
            this.stopAnimation();
            return;
        }
        this.drawMeter();
        this.animationFrameId = this.requestPowerAnimationFrame(animate, 'analyzer');
    };
    animate();
  }

  stopAnimation() {
    if (this.animationFrameId) {
        cancelAnimationFrame(this.animationFrameId);
        this.animationFrameId = null;
    }
  }

  drawPhosphor(ctx, start, count, scale, trace) {
    // Use the same beam width and speed reference at every display pixel ratio.
    const { width, height } = this.canvas;
    const ratio = 480 / Math.max(width, height);
    const w = Math.max(1, Math.round(width * ratio));
    const h = Math.max(1, Math.round(height * ratio));
    if (this.traceLayer?.canvas.width !== w || this.traceLayer.canvas.height !== h) {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const layer = canvas.getContext('2d');
      this.traceLayer = {
        canvas, layer, image: layer.createImageData(w, h),
        energy: new Float32Array(w * h)
      };
    }
    const { canvas, layer, image, energy } = this.traceLayer;
    energy.fill(0);
    const { xBuffer, yBuffer } = this.currentMeasurements;
    const connected = this.dm === 'lissajous';
    const radius = Math.min(w, h) * scale * 0.5;
    const centerX = (w - 1) / 2;
    const centerY = (h - 1) / 2;
    const decay = 10 ** (-1000 / (this.sampleRate * this.decayMs));
    const rate = this.sampleRate / 48000;
    // Stop once even the sum of all older excitations falls below mask resolution.
    const threshold = (1 - decay) / 65536;
    let brightness = 1;
    // Walk backwards so the newest sample always starts at full excitation.
    let pos = (start + count - 1) % xBuffer.length;
    let x = centerX + xBuffer[pos] * radius;
    let y = centerY - yBuffer[pos] * radius;
    let speedFactor = 1;
    for (let i = 0; i < count && brightness >= threshold; i++) {
      if (i === count - 1) {
        this.addBeam(energy, w, h, x, y, brightness * speedFactor);
        break;
      }
      pos = pos === 0 ? xBuffer.length - 1 : pos - 1;
      const nextX = centerX + xBuffer[pos] * radius;
      const nextY = centerY - yBuffer[pos] * radius;
      const dx = nextX - x;
      const dy = nextY - y;
      const distance = Math.sqrt(dx * dx + dy * dy);
      // Reduce excitation on fast sweeps, with a finite limit at rest.
      speedFactor = 1 / Math.sqrt(1 + distance * rate);
      const light = brightness * speedFactor;
      if (connected && distance > 1) {
        // Clip the parameter interval, never the signal coordinates.
        let from = 0, to = 1;
        if (dx !== 0) {
          from = Math.max(from, ((dx > 0 ? -1 : w) - x) / dx);
          to = Math.min(to, ((dx > 0 ? w : -1) - x) / dx);
        }
        if (dy !== 0) {
          from = Math.max(from, ((dy > 0 ? -1 : h) - y) / dy);
          to = Math.min(to, ((dy > 0 ? h : -1) - y) / dy);
        }
        const steps = Math.ceil((to - from) * distance);
        for (let j = 0; j < steps; j++) {
          const t = from + (to - from) * (j / steps);
          this.addBeam(energy, w, h, x + dx * t, y + dy * t, light);
        }
      } else {
        this.addBeam(energy, w, h, x, y, light);
      }
      x = nextX;
      y = nextY;
      brightness *= decay;
    }

    // Convert accumulated linear light to an sRGB mask, then tint it with the theme.
    const pixels = image.data;
    for (let i = 0; i < energy.length; i++) {
      const value = energy[i];
      pixels[4 * i + 3] = value >= 1 ? 255 : STEREO_METER_ALPHA[Math.round(value * 4096)];
    }
    layer.putImageData(image, 0, 0);
    layer.globalCompositeOperation = 'source-in';
    layer.fillStyle = this.displayOptions?.sampleStyle?.(layer, w / 2, h / 2, 255) ?? trace;
    layer.fillRect(0, 0, w, h);
    ctx.drawImage(canvas, 0, 0, this.canvas.width, this.canvas.height);
  }

  addBeam(energy, w, h, x, y, light) {
    if (x <= -1 || x >= w || y <= -1 || y >= h) return;
    const left = Math.floor(x);
    const top = Math.floor(y);
    const offset = top * w + left;
    const fx = x - left;
    const fy = y - top;
    if (top >= 0) {
      if (left >= 0) energy[offset] += light * (1 - fx) * (1 - fy);
      if (left + 1 < w) energy[offset + 1] += light * fx * (1 - fy);
    }
    if (top + 1 < h) {
      if (left >= 0) energy[offset + w] += light * (1 - fx) * fy;
      if (left + 1 < w) energy[offset + w + 1] += light * fx * fy;
    }
  }

  drawMeter() {
    if (!this.currentMeasurements) return;

    const { ctx, canvas } = this;
    const { width, height } = canvas;
    const dpr = this.graphDpr || 1;
    const isNarrow = this.graphCssWidth < 400;
    const centerX = width / 2;
    const centerY = height / 2;
    const size = Math.min(width, height);
    const radius = size * 0.45;
    const signalRadius = radius * 10 ** (this.gainDb / 20);

    const background = ((this.displayOptions?.themePalette ?? window.ThemePalette)?.get('graph-bg-deep') ?? '');
    const tickPalette = this.displayOptions?.themePalette ?? window.ThemePalette;
    const tickColor = tickPalette?.get('graph-trace-tertiary') ?? '';
    const tickLabelColor = tickPalette?.get('graph-label') ?? '';
    const trace = (window.ThemePalette?.get('graph-trace') ?? '');
    // A standalone meter's picture depends only on these inputs (including every theme color drawn
    // below), so skip frames where none changed. Hosts with display options always redraw.
    if (!this.displayOptions) {
      const palette = window.ThemePalette;
      const drawState = [
        this.currentMeasurements, this.dspStereoFieldSnapshot, ctx, width, height, dpr, isNarrow,
        this.gainDb, this.windowTime, this.decayMs, this.dm, this.pk, this.sampleRate, background, trace, tickColor, tickLabelColor,
        palette?.get('graph-grid-subtle'), palette?.get('graph-label'),
        palette?.get('text-primary'), palette?.get('graph-trace-fill')
      ];
      if (this._drawnState?.every((value, index) => value === drawState[index])) return;
      this._drawnState = drawState;
    }

    // Clear the canvas.
    ctx.fillStyle = background;
    if (this.displayOptions?.transparent) ctx.clearRect(0, 0, width, height);
    else ctx.fillRect(0, 0, width, height);

    // Draw the diamond shape.
    ctx.strokeStyle = ((this.displayOptions?.themePalette ?? window.ThemePalette)?.get('graph-grid-subtle') ?? '');
    ctx.lineWidth = dpr;
    ctx.beginPath();
    ctx.moveTo(centerX, centerY - radius);
    ctx.lineTo(centerX + radius, centerY);
    ctx.lineTo(centerX, centerY + radius);
    ctx.lineTo(centerX - radius, centerY);
    ctx.closePath();
    if (this.displayOptions?.showAxes !== false) ctx.stroke();

    // Draw vertical and horizontal grid lines.
    ctx.beginPath();
    ctx.moveTo(centerX, centerY - radius);
    ctx.lineTo(centerX, centerY + radius);
    ctx.moveTo(centerX - radius, centerY);
    ctx.lineTo(centerX + radius, centerY);
    if (this.displayOptions?.showAxes !== false) ctx.stroke();

    // Draw additional 45-degree grid lines.
    ctx.beginPath();
    for (let angle = 45; angle < 360; angle += 90) {
      const rad = angle * Math.PI / 180;
      const x = Math.cos(rad);
      const y = Math.sin(rad);
      ctx.moveTo(centerX, centerY);
      const scale = Math.min(Math.abs(radius / x), Math.abs(radius / y));
      ctx.lineTo(centerX + x * scale, centerY + y * scale);
    }
    if (this.displayOptions?.showAxes !== false) ctx.stroke();

    // Draw labels.
    ctx.fillStyle = ((this.displayOptions?.themePalette ?? window.ThemePalette)?.get('graph-label') ?? '');
    ctx.font = `${14 * dpr}px Arial`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const labelOffset = size * 0.2;
    if (this.displayOptions?.showAxisNumbers !== false) (this.displayOptions?.textContext ?? ctx).fillText('L+', centerX - radius + labelOffset, centerY - radius + labelOffset);
    if (this.displayOptions?.showAxisNumbers !== false) (this.displayOptions?.textContext ?? ctx).fillText('R-', centerX - radius + labelOffset, centerY + radius - labelOffset);
    if (this.displayOptions?.showAxisNumbers !== false) (this.displayOptions?.textContext ?? ctx).fillText('R+', centerX + radius - labelOffset, centerY - radius + labelOffset);
    if (this.displayOptions?.showAxisNumbers !== false) (this.displayOptions?.textContext ?? ctx).fillText('L-', centerX + radius - labelOffset, centerY + radius - labelOffset);

    const drawField = ctx => {
      const count = Math.ceil(this.windowTime * this.sampleRate);
      const { xBuffer, yBuffer, currentPosition } = this.currentMeasurements;
      const start = (currentPosition - count + xBuffer.length) % xBuffer.length;
      if (this.dm === 'classic') {
        // Visualizer supplies its own age-graded palette and dot size.
        const pointSize = (isNarrow ? 2 : 1) * dpr;
        let currentGreen = -1;
        for (let i = 0; i < count; i++) {
          const green = count > 1 ? Math.floor(255 * (i / (count - 1))) : 0;
          if (green !== currentGreen) {
            if (currentGreen >= 0) ctx.fill();
            currentGreen = green;
            ctx.fillStyle = this.displayOptions.sampleStyle(ctx, centerX, centerY, green);
            ctx.beginPath();
          }
          const pos = (start + i) % xBuffer.length;
          ctx.rect(centerX + xBuffer[pos] * 0.5 * signalRadius - pointSize / 2,
            centerY - yBuffer[pos] * 0.5 * signalRadius - pointSize / 2, pointSize, pointSize);
        }
        ctx.fill();
      } else {
        this.drawPhosphor(ctx, start, count, signalRadius / size, trace);
      }

      if (!this.pk) return;
      // Smooth the 360° peak buffer using a Gaussian (sigma = 5°).
      const smoothedPeaks = this.smoothedPeaks;
      const { peakBuffer } = this.currentMeasurements;

      for (let i = 0; i < 360; i++) {
        let sum = 0;
        for (let k = 0; k < STEREO_METER_PEAK_WEIGHTS.length; k++) {
          const angle = ((i + k - STEREO_METER_PEAK_RANGE) % 360 + 360) % 360;
          sum += peakBuffer[angle] * STEREO_METER_PEAK_WEIGHTS[k];
        }
        smoothedPeaks[i] = sum / STEREO_METER_PEAK_WEIGHT_SUM;
      }

      ctx.strokeStyle = ((this.displayOptions?.themePalette ?? window.ThemePalette)?.get('text-primary') ?? '');
      ctx.lineWidth = dpr;
      ctx.beginPath();
      for (let i = 0; i < 360; i++) {
        const rad = i * Math.PI / 180;
        const r = smoothedPeaks[i] * 0.5 * signalRadius;
        const x = centerX + Math.cos(rad) * r;
        const y = centerY + Math.sin(rad) * r;
        if (i === 0) {
          ctx.moveTo(x, y);
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.closePath();
      ctx.stroke();
    };
    if (this.displayOptions?.drawSignal) this.displayOptions.drawSignal(ctx, drawField);
    else drawField(ctx);

    let correlation = 0;
    let energyDiff = 0;
    if (this.dspStereoFieldSnapshot) {
      correlation = this.dspStereoFieldSnapshot.correlation;
      energyDiff = this.dspStereoFieldSnapshot.balance;
    } else {
      const samplesNeeded = Math.ceil(this.windowTime * this.sampleRate);
      const { xBuffer, yBuffer } = this.currentMeasurements;
      const bufferLength = xBuffer.length;
      const endPos = this.currentMeasurements.currentPosition;
      const startIndex = (endPos - samplesNeeded + bufferLength) % bufferLength;
      let sumLR = 0;
      let sumL2 = 0;
      let sumR2 = 0;
      let energyL = 0;
      let energyR = 0;
      for (let i = 0; i < samplesNeeded; i++) {
        const pos = (startIndex + i) % bufferLength;
        const x = xBuffer[pos];
        const y = yBuffer[pos];
        const left = (y - x) / 2;
        const right = (x + y) / 2;
        sumLR += left * right;
        sumL2 += left * left;
        sumR2 += right * right;
        energyL += left * left;
        energyR += right * right;
      }
      if (sumL2 > 0 && sumR2 > 0) {
        correlation = sumLR / Math.sqrt(sumL2 * sumR2);
      }
      const epsilon = 1e-12;
      const energyL_dB = 10 * Math.log10(energyL + epsilon);
      const energyR_dB = 10 * Math.log10(energyR + epsilon);
      energyDiff = energyR_dB - energyL_dB;
    }

    const barThickness = 16 * dpr;
    const barStyle = context => this.displayOptions?.sampleStyle?.(context, centerX, centerY, 255) ??
      (window.ThemePalette?.get('graph-trace-fill') ?? '');
    if (this.displayOptions?.showCorrelation !== false) {
      const drawCorrelation = ctx => {
        // Draw the correlation bar on the left edge.
        const corrBarHeight = (correlation >= 0 ? correlation : -correlation) * centerY;
        ctx.fillStyle = barStyle(ctx);
        if (correlation >= 0) {
          ctx.fillRect(0, centerY - corrBarHeight, barThickness, corrBarHeight);
        } else {
          ctx.fillRect(0, centerY, barThickness, corrBarHeight);
        }
      };
      if (this.displayOptions?.drawSignal) this.displayOptions.drawSignal(ctx, drawCorrelation);
      else drawCorrelation(ctx);

      // Draw correlation tick marks and labels.
      ctx.fillStyle = tickLabelColor;
      ctx.strokeStyle = tickColor;
      ctx.lineWidth = dpr;
      const corrTickX = 2 * dpr;
      const correlationTicks = [0.5, 0, -0.5];
      correlationTicks.forEach(tick => {
        const yTick = centerY - (tick * centerY);
        ctx.beginPath();
        ctx.moveTo(corrTickX + (16 * dpr), yTick);
        ctx.lineTo(corrTickX + (21 * dpr), yTick);
        if (this.displayOptions?.showAxes !== false) ctx.stroke();
        ctx.font = `${12 * dpr}px Arial`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        if (this.displayOptions?.showAxisNumbers !== false) (this.displayOptions?.textContext ?? ctx).fillText(tick.toFixed(1), corrTickX + (23 * dpr), yTick);
      });
    }

    if (this.displayOptions?.showBalance !== false) {
      const energyMax = 18;
      const halfCanvasWidth = width / 2;
      const drawBalance = ctx => {
        // Draw the energy difference bar at the bottom.
        const energyDiffClamped = energyDiff < -energyMax ? -energyMax : (energyDiff > energyMax ? energyMax : energyDiff);
        const energyBarLength = (energyDiffClamped / energyMax) * halfCanvasWidth;
        const energyBarY = height - barThickness;
        ctx.fillStyle = barStyle(ctx);
        if (energyBarLength >= 0) {
          ctx.fillRect(centerX, energyBarY, energyBarLength, barThickness);
        } else {
          ctx.fillRect(centerX + energyBarLength, energyBarY, -energyBarLength, barThickness);
        }
      };
      if (this.displayOptions?.drawSignal) this.displayOptions.drawSignal(ctx, drawBalance);
      else drawBalance(ctx);

      // Draw energy tick marks and labels.
      ctx.fillStyle = tickLabelColor;
      ctx.strokeStyle = tickColor;
      ctx.lineWidth = dpr;
      const energyTicks = [-12, -6, 0, 6, 12];
      const energyTickY = height - (2 * dpr);
      energyTicks.forEach(tick => {
        const xTick = centerX + (tick / energyMax) * halfCanvasWidth;
        ctx.beginPath();
        ctx.moveTo(xTick, energyTickY - (21 * dpr));
        ctx.lineTo(xTick, energyTickY - (16 * dpr));
        if (this.displayOptions?.showAxes !== false) ctx.stroke();
        ctx.font = `${12 * dpr}px Arial`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        if (this.displayOptions?.showAxisNumbers !== false) (this.displayOptions?.textContext ?? ctx).fillText(tick.toString(), xTick, energyTickY - (23 * dpr));
      });
    }

    // Draw labels for the enabled meters.
    if (this.displayOptions?.showAxisNumbers !== false) {
      const text = this.displayOptions?.textContext ?? ctx;
      // These titles overlap their bars; a Visualizer palette can match the text color, so outline them there.
      const outline = this.displayOptions?.visualizerAxisLabels;
      const label = (value, x, y) => {
        if (outline) text.strokeText(value, x, y);
        text.fillText(value, x, y);
      };
      ctx.save();
      ctx.fillStyle = ((this.displayOptions?.themePalette ?? window.ThemePalette)?.get('text-primary') ?? '');
      ctx.strokeStyle = background;
      ctx.lineWidth = 2 * dpr;
      ctx.lineJoin = 'round';
      ctx.textAlign = 'center';
      ctx.font = `${(outline ? 12 : 14) * dpr}px Arial`;
      if (this.displayOptions?.showBalance !== false) label('LR Balance (dB)', width / 2, height - dpr);
      if (this.displayOptions?.showCorrelation !== false) {
        ctx.translate(20 * dpr, height / 2);
        ctx.rotate(-Math.PI / 2);
        label('LR Correlation', 0, -3 * dpr);
      }
      ctx.restore();
    }
  }

  cleanup() {
    this.stopAnimation();
    this.disposeDspTelemetrySubscription();
    if (this.observer) {
      if (this.canvas) {
        this.observer.unobserve(this.canvas);
      }
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.resizeGraphDisposer) {
      this.resizeGraphDisposer();
      this.resizeGraphDisposer = null;
    }
    for (const [element, listener] of this.boundEventListeners) {
      element.removeEventListener('change', listener);
      element.removeEventListener('input', listener);
    }
    this.boundEventListeners.clear();
    this.canvas = null;
    this.ctx = null;
    this.traceLayer = null;
    this.dspXBuffer = null;
    this.dspYBuffer = null;
    this.dspBufferPosition = 0;
    this.dspLastTelemetrySequence = null;
    this.dspStereoFieldSnapshot = null;
    super.cleanup();
  }
}

// Register the plugin globally
if (typeof window !== 'undefined') {
  window.StereoMeterPlugin = StereoMeterPlugin;
}
