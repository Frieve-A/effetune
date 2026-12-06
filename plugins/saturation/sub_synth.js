class SubSynthPlugin extends PluginBase {
  constructor() {
    super("Sub Synth", "Generates and mixes subharmonic signals for bass enhancement");

    // Default parameters
    this.sl = 100;    // Sub Level (%)
    this.dl = 100;    // Dry Level (%)
    this.slf = 160;   // Sub LPF Frequency (Hz)
    this.sls = -12;   // Sub LPF Slope (dB/oct)
    this.shf = 5;     // Sub HPF Frequency (Hz)
    this.shs = -6;    // Sub HPF Slope (dB/oct)
    this.dhf = 40;    // Dry HPF Frequency (Hz)
    this.dhs = 0;     // Dry HPF Slope (dB/oct)

    this.registerProcessor(`
      if (!parameters.enabled) return data;
      
      const { sl, dl, slf, sls, shf, shs, dhf, dhs, channelCount, blockSize, sampleRate } = parameters;
      const sr = sampleRate;
      
      // Helper to compute stages from slope (in dB/oct)
      function computeStages(slope) {
        const absSlope = Math.abs(slope);
        const n = absSlope / 6;
        return (absSlope === 0) 
            ? { order1: 0, order2: 0 }
            : (n % 2 === 1) 
              ? { order1: 1, order2: (n - 1) / 2 }
              : { order1: 0, order2: n / 2 };
      }
      
      // Compute stage counts for each filter
      const subLpfStages = computeStages(sls);
      const subHpfStages = computeStages(shs);
      const dryHpfStages = computeStages(dhs);
      
      // Preserve channel state across routing changes and reset only chains whose
      // first/second-order topology changed.
      if (!context.filterStates || !context.filterShapes) {
        context.filterStates = { subLpf: [], subHpf: [], dryHpf: [] };
        context.filterShapes = { subLpf: -1, subHpf: -1, dryHpf: -1 };
        context.channelCapacity = 0;
      }

      const channelCapacity = channelCount > context.channelCapacity
        ? channelCount
        : context.channelCapacity;
      const createState = (order) => (order === 1)
        ? { x1: [], y1: [] }
        : { x1: [], x2: [], y1: [], y2: [] };
      const ensureStateCapacity = (state) => {
        while (state.x1.length < channelCapacity) state.x1.push(0);
        while (state.y1.length < channelCapacity) state.y1.push(0);
        if (state.x2) {
          while (state.x2.length < channelCapacity) state.x2.push(0);
          while (state.y2.length < channelCapacity) state.y2.push(0);
        }
      };
      const ensureChain = (key, stages) => {
        const shape = stages.order1 * 16 + stages.order2;
        if (context.filterShapes[key] !== shape) {
          const states = [];
          for (let i = 0; i < stages.order1; i++) states.push(createState(1));
          for (let i = 0; i < stages.order2; i++) states.push(createState(2));
          context.filterStates[key] = states;
          context.filterShapes[key] = shape;
        }
        for (const state of context.filterStates[key]) ensureStateCapacity(state);
      };

      ensureChain('subLpf', subLpfStages);
      ensureChain('subHpf', subHpfStages);
      ensureChain('dryHpf', dryHpfStages);
      context.channelCapacity = channelCapacity;
      
      // Calculate filter coefficients only if needed
      let subLpf1, subLpf2, subHpf1, subHpf2, dryHpf1, dryHpf2;
      
      if (subLpfStages.order1) {
        const c = Math.tan(Math.PI * slf / sr);
        subLpf1 = { b0: c/(1+c), b1: c/(1+c), a1: -((1-c)/(1+c)) };
      }
      if (subLpfStages.order2) {
        const w0 = 2*Math.PI*slf/sr, Q = 1/Math.SQRT2, alpha = Math.sin(w0)/(2*Q);
        const a0 = 1+alpha;
        subLpf2 = {
          b0: ((1-Math.cos(w0))/2)/a0,
          b1: (1-Math.cos(w0))/a0,
          b2: ((1-Math.cos(w0))/2)/a0,
          a1: (-2*Math.cos(w0))/a0,
          a2: (1-alpha)/a0
        };
      }
      
      if (subHpfStages.order1) {
        const c = Math.tan(Math.PI * shf / sr);
        subHpf1 = { b0: 1/(1+c), b1: -1/(1+c), a1: -((1-c)/(1+c)) };
      }
      if (subHpfStages.order2) {
        const w0 = 2*Math.PI*shf/sr, Q = 1/Math.SQRT2, alpha = Math.sin(w0)/(2*Q);
        const a0 = 1+alpha;
        subHpf2 = {
          b0: ((1+Math.cos(w0))/2)/a0,
          b1: (-(1+Math.cos(w0)))/a0,
          b2: ((1+Math.cos(w0))/2)/a0,
          a1: (-2*Math.cos(w0))/a0,
          a2: (1-alpha)/a0
        };
      }
      
      if (dryHpfStages.order1) {
        const c = Math.tan(Math.PI * dhf / sr);
        dryHpf1 = { b0: 1/(1+c), b1: -1/(1+c), a1: -((1-c)/(1+c)) };
      }
      if (dryHpfStages.order2) {
        const w0 = 2*Math.PI*dhf/sr, Q = 1/Math.SQRT2, alpha = Math.sin(w0)/(2*Q);
        const a0 = 1+alpha;
        dryHpf2 = {
          b0: ((1+Math.cos(w0))/2)/a0,
          b1: (-(1+Math.cos(w0)))/a0,
          b2: ((1+Math.cos(w0))/2)/a0,
          a1: (-2*Math.cos(w0))/a0,
          a2: (1-alpha)/a0
        };
      }
      
      const coefficientTargets = [subLpf1 || {}, subLpf2 || {}, subHpf1 || {}, subHpf2 || {},
        dryHpf1 || {}, dryHpf2 || {}];
      const levelTargets = [Math.fround(sl) / 100, Math.fround(dl) / 100];
      const shapeSignature = [sls, shs, dhs].join(':');
      const rampFrames = Math.max(1, Math.ceil(sampleRate * 0.005));
      if (!context.currentSubCoeffs || context.subShapeSignature !== shapeSignature) {
        context.currentSubCoeffs = coefficientTargets.map(coeff => ({ ...coeff }));
        context.targetSubCoeffs = coefficientTargets.map(coeff => ({ ...coeff }));
        context.subCoeffSteps = coefficientTargets.map(() => ({}));
        context.currentSubLevels = levelTargets.slice();
        context.targetSubLevels = levelTargets.slice();
        context.subLevelSteps = [0, 0];
        context.subControlRampRemaining = 0;
        context.subShapeSignature = shapeSignature;
      } else {
        let changed = context.targetSubLevels[0] !== levelTargets[0] ||
          context.targetSubLevels[1] !== levelTargets[1];
        for (let index = 0; index < coefficientTargets.length; index++) {
          for (const key of ['b0', 'b1', 'b2', 'a1', 'a2']) {
            if ((context.targetSubCoeffs[index][key] || 0) !== (coefficientTargets[index][key] || 0)) changed = true;
          }
        }
        if (changed) {
          context.targetSubCoeffs = coefficientTargets.map(coeff => ({ ...coeff }));
          context.targetSubLevels = levelTargets.slice();
          for (let index = 0; index < coefficientTargets.length; index++) {
            const step = context.subCoeffSteps[index];
            for (const key of ['b0', 'b1', 'b2', 'a1', 'a2']) {
              step[key] = ((coefficientTargets[index][key] || 0) -
                (context.currentSubCoeffs[index][key] || 0)) / rampFrames;
            }
          }
          context.subLevelSteps[0] = (levelTargets[0] - context.currentSubLevels[0]) / rampFrames;
          context.subLevelSteps[1] = (levelTargets[1] - context.currentSubLevels[1]) / rampFrames;
          context.subControlRampRemaining = rampFrames;
        }
      }

      // Helper: create a filter chain array from first-order and second-order stages
      function createChain(order1, order2, firstIndex, secondIndex) {
        const chain = [];
        for (let i = 0; i < order1; i++) chain.push({ type: 1, coeffIndex: firstIndex });
        for (let i = 0; i < order2; i++) chain.push({ type: 2, coeffIndex: secondIndex });
        return chain;
      }
      
      const subLpfChain = createChain(subLpfStages.order1, subLpfStages.order2, 0, 1);
      const subHpfChain = createChain(subHpfStages.order1, subHpfStages.order2, 2, 3);
      const dryHpfChain = createChain(dryHpfStages.order1, dryHpfStages.order2, 4, 5);
      
      // Cache filter state arrays for speed
      const subLpfStates = context.filterStates.subLpf;
      const subHpfStates = context.filterStates.subHpf;
      const dryHpfStates = context.filterStates.dryHpf;
      
      // Process a filter chain for one sample on a given channel
      function processChain(chain, states, sample, ch, frame) {
        for (let j = 0; j < chain.length; j++) {
          const stage = chain[j], state = states[j], x = sample;
          const current = context.currentSubCoeffs[stage.coeffIndex];
          const step = context.subCoeffSteps[stage.coeffIndex];
          const position = Math.min(frame + 1, context.subControlRampRemaining);
          const b0 = (current.b0 || 0) + (step.b0 || 0) * position;
          const b1 = (current.b1 || 0) + (step.b1 || 0) * position;
          const a1 = (current.a1 || 0) + (step.a1 || 0) * position;
          if (stage.type === 1) {
            sample = b0 * x + b1 * state.x1[ch] - a1 * state.y1[ch];
            state.x1[ch] = x;
            state.y1[ch] = sample;
          } else { // Second-order
            const b2 = (current.b2 || 0) + (step.b2 || 0) * position;
            const a2 = (current.a2 || 0) + (step.a2 || 0) * position;
            sample = b0 * x + b1 * state.x1[ch] + b2 * state.x2[ch]
                     - a1 * state.y1[ch] - a2 * state.y2[ch];
            state.x2[ch] = state.x1[ch];
            state.x1[ch] = x;
            state.y2[ch] = state.y1[ch];
            state.y1[ch] = sample;
          }
        }
        return sample;
      }
      
      // Process each sample per channel
      for (let ch = 0, offset = 0; ch < channelCount; ch++, offset += blockSize) {
        for (let i = 0; i < blockSize; i++) {
          const idx = offset + i;
          let dry = data[idx];
          let sub = dry >= 0 ? dry : -dry;
          if (subLpfChain.length) sub = processChain(subLpfChain, subLpfStates, sub, ch, i);
          if (subHpfChain.length) sub = processChain(subHpfChain, subHpfStates, sub, ch, i);
          if (dryHpfChain.length) dry = processChain(dryHpfChain, dryHpfStates, dry, ch, i);
          // Mix processed signals with Dry Level and Sub Level gains
          const position = Math.min(i + 1, context.subControlRampRemaining);
          const subLevelGain = context.currentSubLevels[0] + context.subLevelSteps[0] * position;
          const dryLevelGain = context.currentSubLevels[1] + context.subLevelSteps[1] * position;
          data[idx] = (dry * dryLevelGain) + (sub * subLevelGain);
        }
      }

      const advanced = Math.min(blockSize, context.subControlRampRemaining);
      for (let index = 0; index < context.currentSubCoeffs.length; index++) {
        for (const key of ['b0', 'b1', 'b2', 'a1', 'a2']) {
          context.currentSubCoeffs[index][key] = (context.currentSubCoeffs[index][key] || 0) +
            (context.subCoeffSteps[index][key] || 0) * advanced;
        }
      }
      context.currentSubLevels[0] += context.subLevelSteps[0] * advanced;
      context.currentSubLevels[1] += context.subLevelSteps[1] * advanced;
      context.subControlRampRemaining -= advanced;
      if (context.subControlRampRemaining === 0) {
        context.currentSubCoeffs = context.targetSubCoeffs.map(coeff => ({ ...coeff }));
        context.currentSubLevels = context.targetSubLevels.slice();
      }
      
      return data;
    `);
  }

  // Parameter setters with validation
  setSl(value) { this.setParameters({ sl: value }); }
  setDl(value) { this.setParameters({ dl: value }); }  // New setter for Dry Level
  setSlf(value) { this.setParameters({ slf: value }); }
  setSls(value) { this.setParameters({ sls: value }); }
  setShf(value) { this.setParameters({ shf: value }); }
  setShs(value) { this.setParameters({ shs: value }); }
  setDhf(value) { this.setParameters({ dhf: value }); }
  setDhs(value) { this.setParameters({ dhs: value }); }

  getParameters() {
    return {
      type: this.constructor.name,
      enabled: this.enabled,
      sl: this.sl,
      dl: this.dl,  // Include Dry Level parameter
      slf: this.slf,
      sls: this.sls,
      shf: this.shf,
      shs: this.shs,
      dhf: this.dhf,
      dhs: this.dhs
    };
  }

  setParameters(params) {
    if (params.enabled !== undefined) this.enabled = params.enabled;

    // Validate and set Sub Level (sl)
    if (params.sl !== undefined) {
      const value = typeof params.sl === "number" ? params.sl : parseFloat(params.sl);
      if (!isNaN(value)) this.sl = value < 0 ? 0 : (value > 200 ? 200 : value);
    }

    // Validate and set Dry Level (dl)
    if (params.dl !== undefined) {
      const value = typeof params.dl === "number" ? params.dl : parseFloat(params.dl);
      if (!isNaN(value)) this.dl = value < 0 ? 0 : (value > 200 ? 200 : value);
    }

    // Validate and set Sub LPF Frequency (slf)
    if (params.slf !== undefined) {
      const value = typeof params.slf === "number" ? params.slf : parseFloat(params.slf);
      if (!isNaN(value)) this.slf = value < 5 ? 5 : (value > 400 ? 400 : value);
    }

    // Validate and set Sub LPF Slope (sls)
    if (params.sls !== undefined) {
      const value = typeof params.sls === "number" ? params.sls : parseInt(params.sls);
      const allowed = [0, -6, -12, -18, -24];
      if (!isNaN(value) && allowed.includes(value)) this.sls = value;
    }

    // Validate and set Sub HPF Frequency (shf)
    if (params.shf !== undefined) {
      const value = typeof params.shf === "number" ? params.shf : parseFloat(params.shf);
      if (!isNaN(value)) this.shf = value < 5 ? 5 : (value > 400 ? 400 : value);
    }

    // Validate and set Sub HPF Slope (shs)
    if (params.shs !== undefined) {
      const value = typeof params.shs === "number" ? params.shs : parseInt(params.shs);
      const allowed = [0, -6, -12, -18, -24];
      if (!isNaN(value) && allowed.includes(value)) this.shs = value;
    }

    // Validate and set Dry HPF Frequency (dhf)
    if (params.dhf !== undefined) {
      const value = typeof params.dhf === "number" ? params.dhf : parseFloat(params.dhf);
      if (!isNaN(value)) this.dhf = value < 5 ? 5 : (value > 400 ? 400 : value);
    }

    // Validate and set Dry HPF Slope (dhs)
    if (params.dhs !== undefined) {
      const value = typeof params.dhs === "number" ? params.dhs : parseInt(params.dhs);
      const allowed = [0, -6, -12, -18, -24];
      if (!isNaN(value) && allowed.includes(value)) this.dhs = value;
    }

    this.updateParameters();
    this.drawGraph(this.canvas);
  }

  _getCanvasDpr(canvas) {
    const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
    const cssWidth = canvas.clientWidth || (rect && rect.width) || canvas.width || 1;
    return canvas.width / cssWidth;
  }

  createUI() {
    const container = document.createElement("div");
    container.className = "sub-synth-plugin-ui plugin-parameter-ui";
    // Helper to create a slope select box
    const createSlopeSelect = (current, onChange, paramName) => {
      const select = document.createElement("select");
      select.className = "slope-select";
      select.id = `${this.id}-${this.name}-${paramName}-select`;
      select.name = `${this.id}-${this.name}-${paramName}-select`;
      select.autocomplete = "off";
      
      const slopes = [0, -6, -12, -18, -24];
      slopes.forEach(slope => {
        const option = document.createElement("option");
        option.value = slope;
        option.textContent = slope === 0 ? "Off" : `${Math.abs(slope)}dB/oct`;
        option.selected = current === slope;
        select.appendChild(option);
      });
      
      // Use the instance canvas for drawing
      select.addEventListener("change", e => {
        onChange(parseInt(e.target.value));
        if (this.canvas) this.drawGraph(this.canvas);
      });
      return select;
    };

    // Create parameter rows using base helper
    const subLevelRow = this.createParameterControl("Sub Level", 0, 200, 1, this.sl, v => this.setSl(v), '%', 'sl');
    const subLpfRow = this.createLogarithmicParameterControl("Sub LPF", 5, 400, 1, this.slf, v => {
      this.setSlf(v);
      if (this.canvas) this.drawGraph(this.canvas);
    }, 'Hz', 'slf');
    const subLpfSlopeSelect = createSlopeSelect(this.sls, v => this.setSls(v), "sublpfslope");
    subLpfRow.appendChild(subLpfSlopeSelect);

    const subHpfRow = this.createLogarithmicParameterControl("Sub HPF", 5, 400, 1, this.shf, v => {
      this.setShf(v);
      if (this.canvas) this.drawGraph(this.canvas);
    }, 'Hz', 'shf');
    const subHpfSlopeSelect = createSlopeSelect(this.shs, v => this.setShs(v), "subhpfslope");
    subHpfRow.appendChild(subHpfSlopeSelect);

    const dryLevelRow = this.createParameterControl("Dry Level", 0, 200, 1, this.dl, v => this.setDl(v), '%', 'dl');
    const dryHpfRow = this.createLogarithmicParameterControl("Dry HPF", 5, 400, 1, this.dhf, v => {
      this.setDhf(v);
      if (this.canvas) this.drawGraph(this.canvas);
    }, 'Hz', 'dhf');
    const dryHpfSlopeSelect = createSlopeSelect(this.dhs, v => this.setDhs(v), "dryhpfslope");
    dryHpfRow.appendChild(dryHpfSlopeSelect);

    const { container: graphContainer, canvas, dispose } = this.createResponsiveGraph({
      maxWidth: 2048,
      maxHeight: 240,
      aspectRatio: "5 / 2",
      mobileAspectRatio: "2 / 1",
      className: "sub-synth-graph",
      onResize: ({ canvas }) => this.drawGraph(canvas)
    });
    canvas.style.backgroundColor = "var(--et-graph-bg-deep)";
    this.canvas = canvas; // Store canvas reference on instance
    this.graphDispose?.();
    this.graphDispose = dispose;

    container.appendChild(subLevelRow);
    container.appendChild(subLpfRow);
    container.appendChild(subHpfRow);
    container.appendChild(dryLevelRow);
    container.appendChild(dryHpfRow);
    container.appendChild(graphContainer);

    // Restore updateParameters override
    this.updateParameters = () => {
      super.updateParameters();
      if (this.canvas) this.drawGraph(this.canvas);
    };

    // Automation playback and preset recall change the model without touching the
    // DOM, so the parts of the UI this plugin builds by hand are refreshed here.
    // The level and frequency rows are left out: they come from
    // createParameterControl with a modelKey.
    this.registerUIRefresh(() => {
      // Tested per element, so one select being held still lets the others track.
      const heldByUser = el => this.isHeldByUser(el);
      if (!heldByUser(subLpfSlopeSelect)) subLpfSlopeSelect.value = this.sls;
      if (!heldByUser(subHpfSlopeSelect)) subHpfSlopeSelect.value = this.shs;
      if (!heldByUser(dryHpfSlopeSelect)) dryHpfSlopeSelect.value = this.dhs;
    });

    this.drawGraph(canvas); // Initial draw
    this._graphReadout = window.GraphReadout?.attach({
      mount: graphContainer,
      surface: canvas,
      read: x => this._readGraph(x)
    });
    return container;
  }

  drawGraph(canvas) {
    if (!canvas) return;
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
    ctx.clearRect(0, 0, width, height);

    // Draw grid
    ctx.strokeStyle = (window.ThemePalette?.get('graph-grid') ?? '');
    ctx.lineWidth = (isMobileLayout ? 1 : 0.5) * dpr;
    // Interior grid values only: 5 Hz and -30 dB are the axis bounds. A value that does
    // not fit inside the canvas, or that would overlap the previous value, is omitted.
    ctx.font = `${tickFont}px Arial`;
    // Starting one gap left of the canvas makes the overlap test also keep the first value inside it.
    let previousRight = -4 * dpr;
    [10, 20, 50, 100, 200, 500].forEach(freq => {
      const x = width * (Math.log10(freq) - Math.log10(5)) / (Math.log10(1000) - Math.log10(5));
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
      const label = `${freq}`;
      const halfWidth = ctx.measureText(label).width / 2;
      if (x - halfWidth >= previousRight + 4 * dpr && x + halfWidth <= width) {
        ctx.fillStyle = (window.ThemePalette?.get('graph-label') ?? '');
        ctx.textAlign = "center";
        ctx.fillText(label, x, bottomTickY);
        previousRight = x + halfWidth;
      }
    });
    const dBs = [-24, -18, -12, -6, 0];
    dBs.forEach(db => {
      const y = height * (1 - (db + 30) / 36);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
      ctx.fillStyle = (window.ThemePalette?.get('graph-label') ?? '');
      ctx.font = `${tickFont}px Arial`;
      ctx.textAlign = "right";
      ctx.fillText(`${db}`, leftLabelX, y + 3 * dpr);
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

    // Helper to compute stages (same as in processor)
    function computeStages(slope) {
      const absSlope = Math.abs(slope);
      const n = absSlope / 6;
      return (absSlope === 0)
        ? { order1: 0, order2: 0 }
        : (n % 2 === 1)
          ? { order1: 1, order2: (n - 1) / 2 }
          : { order1: 0, order2: n / 2 };
    }

    // Draw dry signal response (white)
    const dryColor = (window.ThemePalette?.get('text-primary') ?? '');
    const subColor = (window.ThemePalette?.get('graph-trace') ?? '');
    const dryResponse = new Float64Array(width);
    const subResponse = new Float64Array(width);
    ctx.beginPath();
    ctx.strokeStyle = dryColor;
    ctx.lineWidth = (isMobileLayout ? 2 : 1) * dpr;
    const dryHpfStages = computeStages(this.dhs);
    for (let i = 0; i < width; i++) {
      const response = this._dryResponseDb(this._graphFrequencyAt(i, width), dryHpfStages);
      dryResponse[i] = response;
      const y = height * (1 - (response + 30) / 36);
      i === 0 ? ctx.moveTo(i, y) : ctx.lineTo(i, y);
    }
    ctx.stroke();

    // Draw sub signal response (green)
    ctx.beginPath();
    ctx.strokeStyle = subColor;
    ctx.lineWidth = (isMobileLayout ? 2 : 1) * dpr;
    const subLpfStages = computeStages(this.sls);
    const subHpfStages = computeStages(this.shs);
    for (let i = 0; i < width; i++) {
      const response = this._subResponseDb(this._graphFrequencyAt(i, width), subLpfStages, subHpfStages);
      subResponse[i] = response;
      const y = height * (1 - (response + 30) / 36);
      i === 0 ? ctx.moveTo(i, y) : ctx.lineTo(i, y);
    }
    ctx.stroke();

    const frame = (this._readoutFrame ??= {});
    frame.valid = true;
    frame.width = width;
    frame.rows = [
      { label: 'Dry', color: dryColor, values: dryResponse },
      { label: 'Sub', color: subColor, values: subResponse }
    ];
    frame.toY = db => height * (1 - (db + 30) / 36);
    this._graphReadout?.refresh();
  }

  // Log-frequency axis of the response curves: 5 Hz at x = 0 to 1 kHz at x = width (canvas px).
  _graphFrequencyAt(x, width) {
    return Math.pow(10, Math.log10(5) + (x / width) * (Math.log10(1000) - Math.log10(5)));
  }

  // Dry curve magnitude; the dry level control also scales it, matching the DSP.
  _dryResponseDb(freq, dryHpfStages) {
    let mag = this.dl / 100;
    if (this.dhs !== 0) {
      const wRatio = freq / this.dhf;
      if (dryHpfStages.order1) {
        mag *= (wRatio / Math.sqrt(1 + wRatio * wRatio));
      }
      if (dryHpfStages.order2) {
        const secondOrder = (wRatio * wRatio) / Math.sqrt(1 + 2 * wRatio * wRatio + Math.pow(wRatio, 4));
        mag *= Math.pow(secondOrder, dryHpfStages.order2);
      }
    }
    return 20 * Math.log10(mag);
  }

  // Sub curve magnitude.
  _subResponseDb(freq, subLpfStages, subHpfStages) {
    let mag = this.sl / 100;
    if (this.sls !== 0) {
      const wRatio = freq / this.slf;
      if (subLpfStages.order1) {
        mag *= (1 / Math.sqrt(1 + wRatio * wRatio));
      }
      if (subLpfStages.order2) {
        const secondOrder = 1 / Math.sqrt(1 + 2 * wRatio * wRatio + Math.pow(wRatio, 4));
        mag *= Math.pow(secondOrder, subLpfStages.order2);
      }
    }
    if (this.shs !== 0) {
      const wRatio = freq / this.shf;
      if (subHpfStages.order1) {
        mag *= (wRatio / Math.sqrt(1 + wRatio * wRatio));
      }
      if (subHpfStages.order2) {
        const secondOrder = (wRatio * wRatio) / Math.sqrt(1 + 2 * wRatio * wRatio + Math.pow(wRatio, 4));
        mag *= Math.pow(secondOrder, subHpfStages.order2);
      }
    }
    return 20 * Math.log10(mag);
  }

  // Reads the drawn Dry/Sub curves at canvas pixel x (drawGraph plots in canvas px).
  _readGraph(x) {
    const frame = this._readoutFrame;
    if (!frame?.valid) return null;
    const { format, columnValueAt } = window.GraphReadout;
    const rows = [];
    for (const { label, color, values } of frame.rows) {
      let db = columnValueAt(values, x);
      if (db === null) {
        // columnValueAt returns null both when x is outside the column range and when the
        // column's own value there is non-finite (e.g. -Infinity for a silent Dry/Sub curve).
        // Distinguish by reading the raw column value: out-of-range indexing yields undefined.
        const raw = values[Math.round(x)];
        if (raw === undefined) continue;
        db = raw;
      }
      rows.push({ label, color, value: format.db(db, { signed: true }), y: frame.toY(db) });
    }
    if (!rows.length) return null;
    return { cursor: format.frequency(this._graphFrequencyAt(x, frame.width)), rows };
  }

  cleanup() {
    this.graphDispose?.();
    this.graphDispose = null;
    super.cleanup();
  }
}

window.SubSynthPlugin = SubSynthPlugin;
