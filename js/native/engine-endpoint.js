import { isPluginHostType } from './plugin-host-formats.js';
import { DSP_PARAM_PACKERS } from '../audio/dsp-params.generated.js';
import { findUpstreamAnalysisSource } from '../audio/dsp-engine-binding.js';
import { buildDspPipelineNodes, encodeDspPipelineDescriptor } from '../audio/dsp-pipeline-descriptor.js';
import { DISPLAY_DSP_PLUGIN_TYPES } from '../audio/power-topology.js';
import { getPluginExecutionChannelMode, getPluginExecutionChannelSelection, getPluginExecutionUnsupportedReason } from '../audio/plugin-execution-capabilities.js';
import { packInstrumentMessage, packLiveMidi } from './instrument-transport.js';
import { GRAPH_V1_CAPACITY } from './graph-capacity.generated.js';

// Every AudioWorklet port command has one disposition at the native endpoint.
export const ENGINE_PORT_ROUTES = new Map(Object.entries({
  forward: [
    'soundFontMidiMetering','soundFontMixerAction','sfzGetPreparationContext','sfzPublishPage','sfzPollPages',
    'sfzStreamFailed','sfzCaptureCheckpoints','sfzStartRuntime','sfzResumeRuntime','midiPause','midiCaptureCheckpoint',
    'midiInputConfigure','midiInputState','midiInputEvents','midiTransport','midiStart','midiSpeed','midiGain',
    'setSpectrumTapRoute','setSpectrumTap','setAudioProcessingOverloadMonitoring','setVisualizerSources',
    'dspSetTelemetryRate','setPluginAsset','clearPluginAsset','requestDspLatency','setVisualSync','setOutputDelay',
    'awaitOutputReady','resetProcessingState','resetPluginState','streamBoundary','frequencyPreview','userActivity',
    'updateSilenceThreshold','configurePowerPolicy','setPowerProcessingState','setUiTelemetryEnabled','setDisplayDspBypassed',
    'requestPowerObservation','prepareTemporalStateAndResume','setNetworkReceiveSession','setNetworkOutputLocalDelay',
    'setNetworkOutputSendPaused','pluginHostSetState','pluginHostFetchState','pluginHostReset','pluginHostSetParam','pluginHostGetParams',
    'pluginHostEditor','pluginHostRetry'
  ],
  pipeline:['updatePlugin','updatePlugins','batchUpdatePlugins','addPlugin','removePlugin','reorderPlugin','reset'],
  close:['setNetworkOutputPort','sfzAttachSupplyPort'],
  ignore:['updateAudioConfig','setLowLatencyMode','dspModule','dspEnableTypes','registerProcessor','dspTelemetryReturn',
    'dspCleanupFailed','requestJsFallbackBudgetState','configureJsFallbackBudget',
    'iosAudioUnitPrepared','iosAudioUnitRendered','iosAudioUnitRetry']
}).flatMap(([route,types]) => types.map(type => [type,route])));

const HOSTED_PLUGIN_LAYOUT_HASH = 0x56535433;

function isSampler(type) {
  return type === 'SoundFontPlayerPlugin' || type === 'SFZNotePlayerPlugin';
}

