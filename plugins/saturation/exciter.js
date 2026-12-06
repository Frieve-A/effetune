class ExciterPlugin extends PluginBase {
    constructor() {
        super('Exciter', 'Add harmonic content to enhance clarity and presence');
        this.os = 1;
        this.hf = 3000;   // hf: HPF Freq (500-10000 Hz)
        this.hs = 1;      // hs: HPF Slope (0=off, 1=6dB/oct, 2=12dB/oct)
        this.dr = 3.0;    // dr: Drive (0.0-10.0)
        this.bs = 0.1;    // bs: Bias (-0.3 to 0.3)
        this.mx = 25;     // mx: Mix (0-100%)

        this.registerProcessor(`
            // Bypass processing if the plugin is disabled.
            if (!parameters.enabled) return data;
            ${PluginBase.oversamplingProcessorSource(8, 1)}
            
            const {
                hf: hpfFreq,
                hs: hpfSlope,
                dr: drive,
                bs: bias,
                mx: mix,
                channelCount,
                blockSize,
                sampleRate
            } = parameters;
            
            // Initialize filter state if it doesn't exist or channel count has changed.
            if (!context.initialized || context.lastChannelCount !== channelCount) {
                context.hpfState = new Array(channelCount).fill(null).map(() => ({
                    x1: 0,
                    y1: 0,
                    x2: 0,
                    y2: 0
                }));
                context.lastChannelCount = channelCount;
                context.initialized = true;
            }
            
            // Recalculate filter coefficients if relevant parameters have changed.
            if (context.lastFreq !== hpfFreq || context.lastSlope !== hpfSlope || context.lastSampleRate !== sampleRate) {
                const topologyChanged = context.lastSlope !== hpfSlope ||
                    context.lastSampleRate !== sampleRate || !context.coeffCurrent;
                context.lastFreq = hpfFreq;
                context.lastSlope = hpfSlope;
                context.lastSampleRate = sampleRate;
                
                if (hpfSlope === 0) {
                    context.useHPF = false;
                } else {
                    context.useHPF = true;
                    const omega = Math.tan(Math.PI * hpfFreq / sampleRate);
                    
                    if (hpfSlope === 1) {
                        // 6dB/oct (1st order Butterworth high-pass)
                        const n = 1 / (1 + omega);
                        const target = [n, -n, 0, (omega - 1) * n, 0];
                        if (topologyChanged) {
                            context.coeffCurrent = target.slice();
                            context.coeffTarget = target;
                            context.coeffStep = [0, 0, 0, 0, 0];
                            context.coeffRemaining = 0;
                        } else {
                            const frames = Math.max(1, Math.ceil(sampleRate * 0.005));
                            context.coeffTarget = target;
                            context.coeffStep = target.map((value, index) =>
                                (value - context.coeffCurrent[index]) / frames);
                            context.coeffRemaining = frames;
                        }
                        context.firstOrder = true;
                    } else {
                        // 12dB/oct (2nd order Butterworth high-pass)
                        const omega2 = omega * omega;
                        const sqrt2 = Math.SQRT2;
                        const n = 1 / (1 + sqrt2 * omega + omega2);
                        const target = [n, -2 * n, n, 2 * (omega2 - 1) * n,
                            (1 - sqrt2 * omega + omega2) * n];
                        if (topologyChanged) {
                            context.coeffCurrent = target.slice();
                            context.coeffTarget = target;
                            context.coeffStep = [0, 0, 0, 0, 0];
                            context.coeffRemaining = 0;
                        } else {
                            const frames = Math.max(1, Math.ceil(sampleRate * 0.005));
                            context.coeffTarget = target;
                            context.coeffStep = target.map((value, index) =>
                                (value - context.coeffCurrent[index]) / frames);
                            context.coeffRemaining = frames;
                        }
                        context.firstOrder = false;
                    }
                }
            }
            
            const mixRatio = mix * 0.01;
            const biasOffset = Math.tanh(drive * bias);

            // Cache parameters and filter coefficients for this processing block.
            const useHPF = context.useHPF;
            const firstOrder = context.firstOrder;
            const coefficientAt = (index, frame) => context.coeffCurrent[index] +
                context.coeffStep[index] * Math.min(frame, context.coeffRemaining);

            // Process each audio channel.
            for (let ch = 0; ch < channelCount; ch++) {
                const offset = ch * blockSize;
                
                // Retrieve filter state for the current channel.
                const state = context.hpfState[ch];
                let x1 = state.x1, y1 = state.y1, x2 = state.x2, y2 = state.y2;

                // Select the appropriate processing loop based on filter settings.
                if (useHPF) {
                    if (firstOrder) {
                        // Process audio with 1st Order HPF.
                        for (let i = 0; i < blockSize; i++) {
                            const dry = data[offset + i];
                            const b0 = coefficientAt(0, i), b1 = coefficientAt(1, i), a1 = coefficientAt(3, i);
                            const y = b0 * dry + b1 * x1 - a1 * y1;
                            x1 = dry;
                            y1 = (Math.abs(y) < 1.0e-25) ? 0 : y;
                            const wet = shapeSample(ch, y1, sample => Math.tanh(drive * (sample + bias)) - biasOffset);
                            data[offset + i] = delaySample(ch, dry) + wet * mixRatio;
                        }
                    } else {
                        // Process audio with 2nd Order HPF.
                        for (let i = 0; i < blockSize; i++) {
                            const dry = data[offset + i];
                            const b0 = coefficientAt(0, i), b1 = coefficientAt(1, i), b2 = coefficientAt(2, i);
                            const a1 = coefficientAt(3, i), a2 = coefficientAt(4, i);
                            const y = b0 * dry + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
                            x2 = x1;
                            x1 = dry;
                            y2 = y1;
                            y1 = (Math.abs(y) < 1.0e-25) ? 0 : y;
                            const wet = shapeSample(ch, y1, sample => Math.tanh(drive * (sample + bias)) - biasOffset);
                            data[offset + i] = delaySample(ch, dry) + wet * mixRatio;
                        }
                    }
                } else {
                    // Process audio with HPF bypassed.
                    for (let i = 0; i < blockSize; i++) {
                        const dry = data[offset + i];
                        const wet = shapeSample(ch, dry, sample => Math.tanh(drive * (sample + bias)) - biasOffset);
                        data[offset + i] = delaySample(ch, dry) + wet * mixRatio;
                    }
                }
                
                // Update filter state for the next audio block.
                state.x1 = x1;
                state.y1 = y1;
                state.x2 = x2;
                state.y2 = y2;
            }

            if (useHPF && blockSize >= context.coeffRemaining) {
                context.coeffCurrent = context.coeffTarget.slice();
                context.coeffStep.fill(0);
                context.coeffRemaining = 0;
            } else if (useHPF) {
                for (let index = 0; index < context.coeffCurrent.length; index++) {
                    context.coeffCurrent[index] += context.coeffStep[index] * blockSize;
                }
                context.coeffRemaining -= blockSize;
            }
            
            return data;
        `);
    }

    setParameters(params) {
        if (params.os !== undefined) {
            this.os = this.isAllowedEnum(Number(params.os), [1, 2, 4, 8], this.os);
        }
        let graphNeedsUpdate = false;
        
        if (params.hf !== undefined) {
            this.hf = this.parseFiniteNumber(params.hf, 500, 10000, this.hf);
            graphNeedsUpdate = true;
        }
        if (params.hs !== undefined) {
            const value = this.parseFiniteNumber(params.hs, 0, 2, this.hs);
            this.hs = this.isAllowedEnum(value, [0, 1, 2], this.hs);
            graphNeedsUpdate = true;
        }
        if (params.dr !== undefined) {
            this.dr = this.parseFiniteNumber(params.dr, 0, 10, this.dr);
            graphNeedsUpdate = true;
        }
        if (params.bs !== undefined) {
            this.bs = this.parseFiniteNumber(params.bs, -0.3, 0.3, this.bs);
            graphNeedsUpdate = true;
        }
        if (params.mx !== undefined) {
            this.mx = this.parseFiniteNumber(params.mx, 0, 100, this.mx);
        }
        if (params.enabled !== undefined) {
            this.enabled = params.enabled;
        }
        
        this.updateParameters();
        
        if (graphNeedsUpdate) {
            this.updateGraphs();
        }
    }

    setHPFFreq(value) { this.setParameters({ hf: value }); }
    setHPFSlope(value) { this.setParameters({ hs: value }); }
    setDrive(value) { this.setParameters({ dr: value }); }
    setBias(value) { this.setParameters({ bs: value }); }
    setMix(value) { this.setParameters({ mx: value }); }

    getParameters() {
        return {
            type: this.constructor.name,
            hf: this.hf,
            hs: this.hs,
            dr: this.dr,
            bs: this.bs,
            mx: this.mx,
            os: this.os,
            enabled: this.enabled
        };
    }

    updateGraphs() {
        if (this.hpfCanvas) this.drawHPFGraph(this.hpfCanvas);
        if (this.satCanvas) this.drawSaturationGraph(this.satCanvas);
    }

    _getCanvasDpr(canvas) {
        const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
        const cssWidth = canvas.clientWidth || (rect && rect.width) || canvas.width || 1;
        return canvas.width / cssWidth;
    }

    drawHPFGraph(canvas) {
        const ctx = canvas.getContext("2d");
        const width = canvas.width, height = canvas.height;
        const dpr = this._getCanvasDpr(canvas);
        const tickFont = Math.round(12 * dpr);
        const axisFont = Math.round(14 * dpr);
        const bottomTickY = height - 26 * dpr;
        const axisBottomY = height - 4 * dpr;
        const leftLabelX = 40 * dpr;
        const axisLabelX = 12 * dpr;
        const isMobileLayout = typeof document !== 'undefined' && document.body && document.body.classList.contains('layout-mobile');
        const gridLineWidth = (isMobileLayout ? 1 : 0.5) * dpr;
        const curveLineWidth = (isMobileLayout ? 2 : 1) * dpr;
        ctx.clearRect(0, 0, width, height);

        // Draw grid
        ctx.strokeStyle = (window.ThemePalette?.get('graph-grid') ?? '');
        ctx.lineWidth = gridLineWidth;
        // Interior grid values only: 20 Hz / 20 kHz and -60 / +12 dB are the axis bounds.
        // A value that would overlap the previous value on its axis is omitted.
        const tickGap = 4 * dpr;
        ctx.font = `${tickFont}px Arial`;
        let previousRight = -Infinity;
        [50, 100, 200, 500, 1000, 2000, 5000, 10000].forEach(freq => {
            const x = width * (Math.log10(freq) - Math.log10(20)) / (Math.log10(20000) - Math.log10(20));
            ctx.beginPath();
            ctx.moveTo(x, 0);
            ctx.lineTo(x, height);
            ctx.stroke();
            const label = freq >= 1000 ? `${freq / 1000}k` : `${freq}`;
            const halfWidth = ctx.measureText(label).width / 2;
            if (x - halfWidth >= previousRight + tickGap) {
                ctx.fillStyle = (window.ThemePalette?.get('graph-label') ?? '');
                ctx.textAlign = "center";
                ctx.fillText(label, x, bottomTickY);
                previousRight = x + halfWidth;
            }
        });
        let previousY = Infinity;
        [-48, -36, -24, -12, 0].forEach(db => {
            const y = height * (1 - (db + 60) / 72);
            ctx.beginPath();
            ctx.moveTo(0, y);
            ctx.lineTo(width, y);
            // Brighten the 0dB line
            if (db === 0) {
                ctx.strokeStyle = (window.ThemePalette?.get('graph-tone-50') ?? '');
                ctx.lineWidth = curveLineWidth;
            } else {
                ctx.strokeStyle = (window.ThemePalette?.get('graph-grid') ?? '');
                ctx.lineWidth = gridLineWidth;
            }
            ctx.stroke();
            if (previousY - y >= tickFont + tickGap) {
                ctx.fillStyle = (window.ThemePalette?.get('graph-label') ?? '');
                ctx.textAlign = "right";
                ctx.fillText(`${db}`, leftLabelX, y + 3 * dpr);
                previousY = y;
            }
        });
        ctx.fillStyle = (window.ThemePalette?.get('text-primary') ?? '');
        ctx.font = `${axisFont}px Arial`;
        ctx.textAlign = "center";
        ctx.fillText("Frequency (Hz)", width / 2, axisBottomY);
        ctx.save();
        ctx.translate(axisLabelX, height / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.fillText("Level (dB)", 0, 0);
        ctx.restore();

        // Calculate the frequency response
        ctx.beginPath();
        ctx.strokeStyle = (window.ThemePalette?.get('graph-trace') ?? '');
        ctx.lineWidth = curveLineWidth;
        for (let i = 0; i < width; i++) {
            const freq = this._hpfFreqAt(i, width);
            const response = this._hpfResponseDb(freq);
            const y = height * (1 - (response + 60) / 72);
            i === 0 ? ctx.moveTo(i, y) : ctx.lineTo(i, y);
        }
        ctx.stroke();

        const frame = (this._hpfFrame ??= {});
        frame.width = width;
        frame.height = height;
        frame.valid = true;
        this._hpfReadout?.refresh();
    }

    // Frequency (Hz, log scale 20..20000) plotted at canvas x.
    _hpfFreqAt(x, width) {
        return Math.pow(10, Math.log10(20) + (x / width) * (Math.log10(20000) - Math.log10(20)));
    }

    // High-pass filter response in dB at a given frequency.
    _hpfResponseDb(freq) {
        let hpfMag = 1;
        if (this.hs !== 0) {
            const wRatio = freq / this.hf;

            if (this.hs === 1) {
                // 6dB/oct (1st order)
                hpfMag = wRatio / Math.sqrt(1 + wRatio * wRatio);
            } else if (this.hs === 2) {
                // 12dB/oct (2nd order)
                hpfMag = wRatio * wRatio / Math.sqrt(1 + Math.pow(wRatio, 4));
            }
        }
        return 20 * Math.log10(hpfMag);
    }

    // Reads the drawn HPF response curve at canvas pixel x.
    _readHPFGraph(x) {
        const frame = this._hpfFrame;
        if (!frame?.valid) return null;
        const { format } = window.GraphReadout;
        const freq = this._hpfFreqAt(x, frame.width);
        const response = this._hpfResponseDb(freq);
        const y = frame.height * (1 - (response + 60) / 72);
        return {
            cursor: format.frequency(freq),
            rows: [{ label: 'Response', color: (window.ThemePalette?.get('graph-trace') ?? ''), value: format.db(response, { signed: true }), y }]
        };
    }

    drawSaturationGraph(canvas) {
        const ctx = canvas.getContext('2d');
        const width = canvas.width;
        const height = canvas.height;
        const dpr = this._getCanvasDpr(canvas);
        const tickFont = Math.round(12 * dpr);
        const axisFont = Math.round(14 * dpr);
        const axisInset = 12 * dpr;
        const bottomInset = 4 * dpr;
        // Tick values sit one row above the Input title and one column right of the Output title.
        const bottomTickY = height - 22 * dpr;
        const leftLabelX = 40 * dpr;
        const isMobileLayout = typeof document !== 'undefined' && document.body && document.body.classList.contains('layout-mobile');
        ctx.clearRect(0, 0, width, height);
        ctx.strokeStyle = (window.ThemePalette?.get('graph-grid') ?? '');
        ctx.lineWidth = (isMobileLayout ? 1 : 0.5) * dpr;
        // Interior quarter lines only; the axis bounds get no grid line
        for (let i = 1; i < 4; i++) {
            const x = width * i / 4;
            const y = height * i / 4;
            ctx.beginPath();
            ctx.moveTo(x, 0);
            ctx.lineTo(x, height);
            ctx.moveTo(0, y);
            ctx.lineTo(width, y);
            ctx.stroke();
        }
        ctx.fillStyle = (window.ThemePalette?.get('text-primary') ?? '');
        ctx.font = `${axisFont}px Arial`;
        ctx.textAlign = 'center';
        ctx.fillText('Input (FS)', width / 2, height - bottomInset);
        ctx.save();
        ctx.translate(axisInset, height / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.fillText('Output (FS)', 0, 0);
        ctx.restore();
        ctx.fillStyle = (window.ThemePalette?.get('graph-label') ?? '');
        ctx.font = `${tickFont}px Arial`;
        ctx.fillText('-0.5', width * 0.25, bottomTickY);
        ctx.fillText('0', width / 2, bottomTickY);
        ctx.fillText('0.5', width * 0.75, bottomTickY);
        ctx.textAlign = 'right';
        ctx.fillText('0.5', leftLabelX, height * 0.25 + 4 * dpr);
        ctx.fillText('0', leftLabelX, height / 2 + 4 * dpr);
        ctx.fillText('-0.5', leftLabelX, height * 0.75 + 4 * dpr);
        ctx.strokeStyle = (window.ThemePalette?.get('graph-trace') ?? '');
        ctx.lineWidth = (isMobileLayout ? 2 : 1) * dpr;
        ctx.beginPath();
        const mixRatio = this.mx / 100;
        for (let i = 0; i < width; i++) {
            const x = this._satTransferX(i, width);
            const canvasY = this._satTransferY(x, height, mixRatio);
            if (i === 0) {
                ctx.moveTo(i, canvasY);
            } else {
                ctx.lineTo(i, canvasY);
            }
        }
        ctx.stroke();

        const frame = (this._satFrame ??= {});
        frame.width = width;
        frame.height = height;
        frame.mixRatio = mixRatio;
        frame.valid = true;
        this._satReadout?.refresh();
    }

    // Input level plotted at canvas x (the transfer graph spans -1..1 across the full width).
    _satTransferX(x, width) {
        return (x / width) * 2 - 1;
    }

    // Canvas y of the saturation transfer curve's output for an input on the -1..1 axis.
    _satTransferY(x, height, mixRatio = this.mx / 100) {
        const wet = Math.tanh(this.dr * (x + this.bs)) - Math.tanh(this.dr * this.bs);
        const y = ((1 - mixRatio) * x + mixRatio * wet);
        return ((1 - y) / 2) * height;
    }

    // Reads the saturation transfer curve at canvas pixel x.
    _readSatGraph(x) {
        const frame = this._satFrame;
        if (!frame?.valid) return null;
        const { format } = window.GraphReadout;
        const inValue = this._satTransferX(x, frame.width);
        const y = this._satTransferY(inValue, frame.height, frame.mixRatio);
        const outValue = 1 - 2 * y / frame.height;
        return {
            cursor: `in ${format.number(inValue)}`,
            rows: [{ label: 'out', color: (window.ThemePalette?.get('graph-trace') ?? ''), value: format.number(outValue), y }],
            at: { x, y }
        };
    }

    createUI() {
        const container = document.createElement('div');
        container.className = 'exciter-plugin-ui plugin-parameter-ui';
        container.appendChild(this.createSelectControl(
            'Oversampling', [1, 2, 4, 8].map(value => ({ value, label: value + 'x' })),
            this.os, value => this.setParameters({ os: Number(value) }), 'os'
        ));

        // HPF Frequency control
        const freqRow = this.createLogarithmicParameterControl(
            'HPF Freq', 500, 10000, 10, this.hf,
            this.setHPFFreq.bind(this), 'Hz', 'hf'
        );
        container.appendChild(freqRow);

        const slopes = [
            { value: 0, label: 'Off' },
            { value: 1, label: '6dB/oct' },
            { value: 2, label: '12dB/oct' }
        ];
        const slopeRow = this.createSelectControl(
            'HPF Slope',
            slopes,
            this.hs,
            value => this.setHPFSlope(parseInt(value)), 'hs'
        );
        slopeRow.querySelector('select')?.classList.add('slope-select');
        container.appendChild(slopeRow);

        // Drive control
        container.appendChild(this.createParameterControl(
            'Drive', 0, 10, 0.1, this.dr,
            this.setDrive.bind(this), '', 'dr'
        ));

        // Bias control
        container.appendChild(this.createParameterControl(
            'Bias', -0.3, 0.3, 0.01, this.bs,
            this.setBias.bind(this), '', 'bs'
        ));

        // Mix control
        container.appendChild(this.createParameterControl(
            'Mix', 0, 100, 1, this.mx,
            this.setMix.bind(this), '%', 'mx'
        ));

        // Graphs container
        const graphsContainer = document.createElement('div');
        graphsContainer.className = 'graphs-container';
        this.graphDisposers?.forEach(dispose => dispose());
        this.graphDisposers = [];

        // HPF graph
        const { container: hpfGraphContainer, canvas: hpfCanvas, dispose: disposeHPFGraph } = this.createResponsiveGraph({
            maxWidth: 2048,
            maxHeight: 200,
            aspectRatio: '3 / 1',
            mobileAspectRatio: '2 / 1',
            className: 'exciter-hpf-graph',
            onResize: ({ canvas }) => this.drawHPFGraph(canvas)
        });
        hpfCanvas.style.backgroundColor = 'var(--et-graph-bg-deep)';
        this.hpfCanvas = hpfCanvas;
        this.graphDisposers.push(disposeHPFGraph);
        graphsContainer.appendChild(hpfGraphContainer);
        this._hpfReadout = window.GraphReadout?.attach({
            mount: hpfGraphContainer,
            surface: hpfCanvas,
            read: x => this._readHPFGraph(x)
        });

        // Saturation graph
        const { container: satGraphContainer, canvas: satCanvas, dispose: disposeSatGraph } = this.createResponsiveGraph({
            maxWidth: 200,
            aspectRatio: '1 / 1',
            className: 'exciter-saturation-graph',
            onResize: ({ canvas }) => this.drawSaturationGraph(canvas)
        });
        satCanvas.style.backgroundColor = 'var(--et-graph-bg-deep)';
        this.satCanvas = satCanvas;
        this.graphDisposers.push(disposeSatGraph);
        graphsContainer.appendChild(satGraphContainer);
        this._satReadout = window.GraphReadout?.attach({
            mount: satGraphContainer,
            surface: satCanvas,
            read: x => this._readSatGraph(x),
            crosshair: 'xy'
        });

        container.appendChild(graphsContainer);

        // Initial graph draw
        this.updateGraphs();

        return container;
    }

    cleanup() {
        this.graphDisposers?.forEach(dispose => dispose());
        this.graphDisposers = null;
        super.cleanup();
    }
}

window.ExciterPlugin = ExciterPlugin;
