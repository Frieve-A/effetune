// Target adjust bands: flat keys ea/ta/fa/ga/qa + band index (enabled, type, frequency, gain, Q).
const HEADPHONE_EQ_ADJUST_FREQUENCIES = Object.freeze([100, 316, 1000, 3160, 10000]);
const HEADPHONE_EQ_ADJUST_TYPES = Object.freeze(['pk', 'ls', 'hs']);
const HEADPHONE_EQ_RANGES = Object.freeze({
  ca: [-100, 100], uf: [1000, 20000], mb: [0, 18], sm: [0.02, 1],
  ...Object.fromEntries(HEADPHONE_EQ_ADJUST_FREQUENCIES.flatMap((_, band) => [
    ['fa' + band, [20, 20000]], ['ga' + band, [-20, 20]]
  ]))
});
// Storage grid of the loaded curves (mr/mt): createLogFrequencyGrid(20, 20000, 1/24) of
// js/utils/measurement-dsp/smoothing.js, which this classic script cannot import.
const HEADPHONE_EQ_GRID = Object.freeze((() => {
  const octaves = Math.log2(20000 / 20);
  const steps = Math.ceil(octaves * 24);
  return Array.from({ length: steps + 1 }, (_, index) => 20 * 2 ** (index / steps * octaves));
})());
const HEADPHONE_EQ_GRID_LOG = Object.freeze(HEADPHONE_EQ_GRID.map(Math.log10));
const HEADPHONE_EQ_REFERENCE_POINTS = HEADPHONE_EQ_GRID.flatMap((f, i) => f >= 500 && f <= 2000 ? [i] : []);
const HEADPHONE_EQ_SELECTION = Symbol('Headphone EQ selection');
const HEADPHONE_EQ_LOG_MIN = Math.log10(20);
const HEADPHONE_EQ_LOG_SPAN = 3;
// Interior ticks only; 20 Hz and 20 kHz are the axis bounds on the canvas edges.
const HEADPHONE_EQ_FREQ_TICKS = Object.freeze([50, 100, 200, 500, 1000, 2000, 5000, 10000]);
// Fixed ±20 dB level axis with 6 dB grid lines, as the Room EQ response graph.
const HEADPHONE_EQ_DB_LIMIT = 20;
const HEADPHONE_EQ_DB_TICKS = Object.freeze([-18, -12, -6, 0, 6, 12, 18]);
const HEADPHONE_EQ_NO_MEASUREMENT = 'Load a headphone measurement to start.';
const HEADPHONE_EQ_NO_TARGET = 'Load a target curve to apply the correction.';
const HEADPHONE_EQ_AUTOEQ_RESULTS = 'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results';
const HEADPHONE_EQ_RAW_RESULT = /^https:\/\/raw\.githubusercontent\.com\/jaakkopasanen\/AutoEq\/(?:refs\/(?:heads|tags)\/)?[^/?#]+\/results\/([^?#]+)/i;
// AutoEQ results from this source publish only EQ settings (a GraphicEQ file), no measurement.
const HEADPHONE_EQ_EQ_ONLY_SOURCE = 'crinacle';
const HEADPHONE_EQ_ZERO_2_MODELS = ['7Hz x Crinacle Zero 2', '7Hz Salnotes Zero 2'];
const HEADPHONE_EQ_ZERO_2_ALIASES = [
  ...HEADPHONE_EQ_ZERO_2_MODELS, 'Zero 2', '7Hz x Crinacle Salnotes Zero:2',
  '7Hz Salnotes x Crinacle Zero 2', '7Hz Crinacle Zero 2', '7Hz Zero 2'
];
const HEADPHONE_EQ_ESTIMATED = 'The measurement is estimated from published EQ settings.';
const HEADPHONE_EQ_LIST_LOADING = 'Loading the headphone list…';
const HEADPHONE_EQ_LIST_ERROR = 'The headphone list could not be downloaded. ' +
  'Try searching again, paste a measurement URL, or load a file.';

class HeadphoneEQPlugin extends FirAssetEqPlugin {
  static executionCapabilities = Object.freeze({
    requiresWasm: true,
    supportedSampleRates: Object.freeze([44100, 48000, 88200, 96000, 176400, 192000])
  });

  static FIR_MESSAGES = {
    name: 'Headphone EQ',
    designing: 'Designing correction filter…',
    designFailed: 'The correction filter could not be designed. Try fewer taps or load the measurement again.',
    prepareFailed: 'The correction filter could not be prepared. Try fewer taps or a higher latency.',
    ready: 'Correction filter is ready.',
    warning: 'The correction may be inaccurate. Increase Taps or Smoothing.'
  };

  // Log-frequency linear interpolation of sorted [frequency, value] points at the given
  // frequencies; outside the points the edge values hold.
  static _interpolateLog(points, frequencies) {
    const result = new Array(frequencies.length);
    let upper = 1;
    for (let index = 0; index < frequencies.length; index += 1) {
      const frequency = frequencies[index];
      if (frequency <= points[0][0]) {
        result[index] = points[0][1];
        continue;
      }
      if (frequency >= points[points.length - 1][0]) {
        result[index] = points[points.length - 1][1];
        continue;
      }
      while (points[upper][0] < frequency) upper += 1;
      const [f0, v0] = points[upper - 1];
      const [f1, v1] = points[upper];
      const ratio = Math.log(frequency / f0) / Math.log(f1 / f0);
      result[index] = v0 + (v1 - v0) * ratio;
    }
    return result;
  }

  // Reads an AutoEq CSV (header with frequency/raw/target columns), a GraphicEQ correction,
  // or a headerless "frequency level" text into the storage grid. In 'target' mode the target
  // column wins over raw. estimated marks a measurement inferred from a GraphicEQ correction.
  // Throws when the file holds no usable response.
  static parseResponseFile(text, mode = 'measurement') {
    const lines = String(text).replace(/^﻿/, '').split(/\r?\n/);
    const split = line => line.trim().split(/\s*[,;\t]\s*|\s+/);
    const number = value => (value === undefined || value === '' ? NaN : Number(value));
    const first = lines.findIndex(line => line.trim() !== '');
    if (first < 0) throw new Error('The file is empty.');
    const header = split(lines[first]).map(name => name.toLowerCase());
    const finish = pairs => {
      const points = pairs
        .filter(([frequency, value]) => frequency > 0 && Number.isFinite(frequency) && Number.isFinite(value))
        .sort((a, b) => a[0] - b[0])
        .filter((point, index, sorted) => index === 0 || point[0] !== sorted[index - 1][0]);
      if (points.length < 2) throw new Error('Fewer than two valid points.');
      if (points[points.length - 1][0] / points[0][0] < 2) throw new Error('The points span less than one octave.');
      return HeadphoneEQPlugin._interpolateLog(points, HEADPHONE_EQ_GRID)
        .map(value => Math.round(value * 10) / 10 + 0);
    };
    // A GraphicEQ line ("GraphicEQ: f g; f g; ...") is a correction toward the target it was
    // made for. Its inverse stands in for the measurement relative to that target, which is
    // then the 0 dB line, so measurement minus target is the inverse correction.
    const graphicEq = /^graphiceq:(.*)$/i.exec(lines[first].trim());
    if (graphicEq) {
      if (mode === 'target') throw new Error('A GraphicEQ file holds a correction, not a target.');
      const response = finish(graphicEq[1].split(';').map(pair => {
        const [frequency, gain] = split(pair).map(number);
        return [frequency, -gain];
      }));
      return { response, target: response.map(() => 0), estimated: true };
    }
    const rows = (header.includes('frequency') ? lines.slice(first + 1) : lines)
      .filter(line => line.trim() !== '')
      .map(split);
    if (!header.includes('frequency')) {
      return { response: finish(rows.map(cells => [number(cells[0]), number(cells[1])])), target: null };
    }
    const column = name => header.indexOf(name);
    const read = index => finish(rows.map(cells => [number(cells[column('frequency')]), number(cells[index])]));
    if (mode === 'target') {
      const index = column('target') >= 0 ? column('target') : column('raw');
      if (index < 0) throw new Error('No target or raw column.');
      return { response: read(index), target: null };
    }
    if (column('raw') < 0) throw new Error('No raw column.');
    return { response: read(column('raw')), target: column('target') >= 0 ? read(column('target')) : null };
  }

  // The index publishes an optional rig after " on "; the path only supplies the form.
  static parseAutoEqIndex(text) {
    const entries = new Map();
    const labels = new Map();
    for (const line of String(text).split(/\r?\n/)) {
      const value = line.trim();
      if (!value.startsWith('- [')) continue;
      const linkStart = value.indexOf('](./');
      const linkEnd = value.lastIndexOf(') by ');
      if (linkStart <= 3 || linkEnd <= linkStart + 4) continue;
      const model = value.slice(3, linkStart);
      const path = value.slice(linkStart + 4, linkEnd);
      const byline = value.slice(linkEnd + 5);
      const rigStart = byline.indexOf(' on ');
      const source = rigStart < 0 ? byline : byline.slice(0, rigStart);
      if (!source) continue;
      const rig = rigStart < 0 ? '' : byline.slice(rigStart + 4);
      const url = `${HEADPHONE_EQ_AUTOEQ_RESULTS}/${path}/${HeadphoneEQPlugin._autoEqFile(source, encodeURIComponent(model))}`;
      const key = HeadphoneEQPlugin.autoEqKey(url);
      if (!key || entries.has(key)) continue;
      const estimated = source === HEADPHONE_EQ_EQ_ONLY_SOURCE;
      const label = `${model} — ${source} · ${rig || 'Rig not listed'} · ${estimated ? 'Estimated from EQ' : 'Measured'}`;
      const form = /(?:^|%20)(in-ear|over-ear|on-ear)$/.exec(path.split('/').at(-2))?.[1] ?? '';
      labels.set(label, (labels.get(label) ?? 0) + 1);
      entries.set(key, {
        key, model, source, rig, form, estimated, label, url,
        searchName: HeadphoneEQPlugin._compactModel(model), name: `${model} (${source})`
      });
    }
    return [...entries.values()].map(entry => labels.get(entry.label) > 1 && entry.form
      ? { ...entry, label: `${entry.label} · ${entry.form}` }
      : entry);
  }

  static _compactModel(value) {
    return value.normalize('NFKC').toLowerCase().replace(/[\s:\p{Dash_Punctuation}]/gu, '');
  }

  static _findAutoEqEntries(entries, query) {
    const key = HeadphoneEQPlugin._compactModel(query);
    if (!key) return [];
    if (HEADPHONE_EQ_ZERO_2_ALIASES.some(alias => HeadphoneEQPlugin._compactModel(alias) === key)) {
      return entries.filter(entry => HEADPHONE_EQ_ZERO_2_MODELS.includes(entry.model));
    }
    const exact = entries.filter(entry => entry.searchName === key);
    return exact.length ? exact : entries.filter(entry => entry.searchName.includes(key));
  }

  // The file an AutoEQ result folder of the given source loads, for a URL-encoded model name.
  static _autoEqFile(source, model) {
    return source === HEADPHONE_EQ_EQ_ONLY_SOURCE ? `${model}%20GraphicEQ.txt` : `${model}.csv`;
  }

  // GitHub file and folder pages, and the Raw button on an AutoEq result, open the distributed file.
  static toRawUrl(url) {
    const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(blob|tree|raw)\/([^?#]+)(?:[?#].*)?$/.exec(url);
    if (!match) return url;
    const [, owner, repo, kind] = match;
    const path = match[4].replace(/\/+$/, '');
    const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${path}`;
    if (kind === 'raw') return HEADPHONE_EQ_RAW_RESULT.test(raw) ? raw : url;
    if (kind === 'blob') return raw;
    const source = /\/results\/([^/]+)\//.exec(path)?.[1];
    return `${raw}/${HeadphoneEQPlugin._autoEqFile(source, path.split('/').pop())}`;
  }

  // The AutoEQ index, downloaded once per page on first use and shared by every instance;
  // a failed download is retried on the next request.
  static _autoEqIndex = null;
  static _autoEqIndexRequest = null;

  static _loadAutoEqIndex() {
    if (HeadphoneEQPlugin._autoEqIndex) return Promise.resolve(HeadphoneEQPlugin._autoEqIndex);
    HeadphoneEQPlugin._autoEqIndexRequest ??= fetch(`${HEADPHONE_EQ_AUTOEQ_RESULTS}/INDEX.md`)
      .then(response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      })
      .then(text => {
        const entries = HeadphoneEQPlugin.parseAutoEqIndex(text);
        if (!entries.length) throw new Error('The index lists no headphones.');
        HeadphoneEQPlugin._autoEqIndex = entries;
        return entries;
      })
      .finally(() => {
        HeadphoneEQPlugin._autoEqIndexRequest = null;
      });
    return HeadphoneEQPlugin._autoEqIndexRequest;
  }

  static _autoEqResultLabel(key) {
    if (!key) return null;
    const indexed = HeadphoneEQPlugin._autoEqIndex?.find(entry => entry.key === key);
    if (indexed) return indexed.label;
    // The published folder distinguishes results even when the index is unavailable.
    const parts = key.split('/');
    if (parts.length !== 4 || parts.some(part => !part)) return null;
    const [source, form, model] = parts.map(decodeURIComponent);
    return `${model} — ${source} · ${form}`;
  }

  constructor() {
    super('Headphone EQ', 'FIR headphone correction toward a target curve');
    this.ca = 100;
    this.uf = 10000;
    this.mb = 6;
    this.sm = 0.17;
    this.ah = true;
    HEADPHONE_EQ_ADJUST_FREQUENCIES.forEach((frequency, band) => {
      this['ea' + band] = true;
      this['ta' + band] = 'pk';
      this['fa' + band] = frequency;
      this['ga' + band] = 0;
      this['qa' + band] = 1;
    });
    this.mr = [];
    this.mt = [];
    this.mn = '';
    this.tn = '';
    // The measurement is estimated from a GraphicEQ correction over its 0 dB target.
    this.me = false;
    this.parameterRows = {};
    this._statusMessage = HEADPHONE_EQ_NO_MEASUREMENT;
    this._statusState = 'ready';
    this.selectedMeasurements = Object.freeze([]);
    this._measurementRequests = new Map();
    this._targetRequests = new Map();
    this._requestNumber = 0;
    this._selectionNotice = '';
    this.offlineDspAssetErrorMessageKey = 'headphoneEq.error.design';
    this.registerProcessor('return data;');
  }

  getParameters(options = {}) {
    const parameters = super.getParameters(options);
    for (const key of ['ca', 'uf', 'mb', 'sm', 'ah']) parameters[key] = this[key];
    HEADPHONE_EQ_ADJUST_FREQUENCIES.forEach((_, band) => {
      for (const key of ['ea', 'ta', 'fa', 'ga', 'qa']) parameters[key + band] = this[key + band];
    });
    parameters.mr = this.mr.slice();
    parameters.mt = this.mt.slice();
    parameters.mn = this.mn;
    parameters.tn = this.tn;
    parameters.me = this.me;
    return parameters;
  }

  // Empty curves and names and a measured (not estimated) origin are left out, as Room EQ
  // does with its measurement keys.
  getSerializableParameters() {
    const serialized = super.getSerializableParameters();
    for (const key of ['mr', 'mt', 'mn', 'tn']) {
      if (!serialized[key].length) delete serialized[key];
    }
    if (!serialized.me) delete serialized.me;
    if (this.selectedMeasurements.length === 1) {
      const [{ key, label }] = this.selectedMeasurements;
      serialized.selectedMeasurements = [{ key, label }];
    } else if (this.selectedMeasurements.length > 1) {
      serialized.selectedMeasurements = this.selectedMeasurements;
    }
    return serialized;
  }

  static _validCurve(curve) {
    if (!Array.isArray(curve) || curve.length !== HEADPHONE_EQ_GRID.length) return false;
    for (const value of curve) if (!Number.isFinite(value)) return false;
    return true;
  }

  static _savedRow({ key, label, mr, mt, mn, tn, me }) {
    if (typeof key !== 'string' || !key || typeof label !== 'string' || !label ||
        !HeadphoneEQPlugin._validCurve(mr) || !Array.isArray(mt) ||
        (mt.length && !HeadphoneEQPlugin._validCurve(mt)) ||
        typeof mn !== 'string' || typeof tn !== 'string' || typeof me !== 'boolean') return null;
    return Object.freeze({ key, label, mr: Object.freeze(mr.slice()), mt: Object.freeze(mt.slice()), mn, tn, me });
  }

  setSerializedParameters(params = {}) {
    this._cancelLoads();
    this._selectionNotice = '';
    const { selectedMeasurements: saved, ...parameters } = params;
    const legacyFields = { mt: [], mn: '', tn: '', me: false, ...parameters };
    let rows = [];
    if (Array.isArray(saved) && saved.length) {
      rows = saved.map(row => row && HeadphoneEQPlugin._savedRow(saved.length === 1
        ? { ...legacyFields, key: row.key, label: row.label } : row));
    }
    if (saved !== undefined && (!rows.length || !Array.from(rows).every(Boolean) ||
        new Set(rows.map(row => row.key)).size !== rows.length)) {
      rows = [];
      this._selectionNotice = 'The saved measurement list could not be restored.';
    }
    if (!rows.length) {
      const legacy = HeadphoneEQPlugin._savedRow({ ...legacyFields, key: 'preset', label: 'From preset' });
      if (legacy) rows = [legacy];
    }
    const targetOnly = !parameters.mr?.length && HeadphoneEQPlugin._validCurve(parameters.mt);
    super.setSerializedParameters({ ...parameters, [HEADPHONE_EQ_SELECTION]: rows,
      mt: targetOnly ? parameters.mt : [], tn: targetOnly ? parameters.tn : '' });
  }

  resetToDefaults(defaultParameters) {
    this.setSerializedParameters(defaultParameters);
  }

  // Single rows use the original measurement and target verbatim. Multiple rows contribute
  // equal weight after subtracting each result's own mean deviation in the reference band.
  _setSelection(rows, target, targetName) {
    this.selectedMeasurements = Object.freeze(rows);
    let mr = [], mt = [], mn = '', tn = '', me = false;
    if (rows.length === 1) {
      ({ mr, mt, mn, tn, me } = rows[0]);
    } else if (rows.length > 1 && rows.every(row => row.mt.length)) {
      mn = `${rows.length} selected responses`;
      tn = 'Relative target';
      mr = HEADPHONE_EQ_GRID.map(() => 0);
      mt = HEADPHONE_EQ_GRID.map(() => 0);
      for (const row of [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
        const deviation = row.mr.map((value, i) => value - row.mt[i]);
        const mean = HEADPHONE_EQ_REFERENCE_POINTS.reduce((sum, i) => sum + deviation[i], 0) /
          HEADPHONE_EQ_REFERENCE_POINTS.length;
        for (let i = 0; i < mr.length; i++) mr[i] += deviation[i] - mean;
      }
      mr = mr.map(value => value / rows.length);
    } else if (!rows.length && HeadphoneEQPlugin._validCurve(target)) {
      mt = Object.freeze(target.slice());
      tn = typeof targetName === 'string' ? targetName : '';
    }
    Object.assign(this, { mr, mt, mn, tn, me });
    this._refreshSelectionUI?.();
  }

  _setDesignParameters(params) {
    for (const [key, [min, max]] of Object.entries(HEADPHONE_EQ_RANGES)) {
      if (params[key] !== undefined) this[key] = this.parseFiniteNumber(params[key], min, max, this[key]);
    }
    if (params.ah !== undefined) this.ah = Boolean(params.ah);
    HEADPHONE_EQ_ADJUST_FREQUENCIES.forEach((_, band) => {
      if (params['ea' + band] !== undefined) this['ea' + band] = Boolean(params['ea' + band]);
      const type = this['ta' + band] =
        this.isAllowedEnum(params['ta' + band], HEADPHONE_EQ_ADJUST_TYPES, this['ta' + band]);
      // Shelves cap Q at 2, as the editor does; a type change re-clamps it.
      this['qa' + band] = this.parseFiniteNumber(
        params['qa' + band] ?? this['qa' + band], 0.1, type === 'pk' ? 10 : 2, this['qa' + band]);
    });
    if (params[HEADPHONE_EQ_SELECTION]) {
      this._setSelection(params[HEADPHONE_EQ_SELECTION], params.mt, params.tn);
    } else if (['mr', 'mt', 'mn', 'tn', 'me'].some(key => params[key] !== undefined)) {
      // Direct parameter clients still use the original curve fields. Ignore invalid curves
      // and preserve the breakdown when a client resends the same effective parameters.
      const fields = {};
      for (const key of ['mr', 'mt']) {
        const curve = params[key];
        fields[key] = Array.isArray(curve) && (!curve.length || HeadphoneEQPlugin._validCurve(curve)) &&
          (curve.length !== this[key].length || curve.some((v, i) => v !== this[key][i])) ? curve : this[key];
      }
      fields.mn = typeof params.mn === 'string' ? params.mn : this.mn;
      fields.tn = typeof params.tn === 'string' ? params.tn : this.tn;
      fields.me = params.me === undefined ? this.me : Boolean(params.me);
      if (Object.keys(fields).some(key => fields[key] !== this[key])) {
        const row = HeadphoneEQPlugin._savedRow({ ...fields, key: 'preset', label: 'From preset' });
        this._setSelection(row ? [row] : [], fields.mt, fields.tn);
      }
    }
  }

  _adjustBands() {
    return HEADPHONE_EQ_ADJUST_FREQUENCIES.map((_, band) => ({
      enabled: this['ea' + band],
      type: this['ta' + band],
      frequency: this['fa' + band],
      gain: this['ga' + band],
      q: this['qa' + band]
    }));
  }

  _hasCorrection() {
    return this.mr.length > 0 && this.mt.length > 0;
  }

  // The design input, including the measurement-minus-target response (null until both
  // curves are loaded, which designs a pass-through filter).
  _designConfig(sampleRate = this._sampleRate) {
    return {
      phase: this.pm,
      taps: this.tp,
      sampleRate,
      lowFrequency: 20,
      highFrequency: this.uf,
      maxBoostDb: this.mb,
      correctionAmount: this.ca / 100,
      smoothing: this.sm,
      limitPeakGain: this.ah,
      eqBands: this._adjustBands(),
      response: this._hasCorrection()
        ? HEADPHONE_EQ_GRID.map((frequency, index) => [frequency, this.mr[index] - this.mt[index]])
        : null
    };
  }

  // The result keeps the response it was designed for, so the graph can tell whether its
  // preview still matches the loaded curves.
  async _design(designer, { response, ...config }) {
    const result = await designer.design(config, [response
      ? { measurement: { id: 'headphone-eq', averageFrequencyResponse: response } }
      : null]);
    return Object.assign(result, { response });
  }

  _loadDesignerModule() {
    return import('../../js/room-eq/designer.js');
  }

  _createDesigner(runtime) {
    return runtime.createRoomEqDesigner();
  }

  _readyStatus() {
    const count = this.selectedMeasurements.length;
    if (count > 1) {
      const waiting = this.selectedMeasurements.filter(row => !row.mt.length).length;
      if (waiting) {
        const needed = waiting === 1 ? '1 measurement needs a target curve' : `${waiting} measurements need target curves`;
        return [`${count} selected. ${needed} before correction can start.`, 'ready'];
      }
      const estimated = this.selectedMeasurements.filter(row => row.me).length;
      const summary = `Using ${count} results (${count - estimated} measured, ${estimated} estimated from EQ).`;
      const [message, state] = super._readyStatus();
      if (state === 'warning') return [`${summary} ${message}`, state];
      const headroom = this._lastDesign?.previews?.[0]?.headroomDb ?? 0;
      return [summary + this._headroomStatus(headroom), 'ready'];
    }
    if (!this.mr.length) return [HEADPHONE_EQ_NO_MEASUREMENT, 'ready'];
    if (!this.mt.length) return [HEADPHONE_EQ_NO_TARGET, 'ready'];
    const status = super._readyStatus();
    const estimated = this.me ? ` ${HEADPHONE_EQ_ESTIMATED}` : '';
    if (status[1] === 'warning') return [status[0] + estimated, 'warning'];
    const headroom = this._lastDesign?.previews?.[0]?.headroomDb ?? 0;
    return [`Correction for ${this.mn} toward ${this.tn} is ready.${this._headroomStatus(headroom)}${estimated}`, 'ready'];
  }

  _headroomStatus(headroom) {
    return this.ah && headroom <= -0.05 ? ` Headroom: ${headroom.toFixed(1)} dB.` : '';
  }

  updateResponse() {
    this.drawGraph();
  }

  // Show waiting and empty selections immediately. Once a correction is staged, follow the
  // current selection and names even if the design input stayed the same.
  _syncParameterUI() {
    if (!this._hasCorrection() || (this._designStaged && !this._designPending)) this._setStatus(...this._readyStatus());
    this.syncControlStates();
    this.drawGraph();
  }

  // Index aliases, GitHub pages and raw links all identify the same distributed file.
  static autoEqKey(url) {
    const path = HeadphoneEQPlugin.toRawUrl(url);
    const match = HEADPHONE_EQ_RAW_RESULT.exec(path);
    if (!match) return null;
    try {
      return match[1].split('/').map(part => encodeURIComponent(decodeURIComponent(part))).join('/');
    } catch {
      return null;
    }
  }

  static async _hashText(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  _cancelLoads() {
    this._measurementRequests.clear();
    this._targetRequests.clear();
    this._preloadClaim = null;
  }

  _cancelReplacement() {
    this._selectionNotice = '';
    for (const [key, request] of this._measurementRequests) {
      if (request.action === 'replace' && request.state === 'loading') this._cancelMeasurementRequest(key);
    }
  }

  _reservePreload(request) {
    if (this._preloadClaim) {
      if (request) this._preloadClaim.candidates.set(request, null);
    } else if (!this.selectedMeasurements.length && (this.mt.length || this._targetRequests.has(null))) {
      const candidates = new Map();
      for (const loading of this._measurementRequests.values()) {
        if (loading.state === 'loading') candidates.set(loading, null);
      }
      if (candidates.size) this._preloadClaim = { mt: this.mt, tn: this.tn, candidates };
    }
  }

  // Rows commit as soon as they load. Only the empty selection's target waits for
  // earlier admissions to either identify their row or yield their claim.
  _finishMeasurement(request, row, rows = this.selectedMeasurements) {
    const claim = this._preloadClaim;
    if (claim?.candidates.has(request)) {
      if (row) claim.candidates.set(request, row.key);
      else claim.candidates.delete(request);
      const ownerKey = claim.candidates.values().next().value;
      if (ownerKey !== null) this._preloadClaim = null;
      if (ownerKey) {
        const owner = rows.find(item => item.key === ownerKey);
        const pending = this._targetRequests.get(null);
        this._targetRequests.delete(null);
        if (owner && !owner.mt.length && !this._targetRequests.has(ownerKey)) {
          if (pending) {
            pending.key = ownerKey;
            this._targetRequests.set(ownerKey, pending);
          }
          if (claim.mt.length) rows = rows.map(item => item === owner
            ? Object.freeze({ ...owner, mt: claim.mt, tn: claim.tn }) : item);
        }
      }
    }
    if (rows !== this.selectedMeasurements) this._commitSelection(rows);
    else this._refreshSelectionUI?.();
  }

  _commitSelection(rows, mt, tn) {
    this.setParameters({ [HEADPHONE_EQ_SELECTION]: rows, mt, tn });
    // Reading again also retries a failed design when the response is identical.
    if (!this._designStaged && !this._designPending) this._scheduleDesign(0);
  }

  _removeMeasurement(key) {
    this._cancelReplacement();
    this._targetRequests.delete(key);
    const rows = this.selectedMeasurements.filter(row => row.key !== key);
    if (rows.length !== this.selectedMeasurements.length) {
      this._measurementRequests.delete(key);
      if (!rows.length) this._cancelLoads();
      for (const [candidate, owner] of this._preloadClaim?.candidates ?? []) {
        if (owner === key) this._preloadClaim.candidates.delete(candidate);
      }
      // A pending file can turn out to be another copy of the row just removed.
      // Keep unrelated pending additions, even when their durable keys are not known yet.
      for (const request of this._measurementRequests.values()) {
        if (request.state === 'loading') (request.removedKeys ??= new Set()).add(key);
      }
      this._commitSelection(rows);
    } else {
      this._cancelMeasurementRequest(key);
    }
  }

  _cancelMeasurementRequest(key) {
    const request = this._measurementRequests.get(key);
    this._measurementRequests.delete(key);
    this._finishMeasurement(request);
  }

  _retryMeasurementRequest(key) {
    const request = this._measurementRequests.get(key);
    if (!request?.retry) return false;
    this._measurementRequests.delete(key);
    return request.retry();
  }

  _reportLoadError(label, error) {
    console.warn(`Headphone EQ could not load ${label}:`, error);
    this._refreshSelectionUI?.();
    return false;
  }

  _beginTarget(key) {
    if (key === undefined) {
      if (this.selectedMeasurements.length > 1) return null;
      key = this.selectedMeasurements[0]?.key ?? null;
    }
    if (key !== null && !this.selectedMeasurements.some(row => row.key === key)) return null;
    const request = { key };
    this._targetRequests.set(key, request);
    if (key === null) this._reservePreload();
    this._refreshSelectionUI?.();
    return request;
  }

  async _loadTarget(read, name, request) {
    if (!request || this._targetRequests.get(request.key) !== request) return false;
    this._cancelReplacement();
    let response;
    try {
      const text = await read();
      if (this._targetRequests.get(request.key) !== request) return false;
      response = HeadphoneEQPlugin.parseResponseFile(text, 'target').response;
    } catch (error) {
      if (this._targetRequests.get(request.key) !== request) return false;
      this._targetRequests.delete(request.key);
      this._selectionNotice = 'The target curve could not be loaded. Check the file and try Load Target again.';
      return this._reportLoadError(name, error);
    }
    const { key } = request;
    this._targetRequests.delete(key);
    if (key === null) {
      if (this._preloadClaim) Object.assign(this._preloadClaim, { mt: Object.freeze(response), tn: name });
      if (!this.selectedMeasurements.length) this._commitSelection([], response, name);
    }
    else this._commitSelection(this.selectedMeasurements.map(row => row.key === key
      ? Object.freeze({ ...row, mt: Object.freeze(response), tn: name }) : row));
    return true;
  }

  // A request owns its map entry until it completes, is removed or is superseded.
  // File keys are initially temporary: their durable key depends on the complete text.
  async _loadText(input, name, mode = 'measurement', action = 'replace', rowKey, source = {}) {
    if (this._disposed) return false;
    const read = typeof input === 'function' ? input : () => input;
    if (mode === 'target') return this._loadTarget(read, name, this._beginTarget(rowKey));
    this._cancelReplacement();
    if (action === 'replace') this._cancelLoads();
    const requests = this._measurementRequests;
    const key = source.key ?? source.url ?? `pending:${++this._requestNumber}`;
    const label = source.label || name || 'Measurement';
    if (action === 'add' && (requests.get(key)?.state === 'loading' ||
        this.selectedMeasurements.some(row => row.key === key))) {
      this._refreshSelectionUI?.();
      return false;
    }
    const request = { key, label, action, state: 'loading' };
    const estimatedTarget = this.me && this.tn === `${this.mn} target` && this.mt.every(value => value === 0);
    if (action === 'replace' && this.selectedMeasurements.length === 1 && !estimatedTarget) {
      request.target = { mt: this.mt, tn: this.tn };
    }
    requests.set(key, request);
    this._reservePreload(request);
    this._refreshSelectionUI?.();
    let parsed;
    let identity = source.key;
    const rejectDuplicate = () => {
      if (action !== 'add') return false;
      const removed = request.removedKeys?.has(identity);
      const existing = this.selectedMeasurements.find(row => row.key === identity);
      if (!removed && !existing) return false;
      requests.delete(key);
      this._finishMeasurement(request, removed ? null : existing);
      return true;
    };
    try {
      if (source.url && !identity) {
        identity = 'url:' + await HeadphoneEQPlugin._hashText(source.url);
        if (requests.get(key) !== request) return false;
        if (rejectDuplicate()) return false;
      }
      const text = await read();
      if (requests.get(key) !== request) return false;
      parsed = HeadphoneEQPlugin.parseResponseFile(text);
      identity ??= 'file:' + await HeadphoneEQPlugin._hashText(text);
    } catch (error) {
      if (requests.get(key) !== request) return false;
      request.state = 'error';
      request.retry = () => this._loadText(read, name, mode, action, rowKey, source);
      this._finishMeasurement(request);
      return this._reportLoadError(label, error);
    }
    if (requests.get(key) !== request) return false;
    if (rejectDuplicate()) return false;
    requests.delete(key);
    const current = this.selectedMeasurements;
    // A bundled target wins. Only the first measurement or a single replacement can
    // inherit a target, and the implicit zero of a GraphicEQ never transfers.
    const { response, target, estimated = false } = parsed;
    const row = Object.freeze({ key: identity, label, mn: name, mr: Object.freeze(response), me: estimated,
      tn: target ? `${name} target` : request.target?.tn ?? '',
      mt: Object.freeze(target ?? request.target?.mt ?? []) });
    if (action === 'replace') {
      for (const key of this._targetRequests.keys()) if (key !== null) this._targetRequests.delete(key);
    }
    this._finishMeasurement(request, row, action === 'add' ? [...current, row] : [row]);
    return true;
  }

  _loadFile(file, mode = 'measurement', action = 'replace', rowKey, targetRequest) {
    const read = () => file.text();
    const name = file.name.replace(/\.[^.]*$/, '');
    if (targetRequest) return this._loadTarget(read, name, targetRequest);
    return this._loadText(read, name, mode, action, rowKey, { label: file.name });
  }

  _loadUrl(url, name, action = 'replace', label) {
    let address;
    let key;
    try {
      address = new URL(HeadphoneEQPlugin.toRawUrl(url));
      if (!['https:', 'http:'].includes(address.protocol)) throw new Error('Unsupported URL protocol.');
      address.hash = '';
      const filename = decodeURIComponent(address.pathname.split('/').pop()) || address.hostname;
      name ??= filename.replace(/\.[^.]*$/, '');
      key = HeadphoneEQPlugin.autoEqKey(address.href);
      label ??= HeadphoneEQPlugin._autoEqResultLabel(key) ?? `${address.host} / ${filename}`;
    } catch (error) {
      return this._loadText(() => { throw error; }, name ?? 'Measurement', 'measurement', action, undefined,
        { url, label });
    }
    const raw = address.href;
    return this._loadText(async () => {
      const response = await fetch(raw);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    }, name, 'measurement', action, undefined, { key, url: raw, label });
  }

  _measurementButton(text, label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'analog-meter-reset-button';
    button.textContent = text;
    if (label) button.setAttribute('aria-label', label);
    button.addEventListener('click', onClick);
    return button;
  }

  _createSearch() {
    const area = document.createElement('div');
    const entryBar = document.createElement('div');
    entryBar.className = 'headphone-eq-search-bar';
    const searchField = document.createElement('div');
    searchField.className = 'parameter-row headphone-eq-search-field';
    const search = document.createElement('input');
    search.type = 'text';
    search.className = 'headphone-eq-search';
    search.placeholder = 'Search headphones or paste a measurement URL';
    search.setAttribute('role', 'searchbox');
    search.setAttribute('aria-label', search.placeholder);
    search.autocomplete = 'off';
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'input-clear-button';
    clear.title = 'Clear search';
    clear.setAttribute('aria-label', clear.title);
    clear.textContent = '×';
    const list = document.createElement('ul');
    list.className = 'headphone-eq-results';
    list.id = `headphone-eq-autoeq-${this.id}`;
    list.hidden = true;
    list.setAttribute('role', 'list');
    list.setAttribute('aria-label', 'AutoEq search results');
    search.setAttribute('aria-controls', list.id);
    const status = document.createElement('div');
    status.className = 'headphone-eq-search-status';
    status.setAttribute('role', 'status');
    let entries = null;
    let request = null;
    let listMessage = '';
    let results = [];
    const isUrl = value => /^https?:\/\//i.test(value);
    const clearSearch = () => {
      search.value = '';
      renderResults();
    };
    const loadUrl = async action => {
      const value = search.value.trim();
      if (!isUrl(value)) return;
      const loaded = await this._loadUrl(value, undefined, action);
      if (loaded && search.value.trim() === value) clearSearch();
    };
    const addUrl = this._measurementButton('Add URL', 'Add measurement URL', () => loadUrl('add'));
    addUrl.disabled = true;
    searchField.append(search, clear);
    entryBar.append(searchField, addUrl);
    area.append(entryBar, status, list);

    const updateChecks = () => {
      const selected = new Set(this.selectedMeasurements.map(row => row.key));
      for (const { entry, checkbox } of results) {
        checkbox.checked = selected.has(entry.key) || this._measurementRequests.get(entry.key)?.state === 'loading';
      }
    };
    const renderResults = () => {
      const value = search.value.trim();
      const url = isUrl(value);
      clear.classList.toggle('visible', search.value.length > 0);
      addUrl.disabled = !url;
      const matches = !url && entries ? HeadphoneEQPlugin._findAutoEqEntries(entries, value) : [];
      const message = url ? '' : listMessage || (entries && value && !matches.length
        ? 'No matching headphones. Try a different spelling, paste a measurement URL, or load a file.' : '');
      if (message !== status.textContent) status.textContent = message;
      results = matches.map(entry => {
        const row = document.createElement('li');
        row.className = 'headphone-eq-option';
        const name = this._measurementButton(entry.model, `Load ${entry.label}`,
          () => this._loadUrl(entry.url, entry.name, 'replace', entry.label));
        name.className = 'headphone-eq-result-name';
        const details = document.createElement('small');
        details.textContent = entry.label.slice(entry.model.length + 3);
        name.append(details);
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.setAttribute('aria-label', `Use ${entry.label}`);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) this._loadUrl(entry.url, entry.name, 'add', entry.label);
          else this._removeMeasurement(entry.key);
        });
        row.append(name, checkbox);
        return { entry, row, name, checkbox };
      });
      list.hidden = results.length === 0;
      list.replaceChildren(...results.map(result => result.row));
      updateChecks();
    };
    const loadIndex = () => {
      if (!entries && !request && !isUrl(search.value.trim())) {
        listMessage = HEADPHONE_EQ_LIST_LOADING;
        request = HeadphoneEQPlugin._loadAutoEqIndex().then(loaded => {
          entries = loaded;
          listMessage = '';
        }, error => {
          console.warn('Headphone EQ could not download the AutoEQ index:', error);
          listMessage = HEADPHONE_EQ_LIST_ERROR;
        }).finally(() => {
          request = null;
          if (!this._disposed) renderResults();
        });
      }
      renderResults();
    };
    search.addEventListener('focus', loadIndex);
    search.addEventListener('input', loadIndex);
    clear.addEventListener('click', () => {
      clearSearch();
      search.focus();
    });
    search.addEventListener('keydown', event => {
      if (event.key === 'Escape' && search.value && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        clearSearch();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const result = event.key === 'ArrowDown' ? results[0] : results.at(-1);
        if (result) {
          event.preventDefault();
          result.name.focus();
        }
      } else if (event.key === 'Enter' && isUrl(search.value.trim())) {
        event.preventDefault();
        loadUrl('replace');
      }
    });
    list.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const index = results.findIndex(({ name, checkbox }) => event.target === name || event.target === checkbox);
      if (index < 0) return;
      event.preventDefault();
      const offset = event.key === 'ArrowDown' ? 1 : -1;
      (results[index + offset]?.name ?? search).focus();
    });
    return { area, search, updateChecks };
  }

  _createMeasurementControls() {
    const { area, search, updateChecks } = this._createSearch();
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.csv,.txt';
    fileInput.hidden = true;
    let fileMode, fileAction, targetRequest;
    const pickFile = (mode, action, key) => {
      fileMode = mode;
      fileAction = action;
      targetRequest = mode === 'target' ? this._beginTarget(key) : null;
      fileInput.click();
    };
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (file) return this._loadFile(file, fileMode, fileAction, undefined, targetRequest);
    });
    fileInput.addEventListener('cancel', () => {
      if (targetRequest && this._targetRequests.get(targetRequest.key) === targetRequest) {
        this._targetRequests.delete(targetRequest.key);
        this._refreshSelectionUI?.();
      }
    });
    const buttons = document.createElement('div');
    buttons.className = 'headphone-eq-buttons';
    const loadTarget = this._measurementButton('Load Target', null, () => pickFile('target'));
    buttons.append(
      this._measurementButton('Load Measurement', null, () => pickFile('measurement')),
      this._measurementButton('Add Measurement', null, () => pickFile('measurement', 'add')),
      loadTarget, fileInput
    );

    const selected = document.createElement('section');
    selected.className = 'headphone-eq-selected';
    selected.setAttribute('aria-label', 'Selected measurements');
    const heading = document.createElement('div');
    heading.className = 'headphone-eq-selection-heading';
    const items = document.createElement('ul');
    items.setAttribute('role', 'list');
    const notice = document.createElement('div');
    notice.className = 'headphone-eq-selection-notice';
    notice.setAttribute('role', 'status');
    selected.append(heading, items, notice);
    this._refreshSelectionUI = () => {
      const focus = selected.contains(document.activeElement) ? document.activeElement.dataset : null;
      const rows = [
        ...this.selectedMeasurements.map(row => [row.key, row, null]),
        ...Array.from(this._measurementRequests, ([key, request]) => [key, null, request])
      ];
      const labelCounts = new Map();
      const labels = rows.map(([, row, request]) => {
        let label = row?.label ?? request.label;
        if (row?.key === 'preset' && row.mn) label = `${row.mn} · ${label}`;
        if (row?.me && !label.includes(' · Estimated from EQ')) label += ' · Estimated from EQ';
        labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
        return label;
      });
      const labelOrdinals = new Map();
      const count = this.selectedMeasurements.length;
      heading.textContent = `Selected measurements (${count})`;
      notice.textContent = this._selectionNotice ?? '';
      selected.hidden = rows.length === 0 && !notice.textContent;
      loadTarget.hidden = count > 1;
      const rowNodes = [];
      let nextFocus;
      for (const [index, [key, row, request]] of rows.entries()) {
        const item = document.createElement('li');
        item.className = 'headphone-eq-selection-row';
        const info = document.createElement('div');
        let label = labels[index];
        if (labelCounts.get(label) > 1) {
          const ordinal = (labelOrdinals.get(label) ?? 0) + 1;
          labelOrdinals.set(label, ordinal);
          label += ` (${ordinal})`;
        }
        info.textContent = label;
        const detail = document.createElement('small');
        if (request) {
          detail.setAttribute('role', 'status');
          detail.textContent = request.state === 'loading' ? 'Loading measurement…'
            : 'Could not load this measurement. Try again or choose another measurement.';
        } else {
          detail.textContent = row.mt.length ? `Target — ${row.tn || 'Saved curve'}` : 'Target needed';
          if (this._targetRequests.has(key)) {
            detail.setAttribute('role', 'status');
            detail.textContent += ' · Loading target…';
          }
        }
        info.append(detail);
        const actions = document.createElement('div');
        actions.className = 'headphone-eq-selection-actions';
        if (request?.state === 'error') {
          const retry = this._measurementButton('Retry', `Retry ${label}`, () => this._retryMeasurementRequest(key));
          retry.dataset.key = key;
          retry.dataset.action = 'retry';
          actions.append(retry);
          if (focus?.key === key && focus.action === 'retry') nextFocus = retry;
        }
        const action = request ? (request.state === 'loading' ? 'Cancel' : 'Dismiss') : 'Remove';
        const remove = this._measurementButton(action, `${action} ${label}`, () => {
          if (request) this._cancelMeasurementRequest(key);
          else this._removeMeasurement(key);
        });
        remove.dataset.key = key;
        remove.dataset.action = action.toLowerCase();
        if (row && count > 1) {
          const target = this._measurementButton('Load Target', `Load target for ${label}`,
            () => pickFile('target', 'replace', key));
          target.dataset.key = key;
          target.dataset.action = 'target';
          actions.append(target);
          if (focus?.key === key && focus.action === 'target') nextFocus = target;
        }
        if (focus?.key === key && (focus.action === remove.dataset.action ||
            (focus.action === 'retry' && action === 'Cancel'))) nextFocus = remove;
        actions.append(remove);
        item.append(info, actions);
        rowNodes.push(item);
      }
      items.replaceChildren(...rowNodes);
      if (focus) (nextFocus ?? search).focus();
      updateChecks();
    };
    return [area, buttons, selected];
  }

  // Accepts a dropped .csv/.txt measurement on the container. The app's document drop
  // handlers listen in the capture phase, so these listen on window, which captures first,
  // and keep file drags over the container from reaching them (the body 'drag-over'
  // overlay they show is cleared). Other drags, and drops of other files, pass through.
  _attachFileDrop(container) {
    const isFileDrag = event => container.contains(event.target) &&
      Array.from(event.dataTransfer?.types ?? []).includes('Files');
    const claim = event => {
      event.preventDefault();
      event.stopPropagation();
      document.body.classList.remove('drag-over');
    };
    const onDragOver = event => {
      if (!isFileDrag(event)) return;
      claim(event);
      event.dataTransfer.dropEffect = 'copy';
    };
    const onDrop = event => {
      const file = isFileDrag(event) ? event.dataTransfer.files?.[0] : null;
      if (!file || !/\.(csv|txt)$/i.test(file.name)) return;
      claim(event);
      this._loadFile(file, 'measurement');
    };
    window.addEventListener('dragover', onDragOver, true);
    window.addEventListener('drop', onDrop, true);
    this._fileDropDisposer = () => {
      window.removeEventListener('dragover', onDragOver, true);
      window.removeEventListener('drop', onDrop, true);
    };
  }

  createUI() {
    this.resizeGraphDisposer?.();
    this.resizeGraphDisposer = null;
    this._graphReadout?.dispose?.();
    this._graphReadout = null;
    this._readoutFrame = null;
    this._adjustEditor?.dispose();
    this._adjustEditor = null;
    this._fileDropDisposer?.();
    const container = document.createElement('div');
    container.className = 'plugin-parameter-ui headphone-eq-plugin-ui';
    const rows = this.parameterRows = {};
    const setter = key => value => this.setParameters({ [key]: value });
    container.append(...this._createMeasurementControls());
    this._refreshSelectionUI();
    this._attachFileDrop(container);

    const parameters = document.createElement('div');
    parameters.className = 'analyzer-parameters';
    rows.ca = this.createParameterControl('Correction Amount', -100, 100, 1, this.ca, setter('ca'), '%', 'ca');
    rows.uf = this.createLogarithmicParameterControl('Upper Limit', 1000, 20000, 10, this.uf, setter('uf'), 'Hz', 'uf');
    rows.mb = this.createParameterControl('Max Boost', 0, 18, 0.1, this.mb, setter('mb'), 'dB', 'mb');
    rows.sm = this.createParameterControl('Smoothing', 0.02, 1, 0.01, this.sm, setter('sm'), 'oct', 'sm');
    rows.ah = this.createCheckboxControl('Auto Headroom', this.ah, setter('ah'), 'ah');
    parameters.append(rows.ca, rows.uf, rows.mb, rows.sm, rows.ah, ...this._createFirControls());
    container.appendChild(parameters);

    const graph = this.createResponsiveGraph({
      maxWidth: 2048,
      maxHeight: 410,
      aspectRatio: '2.5 / 1',
      mobileAspectRatio: '4 / 3',
      className: 'headphone-eq-graph',
      onResize: ({ canvas, cssWidth }) => {
        this.canvas = canvas;
        this.graphCssWidth = cssWidth;
        this.canvasCtx = canvas.getContext('2d', { alpha: false });
        this.drawGraph();
      }
    });
    this.canvas = graph.canvas;
    this.canvasCtx = this.canvas.getContext('2d', { alpha: false });
    this.resizeGraphDisposer = graph.dispose;
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', 'Headphone EQ response');
    this._graphContainer = graph.container;
    container.appendChild(graph.container);
    this._graphReadout = window.GraphReadout?.attach({
      mount: graph.container,
      surface: this.canvas,
      read: x => this._readGraph(x)
    }) ?? null;

    // Target adjust handles on the graph (the editor's plot maps the canvas axes, in percent)
    // and their band controls under it.
    this._adjustEditor = window.RoomEqPlugin.createAdditionalEqEditor({
      host: this,
      id: this.id,
      sampleRate: this._sampleRate,
      bands: this._adjustBands(),
      onChange: bands => this.setParameters(Object.fromEntries(bands.flatMap((band, index) => [
        ['ea' + index, band.enabled], ['ta' + index, band.type], ['fa' + index, band.frequency],
        ['ga' + index, band.gain], ['qa' + index, band.q]
      ]))),
      plot: {
        element: graph.container,
        freqToX: frequency => (Math.log10(frequency) - HEADPHONE_EQ_LOG_MIN) / HEADPHONE_EQ_LOG_SPAN * 100,
        xToFreq: x => 10 ** (HEADPHONE_EQ_LOG_MIN + x / 100 * HEADPHONE_EQ_LOG_SPAN),
        gainToY: gain => 50 - gain / HEADPHONE_EQ_DB_LIMIT * 50,
        yToGain: y => (50 - y) / 50 * HEADPHONE_EQ_DB_LIMIT
      }
    });
    this._adjustUi = this._adjustEditor.createUI();
    container.appendChild(this._adjustUi);

    // The status and the latency share the bottom line, as in Room EQ.
    const statusLine = document.createElement('div');
    statusLine.className = 'room-eq-status-line local-audio-only';
    const status = this._statusElement = document.createElement('div');
    status.className = 'room-eq-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    this._latencyElement = document.createElement('div');
    this._latencyElement.className = 'room-eq-latency';
    statusLine.append(status, this._latencyElement);
    container.appendChild(statusLine);

    this.registerUIRefresh(() => {
      this.syncControlStates();
      this._adjustEditor?.syncFrom(this._adjustBands(), this._sampleRate);
    });
    this.uiCreated = true;
    this.syncControlStates();
    this._renderStatus();
    // The first design stages the filter (a unit impulse until both curves are loaded),
    // as the 5Band FIR PEQ does.
    this._scheduleDesign(0);
    this.drawGraph();
    return container;
  }

  // Until both curves are loaded the filter passes audio through, so the correction
  // settings and the target adjust have no effect and are shown disabled.
  syncControlStates() {
    const disabled = !this._hasCorrection();
    for (const key of ['ca', 'uf', 'mb', 'sm', 'ah']) {
      const row = this.parameterRows[key];
      if (!row) continue;
      row.classList.toggle('parameter-disabled', disabled);
      row.querySelectorAll('input').forEach(input => { input.disabled = disabled; });
    }
    this._adjustUi?.querySelectorAll('input, select, button').forEach(control => { control.disabled = disabled; });
    this._graphContainer?.classList.toggle('headphone-eq-inactive', disabled);
  }

  // Plotted series in legend order, in the Room EQ response colours.
  _graphSeries(preview = this._graphPreview()) {
    const multiple = this.selectedMeasurements.length > 1;
    return [
      {
        label: multiple ? (preview ? 'Mean Deviation (Level-Aligned, Smoothed)' : 'Mean Deviation (Level-Aligned)')
          : 'Measurement',
        color: 'var(--et-graph-trace-secondary)'
      },
      { label: multiple ? 'Relative Reference + Target Adjust' : 'Target', color: 'var(--et-graph-overlay-compare)' },
      { label: 'Correction', color: 'var(--et-graph-trace)' },
      { label: multiple ? 'Corrected Mean Deviation (Predicted)' : 'Corrected', color: 'var(--et-text-primary)' }
    ];
  }

  // Sum of the enabled Target adjust bands (dB) at the given frequencies, from the editor's
  // own filter response.
  _adjustCurve(frequencies) {
    const editor = this._adjustEditor;
    // A sample rate change after the UI was built (committed by getParameters or reported
    // by the worklet) reaches the editor here, before its response is evaluated.
    if (editor._sampleRate !== this._sampleRate) editor.syncFrom(this._adjustBands(), this._sampleRate);
    const bands = HEADPHONE_EQ_ADJUST_FREQUENCIES.map((_, band) => band).filter(band =>
      this['ea' + band] && (this['ga' + band] >= 0.01 || this['ga' + band] <= -0.01));
    return Array.from(frequencies, frequency => {
      let total = 0;
      for (const band of bands) {
        total += editor.calculateBandResponse(frequency, this['fa' + band], this['ga' + band],
          this['qa' + band], this['ta' + band]);
      }
      return total;
    });
  }

  // Reference level (dB) of a storage-grid curve: the RMS of its linear gain from 20 Hz to the
  // Upper Limit. Same definition as the preview's referenceLevelDb in js/room-eq/design-core.js,
  // which this classic script cannot import, evaluated without the designer's smoothing.
  _referenceLevelDb(curve) {
    const high = this.uf < this._sampleRate * 0.45 ? this.uf : this._sampleRate * 0.45;
    let power = 0;
    let count = 0;
    for (let index = 0; index < HEADPHONE_EQ_GRID.length && HEADPHONE_EQ_GRID[index] <= high; index += 1) {
      power += 10 ** (curve[index] / 10);
      count += 1;
    }
    return 10 * Math.log10(power / (count || 1));
  }

  // A preview made for other curves (a redesign pending or failed) is not drawn.
  _graphPreview() {
    const design = this._lastDesign;
    return this._hasCorrection() && design?.response?.every(([, value], index) =>
      value === this.mr[index] - this.mt[index]) ? design.previews?.[0] : null;
  }

  // The four series as [logFrequencies, values] (null when not drawn). The design preview
  // lives in the measurement-minus-target space; the target and the current adjust bring it
  // back to absolute levels, so a drag moves only the adjust term. Before a design the
  // measurement is placed the same way (around the target, or around 0 dB without one), so
  // the curve does not jump when the design lands. The correction is the EQ itself, without
  // the Auto Headroom shift, as in Room EQ.
  _graphCurves(preview = this._graphPreview()) {
    if (this.selectedMeasurements.length > 1 && !this._hasCorrection()) return [null, null, null, null];
    if (!preview) {
      const level = this.mr.length && this._referenceLevelDb(this.mt.length
        ? this.mr.map((value, index) => value - this.mt[index])
        : this.mr);
      return [
        this.mr.length ? [HEADPHONE_EQ_GRID_LOG, this.mr.map(value => value - level)] : null,
        this.mt.length ? [HEADPHONE_EQ_GRID_LOG, this._adjustCurve(HEADPHONE_EQ_GRID).map((value, index) =>
          value + this.mt[index])] : null,
        null,
        null
      ];
    }
    const frequencies = preview.frequencies;
    const logFrequencies = Array.from(frequencies, Math.log10);
    const target = HeadphoneEQPlugin._interpolateLog(
      HEADPHONE_EQ_GRID.map((frequency, index) => [frequency, this.mt[index]]), frequencies);
    const adjust = this._adjustCurve(frequencies);
    const level = preview.referenceLevelDb;
    const series = values => [logFrequencies, values];
    return [
      series(target.map((value, index) => preview.measuredDb[index] - level + value)),
      series(target.map((value, index) => value + adjust[index])),
      series(adjust.map((value, index) => preview.baseCorrectionDb[index] + value)),
      series(target.map((value, index) => preview.predictedBaseDb[index] - level + value + adjust[index]))
    ];
  }

  _readGraph(x) {
    const frame = this._readoutFrame;
    if (!frame?.valid) return null;
    const { format, seriesValueAt } = window.GraphReadout;
    const logFrequency = HEADPHONE_EQ_LOG_MIN + x / frame.width * HEADPHONE_EQ_LOG_SPAN;
    return {
      cursor: format.frequency(10 ** logFrequency),
      rows: frame.series.flatMap((series, index) => {
        const curve = frame.curves[index];
        if (!curve) return [];
        const value = seriesValueAt(curve[0], curve[1], logFrequency) ?? NaN;
        return [{ ...series, value: format.db(value, { signed: true }), y: frame.toY(value) }];
      })
    };
  }

  drawGraph() {
    const canvas = this.canvas;
    const ctx = this.canvasCtx;
    if (!canvas || !ctx || !this._adjustEditor) return;
    const { width, height } = canvas;
    if (!width || !height) return;
    const dpr = this.graphCssWidth > 0 ? width / this.graphCssWidth : 1;
    const thin = dpr > 1 ? dpr : 1;
    const color = role => window.ThemePalette?.get(role) ?? '';
    const preview = this._graphPreview();
    const curves = this._graphCurves(preview);
    const series = this._graphSeries(preview);
    const toX = logFrequency => (logFrequency - HEADPHONE_EQ_LOG_MIN) / HEADPHONE_EQ_LOG_SPAN * width;
    const toY = db => (Number.isFinite(db) ? (HEADPHONE_EQ_DB_LIMIT - db) / (2 * HEADPHONE_EQ_DB_LIMIT) * height : NaN);
    const titleFont = `${Math.round(14 * dpr)}px Arial`;
    const labelZone = height - 38 * dpr;

    ctx.fillStyle = color('graph-bg-deep');
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = color('graph-grid');
    ctx.lineWidth = thin;
    ctx.fillStyle = color('graph-label');
    ctx.font = `${Math.round(12 * dpr)}px Arial`;
    ctx.textAlign = 'center';
    for (const frequency of HEADPHONE_EQ_FREQ_TICKS) {
      const x = toX(Math.log10(frequency));
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
      const label = frequency >= 1000 ? `${frequency / 1000}k` : `${frequency}`;
      const half = ctx.measureText(label).width / 2;
      if (x - half >= 0 && x + half <= width) ctx.fillText(label, x, height - 25 * dpr);
    }
    ctx.textAlign = 'right';
    for (const db of HEADPHONE_EQ_DB_TICKS) {
      const y = toY(db);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
      if (y - 6 * dpr >= 0 && y + 6 * dpr <= labelZone) ctx.fillText(`${db}`, 40 * dpr, y + 4 * dpr);
    }

    // Upper Limit boundary, in the Room EQ correction boundary style.
    const limitX = toX(Math.log10(this.uf));
    ctx.save();
    ctx.strokeStyle = color('text-primary');
    ctx.lineCap = 'round';
    ctx.setLineDash([2 * thin, 3 * thin]);
    ctx.beginPath();
    ctx.moveTo(limitX, 0);
    ctx.lineTo(limitX, height);
    ctx.stroke();
    ctx.restore();

    const strokeCurve = ([logFrequencies, values]) => {
      ctx.beginPath();
      let drawing = false;
      for (let index = 0; index < values.length; index += 1) {
        if (!Number.isFinite(values[index])) {
          drawing = false;
          continue;
        }
        const x = toX(logFrequencies[index]);
        const y = toY(values[index]);
        if (drawing) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
        drawing = true;
      }
      ctx.stroke();
    };
    ctx.lineWidth = thin;
    const roles = ['graph-trace-secondary', 'graph-overlay-compare', 'graph-trace', 'text-primary'];
    curves.forEach((curve, index) => {
      if (!curve) return;
      ctx.strokeStyle = color(roles[index]);
      // The measured curve sits back as in Room EQ.
      ctx.globalAlpha = index === 0 ? 0.7 : 1;
      strokeCurve(curve);
    });
    ctx.globalAlpha = 1;

    ctx.fillStyle = color('text-primary');
    ctx.font = titleFont;
    ctx.textAlign = 'center';
    ctx.fillText('Frequency (Hz)', width / 2, height - 5 * dpr);
    ctx.save();
    ctx.translate(12 * dpr, height / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText('Level (dB)', 0, 4 * dpr);
    ctx.restore();

    const valid = curves.some(Boolean);
    const legend = valid ? series.filter((_, index) => this.selectedMeasurements.length <= 1 || curves[index]) : [];
    const previousLegend = this._readoutFrame?.legend;
    this._readoutFrame = { valid, width, curves, toY, series, legend };
    if (legend.length !== previousLegend?.length || legend.some((item, index) => item.label !== previousLegend[index].label)) {
      this._graphReadout?.setLegend(legend);
    }
    this._graphReadout?.refresh();
    this._adjustEditor.updateMarkers();
  }

  cleanup() {
    this._cancelLoads();
    this._refreshSelectionUI = null;
    this._graphReadout?.dispose?.();
    this._graphReadout = null;
    this._adjustEditor?.dispose();
    this._adjustEditor = null;
    this._fileDropDisposer?.();
    this._fileDropDisposer = null;
    this.resizeGraphDisposer?.();
    this.resizeGraphDisposer = null;
    this.canvas = null;
    this.canvasCtx = null;
    this._graphContainer = null;
    this._adjustUi = null;
    this.parameterRows = {};
    this._readoutFrame = null;
    super.cleanup();
  }
}

window.HeadphoneEQPlugin = HeadphoneEQPlugin;