export function packed(plugin, rate, channels, kernels) {
  const { id, type, parameters = {}, executionCapabilities: capabilities } = plugin;
  const channel = parameters.channel ?? plugin.channel ?? null;
  if (isPluginHostType(type)) {
    // The engine hosts the class itself; there are no packed parameters. OFF is not a skip: like a
    // built-in effect, the descriptor's enabled flag bypasses the node while its host stays loaded.
    const selection = getPluginExecutionChannelSelection(channel, channels);
    return { id, type, reason:null, floats:new Float32Array(0), bytes:null, layoutHash:HOSTED_PLUGIN_LAYOUT_HASH,
      skip:plugin.unavailable === true || !selection, cid:parameters.cid || '',
      kind:parameters.kd === 'inst' ? 'inst' : 'fx', midiChannelMask:parameters.mco || 0,
      channelCount:selection?.requiredChannels ?? 0 };
  }
  const packer = DSP_PARAM_PACKERS.get(type);
  const compatible = packer && (!Array.isArray(kernels) ||
    kernels.some(kernel => kernel.name === type && kernel.hash === packer.hash));
  const reason = getPluginExecutionUnsupportedReason(capabilities, {sampleRate:rate,channelCount:channels,
    channelMode:getPluginExecutionChannelMode(channel,channels)}) ||
    (!compatible ? 'nativeUnavailable' : null);
  const floats = packer && !reason ? plugin.wasmParams ?? packer.pack(parameters) : new Float32Array(0);
  const bytes = packer && !reason ? plugin.wasmParamBytes ?? packer.packBytes?.(parameters) : null;
  return { id, type, reason, floats, bytes, layoutHash:packer?.hash || 0, skip:!packer || !!reason,
    ...(isSampler(type) && {sf:parameters.sf || '',midiChannelMask:parameters.mco || 0}),
    assetPending:plugin.assetPending };
}

export function isDisplayOnly(plugin) {
  return DISPLAY_DSP_PLUGIN_TYPES.has(plugin.type) &&
    !(plugin.type === 'RhythmAnalyzerPlugin' && plugin.parameters?.ck === true);
}

export function fitsNativeInstanceLimit(records) {
  let instances = 0;
  for (const record of records) {
    if (record.type === 'SectionPlugin') continue;
    // Skipped effects use only a passthrough. Display effects keep one alongside their kernel.
    instances += !record.skip && record.displayOnly ? 2 : 1;
  }
  return instances <= GRAPH_V1_CAPACITY.maxEffectiveInstances;
}

export function noteAnalysisSources(active) {
  const sources = new Map();
  for (const [index,consumer] of active.entries()) {
    if (consumer.skip || (consumer.type !== 'SFZNotePlayerPlugin' && consumer.type !== 'SwingPlugin')) continue;
    const source = findUpstreamAnalysisSource(active,index,isDisplayOnly,plugin => !plugin.skip);
    if (source) sources.set(consumer.id,source.id);
  }
  return sources;
}

export function packRecords(items, descriptor) {
  const total = items.reduce((n,item) => n + item.floats.byteLength + (item.bytes?.byteLength || 0),0);
  const attachment = new Uint8Array(total + (descriptor?.byteLength || 0));
  let offset = 0;
  const records = items.map(({id,type,floats,bytes,layoutHash,skip,assetPending,displayOnly,noteAnalysisSource,sf,midiChannelMask,cid,kind,channelCount}) => {
    const paramsOffset = offset;
    attachment.set(new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength), offset);
    offset += floats.byteLength;
    const bytesOffset = offset;
    if (bytes) { attachment.set(bytes, offset); offset += bytes.byteLength; }
    return {id,type,layoutHash,skip,assetPending,displayOnly,noteAnalysisSource,sf,midiChannelMask,cid,kind,channelCount,
      paramsOffset,paramsCount:floats.length,bytesOffset,bytesLength:bytes?.byteLength || 0};
  });
  if (descriptor) attachment.set(new Uint8Array(descriptor.buffer || descriptor,descriptor.byteOffset || 0,descriptor.byteLength), offset);
  return {records,attachment:attachment.buffer,descriptorOffset:offset,descriptorBytes:descriptor?.byteLength || 0};
}

