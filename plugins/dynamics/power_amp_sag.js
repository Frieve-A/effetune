const POWER_AMP_SAG_TAP_MEASUREMENTS = 12;
const POWER_AMP_SAG_TELEMETRY_VERSION = 1;
const POWER_AMP_SAG_TELEMETRY_PAYLOAD_BYTES = 8;
// Preserve the history duration at the normal 60 Hz telemetry rate.
const POWER_AMP_SAG_HISTORY_SECONDS = 512 / 60;
const POWER_AMP_SAG_DISPLAY_LEAD_SECONDS = 1 / 60;

const POWER_AMP_SAG_SYSTEM_PRESETS = Object.freeze([
    Object.freeze({ id: 'vintage-tube-sag', label: 'Vintage Tube Sag', params: Object.freeze({ ss: 8.0, ps: 30, rs: 25, mb: false }) }),
    Object.freeze({ id: 'modern-monoblocks', label: 'Modern Monoblocks', params: Object.freeze({ ss: 1.0, ps: 85, rs: 70, mb: true }) }),
    Object.freeze({ id: 'pushed-combo', label: 'Pushed Combo', params: Object.freeze({ ss: 12.0, ps: 20, rs: 50, mb: false }) })
]);

class PowerAmpSagPlugin extends PluginBase {
    static getSystemPresetGroups() {
        return [{ label: '', presets: POWER_AMP_SAG_SYSTEM_PRESETS.map(preset => ({ ...preset })) }];
    }
    constructor() {
        super('Power Amp Sag', 'Simulates power amp voltage sag under load');
        
        // Initialize parameters with default values (using short names)
        this.ss = 3.0;  // ss: Sag Sensitivity (dB) - Range: -18.0 to +18.0
        this.ps = 50;   // ps: Power Stability (%) - Range: 0 to 100
        this.rs = 40;   // rs: Recovery Speed (%) - Range: 0 to 100
        this.mb = false; // mb: Monoblock (true/false) - Independent channel processing
        
        // Internal state for visualization
        this.inputEnvelope = 0;
        this.gainReduction = 0;
        this.lastProcessTime = performance.now() / 1000;
        
        // Graph state
        this.canvasLeft = null;
        this.canvasRight = null;
        this.canvasCtxLeft = null;
        this.canvasCtxRight = null;
        this.animationFrameId = null;
        this.isVisible = false;
        this.observer = null;
        this.graphResizeDisposers = [];
        this._dspTelemetryHub = null;
        this._dspTelemetryTapId = null;
        this._dspTelemetryUnsubscribe = null;
        this._boundDspPowerAmpSagTelemetry = frame => this.handleDspPowerAmpSagTelemetry(frame);
        
        // History buffers for graph (512 points each) - half of auto_leveler since canvas width is half
        this.inputEnvelopeBuffer = new Float32Array(512).fill(NaN);
        this.gainReductionBuffer = new Float32Array(512).fill(NaN);
        this.historyTimes = new Float64Array(512).fill(NaN);
        this.graphPaused = false;
        this.graphTime = null;

        this._setupMessageHandler();
        
        this.registerProcessor(`
            // Audio Processor for Power Amp Sag
            // This version implements a more physically-inspired model where the current
            // draw is dependent on the actual output voltage, creating a self-limiting feedback loop.
            // The code remains optimized for performance.

            const BLOCK_SIZE = parameters.blockSize;
            const CHANNEL_COUNT = parameters.channelCount;
            const SAMPLE_RATE = parameters.sampleRate;

            // Skip processing if the plugin is disabled.
            if (!parameters.enabled) {
                return data;
            }

            const isMonoblock = parameters.mb;

            // Initialize or reinitialize context state when the mode or channel layout changes.
            if (!context.initialized || context.monoblockMode !== isMonoblock || context.channelCount !== CHANNEL_COUNT) {
                if (isMonoblock) {
                    // Monoblock mode: separate PSU and envelope follower per channel.
                    context.vPsu = new Array(CHANNEL_COUNT).fill(1.0);
                    context.envFollower = new Array(CHANNEL_COUNT).fill(0);
                } else {
                    // Shared mode: single PSU and envelope follower for all channels.
                    context.vPsu = 1.0;
                    context.envFollower = 0;
                }
                context.monoblockMode = isMonoblock;
                context.channelCount = CHANNEL_COUNT;
                context.initialized = true;
            }

            // --- Parameter Conversions and Pre-computation ---

            const G_sens_sag = Math.pow(10, parameters.ss / 20);

            // Pre-calculate envelope follower coefficients.
            const envAttackTime = 0.001; // 1ms
            const envReleaseTime = 0.010; // 10ms
            const envAttackCoeff = Math.exp(-1.0 / (envAttackTime * SAMPLE_RATE));
            const envReleaseCoeff = Math.exp(-1.0 / (envReleaseTime * SAMPLE_RATE));
            const invEnvAttackCoeff = 1.0 - envAttackCoeff;
            const invEnvReleaseCoeff = 1.0 - envReleaseCoeff;

            // Pre-calculate PSU parameters.
            const capacitance = 0.001 + (parameters.ps / 100) * 0.099;
            const chargeRate = 2.0 + (parameters.rs / 100) * 18.0;

            // Pre-calculate sample rate inverse for performance, avoiding division in the loop.
            const invSampleRate = 1.0 / SAMPLE_RATE;
            const dischargeScale = invSampleRate / capacitance;
            const rechargeScale = chargeRate * invSampleRate;

            let result = context.resultBuffer;
            if (!result || result.length !== data.length) {
                result = new Float32Array(data.length);
                context.resultBuffer = result;
            }
            let maxEnvelope = 0;
            let totalGainReduction = 0;

            // --- Main Processing Loop ---

            if (isMonoblock) {
                // Monoblock mode: process each channel independently.
                // Loop channels first, then samples for better data locality and cache performance.
                let maxEnvThisBlock = 0;
                for (let ch = 0; ch < CHANNEL_COUNT; ch++) {
                    const offset = ch * BLOCK_SIZE;
                    // Cache channel-specific state in local variables for faster access.
                    let vPsu = context.vPsu[ch];
                    let envFollower = context.envFollower[ch];

                    for (let i = 0; i < BLOCK_SIZE; i++) {
                        const sample = data[offset + i];
                        const adjustedSample = sample * G_sens_sag;
                        const inputLevel = adjustedSample >= 0 ? adjustedSample : -adjustedSample;

                        // Apply envelope follower to find the ideal output level.
                        if (inputLevel > envFollower) {
                            envFollower = envFollower * envAttackCoeff + inputLevel * invEnvAttackCoeff;
                        } else {
                            envFollower = envFollower * envReleaseCoeff + inputLevel * invEnvReleaseCoeff;
                        }

                        // Track the maximum envelope across all samples for visualization.
                        if (envFollower > maxEnvThisBlock) {
                            maxEnvThisBlock = envFollower;
                        }

                        // --- MODIFIED LOGIC ---
                        // The actual output envelope is limited by the current PSU voltage.
                        const actualOutputEnvelope = envFollower * vPsu;
                        // Current draw is based on the *actual* output power.
                        const I_draw = actualOutputEnvelope * actualOutputEnvelope;
                        // --- END MODIFIED LOGIC ---

                        // Update PSU voltage based on this current draw.
                        const discharge = I_draw * dischargeScale;
                        const recharge = (1.0 - vPsu) * rechargeScale;
                        vPsu = vPsu - discharge + recharge;

                        // Apply the *newly calculated* sag gain to the original sample.
                        result[offset + i] = sample * vPsu;
                    }

                    // Store the updated state back to the context for the next block.
                    context.vPsu[ch] = vPsu;
                    context.envFollower[ch] = envFollower;
                }
                maxEnvelope = maxEnvThisBlock;

                // Calculate average gain reduction from final PSU voltages for visualization.
                totalGainReduction = 0;
                for (let ch = 0; ch < CHANNEL_COUNT; ch++) {
                    totalGainReduction += 20 * Math.log10(context.vPsu[ch]);
                }
                if (CHANNEL_COUNT > 0) {
                    totalGainReduction /= CHANNEL_COUNT;
                }

            } else {
                // Shared mode: a single PSU affects all channels.
                // Cache context state in local variables.
                let vPsu = context.vPsu;
                let envFollower = context.envFollower;
                let maxEnvThisBlock = 0;
                const invChannelCount = 1.0 / CHANNEL_COUNT;

                for (let i = 0; i < BLOCK_SIZE; i++) {
                    // Calculate combined input level (RMS-like) from all channels.
                    let inputLevelSq = 0;
                    for (let ch = 0; ch < CHANNEL_COUNT; ch++) {
                        const offset = ch * BLOCK_SIZE;
                        const adjustedSample = data[offset + i] * G_sens_sag;
                        inputLevelSq += adjustedSample * adjustedSample;
                    }
                    const inputLevel = Math.sqrt(inputLevelSq * invChannelCount);

                    // Apply envelope follower.
                    if (inputLevel > envFollower) {
                        envFollower = envFollower * envAttackCoeff + inputLevel * invEnvAttackCoeff;
                    } else {
                        envFollower = envFollower * envReleaseCoeff + inputLevel * invEnvReleaseCoeff;
                    }
                    
                    // Track maximum envelope for visualization.
                    if (envFollower > maxEnvThisBlock) {
                        maxEnvThisBlock = envFollower;
                    }

                    // --- MODIFIED LOGIC ---
                    // The actual output envelope is limited by the current PSU voltage.
                    const actualOutputEnvelope = envFollower * vPsu;
                    // Current draw is based on the *actual* output power.
                    const I_draw = actualOutputEnvelope * actualOutputEnvelope;
                    // --- END MODIFIED LOGIC ---
                    
                    // Update PSU voltage.
                    const discharge = I_draw * dischargeScale;
                    const recharge = (1.0 - vPsu) * rechargeScale;
                    vPsu = vPsu - discharge + recharge;
                    
                    // Apply the same, newly calculated sag gain to all channels.
                    for (let ch = 0; ch < CHANNEL_COUNT; ch++) {
                        const offset = ch * BLOCK_SIZE;
                        result[offset + i] = data[offset + i] * vPsu;
                    }
                }

                // Store the updated state back to the context.
                context.vPsu = vPsu;
                context.envFollower = envFollower;
                
                // Use the true maximum envelope of the block and the final gain reduction.
                maxEnvelope = maxEnvThisBlock;
                totalGainReduction = 20 * Math.log10(vPsu);
            }

            // --- Attach Measurements for Visualization ---
            result.measurements = {
                inputEnvelope: maxEnvelope * 100, // as percentage
                gainReduction: totalGainReduction, // as dB
                time: time
            };
            
            return result;
        `);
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
                POWER_AMP_SAG_TAP_MEASUREMENTS,
                this._boundDspPowerAmpSagTelemetry
            );
            if (typeof unsubscribe !== 'function') {
                hub.unsubscribe?.(
                    tapId,
                    POWER_AMP_SAG_TAP_MEASUREMENTS,
                    this._boundDspPowerAmpSagTelemetry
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

    parseDspPowerAmpSagTelemetryFrame(frame) {
        if (frame?.frameType !== POWER_AMP_SAG_TAP_MEASUREMENTS ||
            frame.formatVersion !== POWER_AMP_SAG_TELEMETRY_VERSION) {
            return null;
        }
        const payload = frame.payload;
        if (!payload || typeof payload.getFloat32 !== 'function' ||
            payload.byteLength !== POWER_AMP_SAG_TELEMETRY_PAYLOAD_BYTES) {
            return null;
        }
        const inputEnvelope = payload.getFloat32(0, true);
        const gainReduction = payload.getFloat32(4, true);
        if (!Number.isFinite(inputEnvelope) || inputEnvelope < 0 ||
            !Number.isFinite(gainReduction) || gainReduction > 0) {
            return null;
        }
        return { inputEnvelope, gainReduction };
    }

    handleDspPowerAmpSagTelemetry(frame) {
        const measurements = this.parseDspPowerAmpSagTelemetryFrame(frame);
        if (!measurements) return;
        this.onMessage({
            type: 'processBuffer',
            measurements
        });
    }

    onMessage(message) {
        this.ensureDspTelemetrySubscription();
        if (message.type !== 'processBuffer' || !message.measurements ||
            !this.enabled || !this._sectionEnabled) return;
        const { inputEnvelope, gainReduction } = message.measurements;
        if (!Number.isFinite(inputEnvelope) || !Number.isFinite(gainReduction)) return;
        // Telemetry has no source timestamp. Use the monotonic display clock for
        // both delivery paths and rendering, including after ON/OFF.
        const now = performance.now() / 1000;
        this.inputEnvelope = inputEnvelope;
        this.gainReduction = gainReduction;
        this.inputEnvelopeBuffer.copyWithin(0, 1);
        this.gainReductionBuffer.copyWithin(0, 1);
        this.historyTimes.copyWithin(0, 1);
        const last = this.historyTimes.length - 1;
        this.inputEnvelopeBuffer[last] = inputEnvelope;
        this.gainReductionBuffer[last] = gainReduction;
        this.historyTimes[last] = now;
        this.graphTime = now;
    }

    getGraphDisplayTime(now) {
        const latest = this.historyTimes[this.historyTimes.length - 1];
        if (!Number.isFinite(latest)) return null;
        if (this.graphPaused) return this.graphTime;
        return Math.max(latest, Math.min(latest + POWER_AMP_SAG_DISPLAY_LEAD_SECONDS, now / 1000));
    }
    
    getParameters() {
        this.ensureDspTelemetrySubscription();
        return {
            type: this.constructor.name,
            enabled: this.enabled,
            ss: this.ss,
            ps: this.ps,
            rs: this.rs,
            mb: this.mb
        };
    }
    
    setParameters(params) {
        if (params.ss !== undefined) {
            const value = typeof params.ss === 'number' ? params.ss : parseFloat(params.ss);
            if (!isNaN(value)) {
                this.ss = Math.max(-18.0, Math.min(18.0, value));
            }
        }
        if (params.ps !== undefined) {
            const value = typeof params.ps === 'number' ? params.ps : parseFloat(params.ps);
            if (!isNaN(value)) {
                this.ps = Math.max(0, Math.min(100, Math.round(value)));
            }
        }
        if (params.rs !== undefined) {
            const value = typeof params.rs === 'number' ? params.rs : parseFloat(params.rs);
            if (!isNaN(value)) {
                this.rs = Math.max(0, Math.min(100, Math.round(value)));
            }
        }
        if (params.mb !== undefined) {
            this.mb = Boolean(params.mb);
        }
        this.updateParameters();
    }
    
    // Individual parameter setters
    setSagSensitivity(value) { this.setParameters({ ss: value }); }
    setPowerStability(value) { this.setParameters({ ps: value }); }
    setRecoverySpeed(value) { this.setParameters({ rs: value }); }
    setMonoblock(value) { this.setParameters({ mb: value }); }
    
    handleIntersect(entries) {
        entries.forEach(entry => {
            this.isVisible = entry.isIntersecting;
            if (this.isVisible) {
                this.startAnimation();
            } else {
                this.stopAnimation();
            }
        });
    }
    
    startAnimation() {
        if (!this.enabled || !this._sectionEnabled) return;
        if (this.animationFrameId) return;
        
        this.graphPaused = false;
        const animate = (now) => {
            if (!this.isVisible) {
                this.stopAnimation();
                return;
            }
            this.drawGraphs(now);
            this.animationFrameId = this.requestPowerAnimationFrame(animate);
        };
        animate(performance.now());
    }
    
    stopAnimation() {
        this.graphTime = this.getGraphDisplayTime(performance.now());
        this.graphPaused = true;
        if (this.animationFrameId) {
            cancelAnimationFrame(this.animationFrameId);
            this.animationFrameId = null;
        }
    }

    disposeGraphResizeObservers() {
        this.graphResizeDisposers.forEach(dispose => dispose());
        this.graphResizeDisposers = [];
    }
    
    drawGraphs(now = performance.now()) {
        const frames = (this._readoutFrames ??= [{}, {}]);
        // Draw left graph - Input Envelope
        if (this.canvasCtxLeft) {
            this.drawSingleGraph(
                this.canvasCtxLeft,
                this.canvasLeft.width,
                this.canvasLeft.height,
                'Input Envelope',
                this.inputEnvelopeBuffer,
                (window.ThemePalette?.get('graph-trace') ?? ''),
                0,
                100,
                10,
                '%',
                frames[0],
                now
            );
        }
        
        // Draw right graph - Gain Reduction
        if (this.canvasCtxRight) {
            this.drawSingleGraph(
                this.canvasCtxRight,
                this.canvasRight.width,
                this.canvasRight.height,
                'Gain Reduction',
                this.gainReductionBuffer,
                (window.ThemePalette?.get('text-primary') ?? ''),
                -12,
                2,
                2,
                'dB',
                frames[1],
                now
            );
        }
        this._graphReadouts?.forEach(readout => readout?.refresh());
    }
    
    drawSingleGraph(ctx, width, height, title, buffer, color, minValue, maxValue, step, unit, frame, now = performance.now()) {
        const canvas = ctx.canvas;
        const cssWidth = canvas.clientWidth || width;
        const dpr = cssWidth > 0 ? width / cssWidth : 1;
        const tickFontSize = 12 * dpr;
        const axisFontSize = 14 * dpr;
        const valueFontSize = 13 * dpr;
        const labelX = 80 * dpr;
        const axisX = 20 * dpr;
        const tickOffset = 6 * dpr;
        const bottomOffset = 5 * dpr;
        const secondMarkerHeight = 8 * dpr;
        const valueInset = 10 * dpr;
        const tickGap = 4 * dpr;
        const isMobileLayout = typeof document !== 'undefined' && document.body && document.body.classList.contains('layout-mobile');
        const graphLineWidth = (isMobileLayout ? 2 : 1) * dpr;

        // Clear canvas
        ctx.fillStyle = (window.ThemePalette?.get('graph-bg-deep') ?? '');
        ctx.fillRect(0, 0, width, height);
        
        // Draw interior horizontal grid lines; the axis bounds sit on the canvas edges and are not drawn
        ctx.strokeStyle = (window.ThemePalette?.get('graph-grid-subtle') ?? '');
        ctx.lineWidth = graphLineWidth;
        const range = maxValue - minValue;
        for (let value = minValue + step; value < maxValue; value += step) {
            const y = height * (1 - (value - minValue) / range);
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(width, y);
            ctx.stroke();
        }

        // Draw 1-second markers using the same time coordinate as the curves.
        ctx.strokeStyle = (window.ThemePalette?.get('graph-grid-strong') ?? '');
        ctx.lineWidth = graphLineWidth;
        const displayTime = this.getGraphDisplayTime(now);
        const pixelsPerSecond = width / POWER_AMP_SAG_HISTORY_SECONDS;
        const firstSecond = displayTime === null ? 1 : Math.max(0, Math.ceil(displayTime - POWER_AMP_SAG_HISTORY_SECONDS));
        const lastSecond = displayTime === null ? 0 : Math.floor(displayTime);
        for (let second = firstSecond; second <= lastSecond; second++) {
            const x = width + (second - displayTime) * pixelsPerSecond;
            // A tick mark on the canvas edge is not drawn
            if (x <= 0 || x >= width) continue;
            ctx.beginPath();
            ctx.moveTo(x, height - secondMarkerHeight);
            ctx.lineTo(x, height);
            ctx.stroke();
        }
        
        // Draw the graph line
        ctx.strokeStyle = color;
        ctx.lineWidth = graphLineWidth;
        ctx.beginPath();
        let started = false;
        let lastY = 0;
        let lastValue = NaN;
        let previousTime = null;
        const maxContinuousGap = 1;
        for (let i = 0; i < buffer.length; i++) {
            const value = buffer[i];
            const time = this.historyTimes[i];
            if (!Number.isFinite(value) || !Number.isFinite(time) || displayTime === null) {
                previousTime = null;
                continue;
            }
            const x = width + (time - displayTime) * pixelsPerSecond;
            const y = height * (1 - (value - minValue) / range);
            
            if (!started || previousTime === null || time - previousTime > maxContinuousGap) {
                ctx.moveTo(x, y);
                started = true;
            } else {
                ctx.lineTo(x, y);
            }
            lastY = y;
            lastValue = value;
            previousTime = time;
        }
        if (started) {
            // Keep the latest measured value at the right edge between updates.
            ctx.lineTo(width, lastY);
            ctx.stroke();
        }

        // Tick values and axis titles are drawn after the trace so it never covers them
        ctx.font = `${tickFontSize}px Arial`;
        ctx.fillStyle = (window.ThemePalette?.get('graph-label') ?? '');
        ctx.textAlign = 'right';
        let previousY = Infinity;
        for (let value = minValue + step; value < maxValue; value += step) {
            const y = height * (1 - (value - minValue) / range);
            // Skip a tick value whose text would be cut off at the canvas edge or overlap the previous value
            if (y >= tickFontSize / 2 && y <= height - tickFontSize / 2 && previousY - y >= tickFontSize + tickGap) {
                ctx.fillText(`${value}`, labelX, y + tickOffset);
                previousY = y;
            }
        }

        ctx.fillStyle = (window.ThemePalette?.get('text-primary') ?? '');
        ctx.save();
        ctx.font = `${axisFontSize}px Arial`;
        ctx.translate(axisX, height / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = 'center';
        ctx.fillText(`${title} (${unit})`, 0, 0);
        ctx.restore();

        ctx.textAlign = 'center';
        ctx.fillText('Time (s)', width / 2, height - bottomOffset);

        // Display current value at top right - fixed position
        const currentValue = buffer[buffer.length - 1];
        const x = width - valueInset;
        const y = 20 * dpr;  // Fixed position from top
        
        ctx.fillStyle = color;
        ctx.textAlign = 'right';
        ctx.font = `${valueFontSize}px Arial`;
        const valueText = Number.isFinite(currentValue) ? currentValue.toFixed(1) + ' ' + unit : null;
        if (valueText) {
            ctx.fillText(valueText, x, y);
        }

        frame.width = width;
        frame.height = height;
        frame.displayTime = displayTime;
        frame.pixelsPerSecond = pixelsPerSecond;
        frame.buffer = buffer;
        frame.minValue = minValue;
        frame.range = range;
        frame.edgeValue = lastValue;
        frame.valueLabel = valueText ? { text: valueText, right: x, baseline: y, fontSize: valueFontSize } : null;
        frame.valid = started;
    }

    // Reads graph 0 (Input Envelope) or 1 (Gain Reduction) at canvas pixel x as time back from now.
    _readGraph(index, x) {
        const frame = this._readoutFrames?.[index];
        if (!frame?.valid) return null;
        const { format, historyValueAt } = window.GraphReadout;
        const secondsBack = (x - frame.width) / frame.pixelsPerSecond;
        const value = historyValueAt(this.historyTimes, frame.buffer, frame.displayTime + secondsBack, frame.edgeValue);
        const y = frame.height * (1 - (value - frame.minValue) / frame.range);
        const row = index === 0
            ? { label: 'Input Envelope', color: 'var(--et-graph-trace)', value: format.percent(value / 100), y }
            : { label: 'Gain Reduction', color: 'var(--et-text-primary)', value: format.db(value, { signed: true }), y };
        return { cursor: format.time(secondsBack * 1000), rows: [row] };
    }

    // Rect of the current-value label drawn at the top right of graph 0 or 1.
    _valueLabelRects(index, canvas) {
        const label = this._readoutFrames?.[index]?.valueLabel;
        if (!label) return [];
        const ctx = canvas.getContext('2d');
        ctx.font = `${label.fontSize}px Arial`;
        const width = ctx.measureText(label.text).width;
        return [{ left: label.right - width, top: label.baseline - label.fontSize, width, height: label.fontSize * 1.3 }];
    }
    
    createUI() {
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }
        this.disposeGraphResizeObservers();
        
        const container = document.createElement('div');
        container.className = 'plugin-parameter-ui';
        
        // Create parameter controls
        container.appendChild(this.createParameterControl(
            'Sensitivity',
            -18.0,
            18.0,
            0.1,
            this.ss,
            (value) => this.setSagSensitivity(value),
            'dB', 'ss'
        ));
        
        container.appendChild(this.createParameterControl(
            'Stability',
            0,
            100,
            1,
            this.ps,
            (value) => this.setPowerStability(value),
            '%', 'ps'
        ));
        
        container.appendChild(this.createParameterControl(
            'Recovery Spd',
            0,
            100,
            1,
            this.rs,
            (value) => this.setRecoverySpeed(value),
            '%', 'rs'
        ));
        
        // Monoblock checkbox control
        const monoblockRow = document.createElement('div');
        monoblockRow.className = 'parameter-row';
        const monoblockLabel = document.createElement('label');
        monoblockLabel.textContent = 'Monoblock:';
        const monoblockCheckboxId = `${this.id}-${this.name}-monoblock`;
        monoblockLabel.htmlFor = monoblockCheckboxId;
        const monoblockCheckbox = document.createElement('input');
        monoblockCheckbox.type = 'checkbox';
        monoblockCheckbox.id = monoblockCheckboxId;
        monoblockCheckbox.name = monoblockCheckboxId;
        monoblockCheckbox.checked = this.mb;
        monoblockCheckbox.autocomplete = "off";
        monoblockCheckbox.addEventListener('change', (e) => {
            this.setMonoblock(e.target.checked);
        });
        monoblockRow.appendChild(monoblockLabel);
        monoblockRow.appendChild(monoblockCheckbox);
        container.appendChild(monoblockRow);
        
        // Create graph container
        const graphContainer = document.createElement('div');
        graphContainer.className = 'power-amp-sag-graphs local-audio-only';
        
        const leftGraph = this.createResponsiveGraph({
            maxWidth: 2048,
            maxHeight: 300,
            aspectRatio: '1014 / 300',
            mobileAspectRatio: '2.5 / 1',
            className: 'power-amp-sag-graph-left',
            onResize: ({ canvas }) => {
                this.canvasLeft = canvas;
                this.canvasCtxLeft = canvas.getContext('2d');
                this.drawGraphs();
            }
        });
        const rightGraph = this.createResponsiveGraph({
            maxWidth: 2048,
            maxHeight: 300,
            aspectRatio: '1014 / 300',
            mobileAspectRatio: '2.5 / 1',
            className: 'power-amp-sag-graph-right',
            onResize: ({ canvas }) => {
                this.canvasRight = canvas;
                this.canvasCtxRight = canvas.getContext('2d');
                this.drawGraphs();
            }
        });

        this.canvasLeft = leftGraph.canvas;
        this.canvasRight = rightGraph.canvas;
        this.canvasCtxLeft = this.canvasLeft.getContext('2d');
        this.canvasCtxRight = this.canvasRight.getContext('2d');
        this.graphResizeDisposers.push(leftGraph.dispose, rightGraph.dispose);
        
        graphContainer.appendChild(leftGraph.container);
        graphContainer.appendChild(rightGraph.container);
        container.appendChild(graphContainer);
        
        // Set up intersection observer
        if (this.observer == null) {
            this.observer = new IntersectionObserver(this.handleIntersect.bind(this));
        }
        this.observer.observe(this.canvasLeft);
        this.observer.observe(this.canvasRight);

        this._graphReadouts = [leftGraph, rightGraph].map((graph, index) => window.GraphReadout?.attach({
            mount: graph.container,
            surface: graph.canvas,
            read: x => this._readGraph(index, x),
            avoid: () => this._valueLabelRects(index, graph.canvas)
        }));

        // Automation playback and preset recall change the model without touching the
        // DOM, so the controls this plugin builds by hand are refreshed here.
        this.registerUIRefresh(() => {
            monoblockCheckbox.checked = this.mb;
        });

        return container;
    }
    
    cleanup() {
        this.disposeDspTelemetrySubscription();
        // Reset internal state
        this.inputEnvelope = 0;
        this.gainReduction = 0;
        
        // Cancel animation frame
        if (this.animationFrameId) {
            cancelAnimationFrame(this.animationFrameId);
            this.animationFrameId = null;
        }
        
        // Disconnect observer
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }
        this.disposeGraphResizeObservers();
        
        // Release canvas resources
        if (this.canvasLeft) {
            this.canvasLeft.width = 0;
            this.canvasLeft.height = 0;
            this.canvasLeft = null;
        }
        if (this.canvasRight) {
            this.canvasRight.width = 0;
            this.canvasRight.height = 0;
            this.canvasRight = null;
        }
        this.canvasCtxLeft = null;
        this.canvasCtxRight = null;
        
        // Reset buffers
        this.inputEnvelopeBuffer.fill(NaN);
        this.gainReductionBuffer.fill(NaN);
        this.historyTimes.fill(NaN);
        this.graphPaused = false;
        this.graphTime = null;

        super.cleanup();
    }
}

window.PowerAmpSagPlugin = PowerAmpSagPlugin;