// Describe a pipeline as engine records. The offline engine uses it at the job's rate and channel count.
export function describeEnginePipeline(plugins, rate, channels, bypass, kernels) {
  const nodes = buildDspPipelineNodes(plugins,{getInstanceId:p => p.id,getParameters:p => p.parameters});
  const items = [], active = [];
  for (const plugin of plugins) {
    if (plugin.type === 'SectionPlugin') continue;
    const item = packed(plugin,rate,channels,kernels);
    const node = nodes[items.length];
    item.displayOnly = isDisplayOnly(plugin);
    items.push(item);
    if (node.enabled && node.sectionGate) {
      active.push({...plugin,...node,skip:item.skip,reason:item.reason});
    }
  }
  // Master bypass disconnects analysis consumers and plays dry audio. Keep the
  // producer allocation stable so bypass cannot require an extra passthrough.
  const sources = noteAnalysisSources(active);
  const producers = new Set(sources.values());
  for (const item of items) {
    if (producers.has(item.id)) item.displayOnly = false;
    if (item.type === 'SFZNotePlayerPlugin' || item.type === 'SwingPlugin')
      item.noteAnalysisSource = bypass ? 0 : sources.get(item.id) ?? 0;
  }
  return {items,active,nodes};
}

export function unpackSpectrumOverlay({packet,...message}) {
  if (!(packet instanceof ArrayBuffer) || ![16384,32768].includes(packet.byteLength)) return null;
  const samples = new Float32Array(packet);
  if (message.quality === 'hq') {
    if (!message.outputSpectrum) return null;
    message.outputSpectrum = {...message.outputSpectrum,current:samples.subarray(0,2048),peaks:samples.subarray(2048,4096)};
    message.inputSpectrum = samples.length === 8192 && message.inputSpectrum ? {...message.inputSpectrum,
      current:samples.subarray(4096,6144),peaks:samples.subarray(6144)} : null;
  } else {
    message.outputBuffer = samples.subarray(0,4096);
    if (samples.length === 8192) message.inputBuffer = samples.subarray(4096);
  }
  return message;
}

export class EnginePort extends EventTarget {
  constructor(manager, branch) {
    super();
    this.manager = manager;
    this.branch = branch;
    this.revision = 0;
    this.pendingGraphs = new Map();
    this.midiInputSerial = 0;
    this.directSampleSupply = false;
    // Each sample page is acknowledged only after an audio callback stages it.
    // Four in flight caps supply below dense playback, so later requests such
    // as release pages arrive late. 16 stays well inside the sidecar's
    // 64-entry command ring and frame queue with several instruments.
    this.samplePublishWindow = 16;
    // Last hosted plug-in state revision posted per node. A new port starts empty, so its
    // first configure replays every stored state (restore, DBT B, offline).
    this.pluginHostSent = new Map();
    // Last reported state per hosted node of this branch, and the nodes that should run.
    this.pluginHostStates = new Map();
    this.pluginHostNodes = [];
  }
  start() {}
  get advertisedKernels() {
    const kernels = this.manager.ready?.[this.branch]?.kernels;
    return Array.isArray(kernels) ? kernels : [];
  }
  // True once no running hosted node of the last configure is still loading.
  pluginHostSettled() {
    return this.pluginHostNodes.every(id => (this.pluginHostStates.get(id) ?? 'loading') !== 'loading');
  }
  close() { this.closed = true; this.onmessage = null; this.pendingGraphs.clear(); }
  receive(message) {
    if (this.closed) return;
    if (message.type === 'pluginHostState' && this.pluginHostNodes.includes(message.id)) {
      this.pluginHostStates.set(message.id,message.state);
    }
    if (message.type === 'pipelineApplied') {
      const graph = this.pendingGraphs.get(message.revision);
      if (graph) {
        this.pendingGraphs.delete(message.revision);
        this.appliedGraph = graph;
        this.manager.nativePipelineApplied?.(this);
      }
    }
    const event = new MessageEvent('message', {data:message});
    this.onmessage?.(event);
    this.dispatchEvent(event);
  }
  postMessage(message) {
    if (this.closed) return;
    const m = this.manager;
    const route = ENGINE_PORT_ROUTES.get(message.type);
    if (!route) { console.warn('Unknown native audio port command:',message.type); return; }
    if (route === 'ignore') return;
    if (route === 'close') { message.port?.close(); return; }
    if (message.type === 'updatePlugin' && message.plugin) {
      const item = packed(message.plugin,m.audioContext.sampleRate,m.getOutputChannelCount(),
        this.advertisedKernels);
      const unchanged = this.types?.get(item.id) === item.type &&
        this.routing?.get(item.id) === this.routeKey(message.plugin,item.skip);
      if (unchanged && (!item.skip || isPluginHostType(item.type))) {
        const graph = this.submittedGraph;
        const index = graph?.pluginData.findIndex(plugin => plugin.id === item.id && plugin.type === item.type);
        if (index >= 0) graph.pluginData[index] = {...graph.pluginData[index],...message.plugin};
        if (isPluginHostType(item.type)) { this.syncPluginHostStates([message.plugin]); return; }
        const { records, attachment } = packRecords([item]);
        m.send({...records[0],type:'updateParameters',pluginType:item.type,branch:this.branch,attachment});
        return;
      }
    }
    if (route === 'pipeline') {
      this.configure(message.type === 'updatePlugins' ? message.plugins : undefined, message.masterBypass,message.gate === true);
      return;
    }
    if (message.type === 'resetProcessingState' && !this.branch) m.flushFeed();
    if (message.type === 'pluginHostSetState' || message.type === 'pluginHostReset') this.pluginHostSent.set(message.id,message.rev);
    const { payload, ...wire } = message;
    if (wire.type === 'streamBoundary' && wire.direct === true && Number.isFinite(wire.harmonyFrame)) {
      wire.harmonyPipelineFrame = m.toEngineFrame(wire.harmonyFrame);
      delete wire.harmonyFrame;
      delete wire.direct;
    }
    if (payload instanceof ArrayBuffer) wire.attachment = payload;
    else if (ArrayBuffer.isView(payload)) wire.attachment = payload.buffer.slice(payload.byteOffset,payload.byteOffset+payload.byteLength);
    else if (payload !== undefined) wire.payload = payload;
    if (wire.type === 'setVisualizerSources') {
      wire.sources = wire.sources.map(source => ({...source,params:Array.from(source.params)}));
    }
    if (wire.type === 'dspSetTelemetryRate' && m._soundFontMidiMeteringPlugins?.size)
      wire.midiMetering = true;
    if (wire.type === 'sfzPublishPage' && ArrayBuffer.isView(wire.page?.pcm)) {
      const {pcm, ...page} = wire.page;
      wire.page = page;
      wire.attachment = pcm.buffer.slice(pcm.byteOffset,pcm.byteOffset + pcm.byteLength);
    }
    if (message.type.startsWith('midi')) {
      if (Number.isFinite(wire.anchorFrame)) wire.anchorFrame = m.toEngineFrame(wire.anchorFrame);
      if (message.type === 'midiInputConfigure') this.midiInputSerial = 0;
      if (message.type === 'midiInputEvents' || message.type === 'midiInputState') {
        m.send({...packLiveMidi(wire,() => ++this.midiInputSerial,frame => m.toEngineFrame(frame)),branch:this.branch});
        return;
      }
    }
    const binary = wire.type === 'midiTransport' || wire.type === 'sfzStartRuntime' ? packInstrumentMessage(wire) : wire;
    m.send({...binary,branch:this.branch});
  }
  routeKey(p, skip) {
    return JSON.stringify([p.enabled,skip,p.parameters?.inputBus ?? p.inputBus,p.parameters?.outputBus ?? p.outputBus,
      p.parameters?.channel ?? p.channel,p.parameters?.ck,p.parameters?.mn,p.parameters?.mx,
      ...(p.type === 'PitchCorrectionPlugin' ? [p.parameters?.mv,p.parameters?.mw] : []),
      ...(isSampler(p.type) ? [p.parameters?.sf || '',p.parameters?.mco || 0] : []),
      ...(isPluginHostType(p.type) ? [p.parameters?.cid,p.parameters?.kd,p.parameters?.mco || 0,p.unavailable === true] : [])]);
  }
  // Post the stored body of every hosted node whose revision this port has not sent yet.
  syncPluginHostStates(plugins) {
    const m = this.manager;
    const parallel = m._parallelActive || m._parallelPreparing;
    const source = this.branch ? m.pipelineB : parallel ? m.pipelineA : m.pipeline;
    for (const data of plugins) {
      if (!isPluginHostType(data.type) || data.unavailable === true) continue;
      const rev = data.stateRev ?? 0;
      if (this.pluginHostSent.get(data.id) === rev) continue;
      const payload = source?.find(plugin => plugin.id === data.id)?.getStateBytes?.();
      if (payload) this.postMessage({type:'pluginHostSetState',id:data.id,rev,payload});
    }
  }
  describePipeline(plugins, bypass) {
    const m = this.manager;
    const described = describeEnginePipeline(plugins,m.audioContext.sampleRate,m.getOutputChannelCount(),bypass,
      this.advertisedKernels);
    const types = new Map(), routing = new Map();
    const effects = plugins.filter(plugin => plugin.type !== 'SectionPlugin');
    for (const [index,item] of described.items.entries()) {
      types.set(item.id,item.type);
      routing.set(item.id,this.routeKey(effects[index],item.skip));
    }
    return {...described,types,routing};
  }
  checkCapacity(items) {
    if (fitsNativeInstanceLimit(items)) return true;
    globalThis.window?.uiManager?.setError('error.pipelineTooLarge',true);
    return false;
  }
  configure(plugins, masterBypass, gate = false, fallback) {
    if (this.closed) return;
    const m = this.manager;
    const parallel = m._parallelActive || m._parallelPreparing;
    const primary = !this.branch && !parallel;
    plugins ??= m._buildBlindPluginData(this.branch ? m.pipelineB : parallel ? m.pipelineA : m.pipeline);
    const bypass = primary ? Boolean(masterBypass ?? m.masterBypass) : false;
    const {items,active,nodes,types,routing} = this.describePipeline(plugins,bypass);
    if (!this.checkCapacity(items)) {
      if (primary && !fallback) m.nativePipelineCapacityRejected?.(this,bypass);
      return false;
    }
    const {records, ...binary} = packRecords(items,encodeDspPipelineDescriptor(nodes,m.getOutputChannelCount()));
    // Resize Pitch Correction buffers on the control thread while the stream is gated.
    gate ||= items.some(({id,type}) => type === 'PitchCorrectionPlugin' &&
      this.types?.get(id) === type && this.routing.get(id) !== routing.get(id));
    this.types = types;
    this.routing = routing;
    this.pluginHostNodes = items.filter(item => isPluginHostType(item.type) && !item.skip).map(item => item.id);
    // The sidecar keeps state copies for skipped hosted nodes, but drops them on removal.
    for (const id of this.pluginHostSent.keys()) {
      if (!isPluginHostType(types.get(id))) this.pluginHostSent.delete(id);
    }
    for (const id of this.pluginHostStates.keys()) {
      if (!this.pluginHostNodes.includes(id)) this.pluginHostStates.delete(id);
    }
    const revision = ++this.revision;
    if (primary) {
      // A rejected edit can leave the renderer and the playing pipeline on different revisions.
      const graph = {pluginData:[...plugins],plugins:fallback?.plugins ?? [...(m.pipeline || [])],bypass,
        playable:fallback?.playable ?? (m.outputStartupComplete === true || items.length > 0)};
      this.submittedGraph = graph;
      this.pendingGraphs.set(revision,graph);
    }
    for (const item of active) {
      this.receive({pluginId:item.id,sampleRate:m.audioContext.sampleRate});
      this.receive({type:'dspExecutionState',pluginId:item.id,pluginType:item.type,generation:revision,
        sampleRate:m.audioContext.sampleRate,state:item.reason ? 'bypassed':'active',reason:item.reason});
    }
    m.send({type:'configurePipeline',branch:this.branch,revision,plugins:records,gate,masterBypass:bypass,...binary});
    this.syncPluginHostStates(plugins);
    return true;
  }
}
