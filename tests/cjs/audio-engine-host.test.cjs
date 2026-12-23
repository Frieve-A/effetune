'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough, Readable } = require('node:stream');
const { AudioEngineHost, executablePaths, SHUTDOWN_MS } = require('../../electron/audio-engine-host.cjs');
const { kinds, encodeFrame, frameReader, instrumentFrames, CHUNK_BYTES } = require('../../electron/audio-engine-protocol.cjs');
const { registerAudioEngineIpc } = require('../../electron/audio-engine-ipc.cjs');

class Port extends EventEmitter {
  start() { this.started = true; }
  close() { this.closed = true; }
  postMessage(message) { this.emit('sent',message); }
}

function childProcess() {
  const child = Object.assign(new EventEmitter(),{pid:101,exitCode:null,
    stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
  child.finish = code => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.stdout.end();
    child.emit('close',code,null);
  };
  child.kill = () => child.finish(1);
  child.stdin.on('finish',() => child.finish(0));
  return child;
}

test('native host splits framed control, feed, network and telemetry and reports a child exit', async () => {
  const { redactDiagnosticText } = await import('../../js/diagnostics/diagnostic-redaction.js');
  const child = childProcess(), control = new Port(), feed = new Port();
  const host = new AudioEngineHost({root:'.',platform:'win32',arch:'arm64',testBackend:'null',
    redactDiagnosticText,diagnostic() {},processFactory(_executable,args,options) {
      assert.deepEqual(args,['--backend','null']);
      assert.equal(options.shell,false);
      child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['null']}));
      return child;
    }});
  const read = frameReader(child.stdin);
  await host.start('wasapi',control,feed);
  assert.equal((await read()).message.type,'hello');
  const ready = once(control,'sent');
  child.stdout.write(encodeFrame(kinds.control,{type:'dspReady',endpointEpoch:41}));
  await ready;
  const network = host.attachNetwork();
  network.start();
  assert.deepEqual((await read()).message,{type:'setNetworkOutputPort',attached:true,endpointEpoch:41});
  feed.emit('message',{data:{type:'feed',attachment:Uint8Array.of(1,2).buffer}});
  assert.deepEqual((await read()).attachment,Buffer.from([1,2]));
  feed.emit('message',{data:{type:'feedSilence'}});
  assert.equal((await read()).kind,kinds.control);
  const packet = once(network,'message');
  child.stdout.write(encodeFrame(kinds.network,{type:'networkOutputPacket'},Buffer.from([7])));
  assert.deepEqual(new Uint8Array((await packet)[0].data.data),Uint8Array.of(7));
  network.postMessage({type:'pcm-ack',sourceEpoch:2,sourceFrame:512});
  assert.deepEqual((await read()).message,{type:'pcm-ack',sourceEpoch:2,sourceFrame:512,endpointEpoch:41});
  const replacement = host.attachNetwork();
  replacement.start();
  assert.equal((await read()).message.type,'setNetworkOutputPort');
  network.postMessage({type:'pcm-ack',sourceEpoch:2,sourceFrame:1024});
  replacement.postMessage({type:'pcm-ack',sourceEpoch:3,sourceFrame:0});
  assert.deepEqual((await read()).message,{type:'pcm-ack',sourceEpoch:3,sourceFrame:0,endpointEpoch:41});
  const telemetry = once(control,'sent');
  child.stdout.write(encodeFrame(kinds.telemetry,{type:'dspTelemetry'},Buffer.from([3])));
  const [message] = await telemetry;
  assert.equal(message.recycle,false);
  assert.deepEqual(new Uint8Array(message.packet),Uint8Array.of(3));
  const bytes = new Uint8Array(4 * 1024 * 1024 + 1);
  bytes[bytes.length - 1] = 31;
  control.emit('message',{data:{type:'setPluginAsset',branch:1,pluginId:42,slot:0,attachment:bytes.buffer}});
  assert.ok(host.active.blocked);
  control.emit('message',{data:{type:'requestDspLatency'}});
  feed.emit('message',{data:{type:'feed',attachment:Uint8Array.of(11).buffer}});
  feed.emit('message',{data:{type:'feedSilence'}});
  const begin = (await read()).message;
  assert.equal(begin.type,'beginPluginAsset');
  assert.equal(begin.byteLength,bytes.length);
  const first = await read();
  assert.deepEqual((await read()).attachment,Buffer.from([11]));
  assert.equal((await read()).message.type,'feedSilence');
  const last = await read();
  assert.equal(first.message.transferId,begin.transferId);
  assert.equal(first.attachment.length,bytes.length - 1);
  assert.equal(last.message.offset,first.attachment.length);
  assert.equal(last.attachment[0],31);
  assert.equal((await read()).message.type,'finishPluginAsset');
  assert.equal((await read()).message.type,'requestDspLatency');
  assert.equal(host.active.droppedFeed,0);
  const failed = once(control,'sent');
  child.stderr.write('Failed to open /home/listener/private.wav\n');
  child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  child.finish(7);
  assert.equal((await failed)[0].type,'engineFailure');
  assert.equal(host.active,null);
  assert.ok(control.closed && feed.closed);
  assert.equal(host.lastExit.variant, 'single');
  assert.equal(host.lastExit.exitCode, 7);
  assert.equal(host.lastExit.stderr, 'Failed to open <path>\n');
});

test('sidecar diagnostic stderr excludes lines cut by the history limit across chunks', async () => {
  const { redactDiagnosticText } = await import('../../js/diagnostics/diagnostic-redaction.js');
  const suffix = 'Private.wav\n';
  const lastLine = 'Failed to open /home/listener/other.wav\n';
  const filler = 'x'.repeat(4096 - suffix.length - lastLine.length - 1) + '\n';
  for (const chunks of [
    ['Failed to open /home/listener/', suffix + filler + lastLine],
    ['x'.repeat(4097), 'Private.wav', '\n' + lastLine]
  ]) {
    const child = childProcess(), control = new Port();
    const host = new AudioEngineHost({root:'.',platform:'win32',arch:'arm64',redactDiagnosticText,
      diagnostic() {},processFactory() {
        child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['null']}));
        return child;
      }});
    await host.start('null', control, new Port());
    for (const chunk of chunks) child.stderr.write(chunk);
    const failed = once(control, 'sent');
    child.finish(7);
    await failed;
    assert.equal(host.lastExit.stderr.includes('Private.wav'), false);
    assert.ok(host.lastExit.stderr.endsWith('Failed to open <path>\n'));
    assert.ok(Buffer.byteLength(host.lastExit.stderr) <= 4096);
  }
});

test('a navigation can cancel startup before a child spawns',async () => {
  let launches = 0;
  const host = new AudioEngineHost({root:'.',platform:'win32',diagnostic() {},
    processFactory() { ++launches; return childProcess(); }});
  const control = new Port(), feed = new Port();
  const pending = host.start('wasapi',control,feed);
  await host.stop();
  await assert.rejects(pending,/cancelled/);
  assert.equal(launches,0);
  assert.equal(host.active,null);
  assert.ok(control.closed && feed.closed);
});

test('Mac App Audio binds handles, delayed consent and physical output acknowledgements to one child', async t => {
  const child = childProcess(), control = new Port(), feed = new Port();
  const ui = [];
  control.on('sent', message => ui.push(message));
  const host = new AudioEngineHost({root:'.',platform:'darwin',arch:'arm64',diagnostic() {},
    processFactory() {
      child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['miniaudio'],processTap:true}));
      return child;
    }});
  t.after(() => host.stop());
  const read = frameReader(child.stdin);
  const emit = message => child.stdout.write(encodeFrame(kinds.control,message));
  await host.start('miniaudio',control,feed);
  assert.equal((await read()).message.type,'hello');
  const capture = host.active.appAudio;
  const list = async () => {
    const listed = capture.list();
    const {requestId} = (await read()).message;
    emit({type:'tapApps',requestId,apps:[{token:'engine-secret',name:'Player',outputName:'DAC',sameOutput:true,pid:37}]});
    const [app] = await listed;
    assert.equal(app.pid,undefined);
    assert.notEqual(app.token,'engine-secret');
    return app.token;
  };
  const state = (generation,state,reason) => ({type:'inputState',source:'processTap',generation,state,reason});
  const tick = () => new Promise(resolve => setImmediate(resolve));
  emit({type:'sessionState',state:'open',outputGeneration:42});
  emit({type:'networkDelayApplied',branch:1,requestId:0,outputGeneration:42,localEnabled:true});
  emit({type:'networkDelayApplied',requestId:0,outputGeneration:41,localEnabled:true});
  await tick();
  assert.equal(capture.select(await list()).reason,'localDisabled');
  emit({type:'networkDelayApplied',requestId:0,outputGeneration:42,localEnabled:true});
  const stale = await list();
  assert.notEqual(await list(),stale);
  assert.equal(capture.select(stale).ok,false);
  const {generation} = capture.select(await list());
  assert.deepEqual((await read()).message,{type:'prepareTap',token:'engine-secret',generation});
  const stopped = capture.stop();
  assert.deepEqual((await read()).message,{type:'stopTap',generation});
  emit({type:'tapPrepared',generation});
  for (const type of ['listTapApps','watchTapApp','prepareTap','startTap','stopTap'])
    control.emit('message',{data:{type,generation}});
  emit(state(generation,'stopped'));
  assert.deepEqual(await stopped,{ok:true});
  const next = capture.select(await list()).generation;
  assert.equal((await read()).message.type,'prepareTap');
  emit({type:'tapPrepared',generation});
  emit({type:'tapPrepared',generation:next});
  assert.deepEqual((await read()).message,{type:'startTap',generation:next});
  emit(state(next,'processing'));
  await tick();
  assert.equal(ui.at(-1).state,'processing');
  host.localPlaybackEnabled = false;
  const off = capture.localIntentChanged(false);
  assert.deepEqual((await read()).message,{type:'stopTap',generation:next,reason:'localDisabled'});
  emit(state(next,'stopped'));
  await off;
  assert.equal(ui.at(-1).reason,'localDisabled');
  host.localPlaybackEnabled = true;
  capture.localIntentChanged(true);
  emit({type:'networkDelayApplied',requestId:0,outputGeneration:42,localEnabled:true});
  assert.equal(capture.select(await list()).reason,'localDisabled');
  control.emit('message',{data:{type:'setNetworkOutputLocalDelay',requestId:8,localEnabled:true}});
  assert.equal((await read()).message.type,'setNetworkOutputLocalDelay');
  emit({type:'networkDelayApplied',requestId:8,outputGeneration:42,localEnabled:true});
  const previousOutput = await list();
  emit({type:'deviceReset',direction:'output'});
  emit({type:'networkDelayApplied',requestId:8,outputGeneration:42,localEnabled:true});
  await tick();
  assert.equal(capture.select(await list()).reason,'localDisabled');
  emit({type:'sessionState',state:'open',outputGeneration:43});
  emit({type:'networkDelayApplied',requestId:0,outputGeneration:43,localEnabled:true});
  emit({type:'networkDelayApplied',requestId:8,outputGeneration:42,localEnabled:true});
  await tick();
  assert.equal(capture.select(previousOutput).reason,'reselect');
  assert.equal(capture.select(await list()).reason,'localDisabled');
  control.emit('message',{data:{type:'setNetworkOutputLocalDelay',requestId:9,localEnabled:true}});
  await read();
  emit({type:'networkDelayApplied',requestId:9,outputGeneration:43,localEnabled:true});
  assert.equal(capture.select(await list()).ok,true);
  await read();
  // Private reports stay in main even after untrusted commands and old responses.
  assert.ok(!ui.some(message => ['tapApps','tapPrepared'].includes(message.type) || message.token || message.pid));
});

test('App Audio restores the installed app across launches and replaces or forgets only the chosen target', async () => {
  const {AppAudioSession} = require('../../electron/app-audio-session.cjs');
  const messages = [], ui = [];
  let saved = {identity:'signed-A',name:'A',outputName:'Old DAC'};
  const open = () => {
    const session = new AppAudioSession({send:m => messages.push(m), notify:m => ui.push(m),
      localEnabled:() => true, targetStore:{load:() => saved, save:target => { saved = target; }}});
    session.receive({type:'sessionState',state:'open',outputGeneration:4});
    session.receive({type:'networkDelayApplied',outputGeneration:4,requestId:0,localEnabled:true});
    return session;
  };
  const terminal = (session, generation, reason) => session.receive({
    type:'inputState',source:'processTap',generation,state:'failed',reason});
  const match = (session, requestId, token) => session.receive({type:'tapMatch',requestId,
    token, incarnation:token,name:'A',outputName:'New DAC'});
  const session = open();
  session.restore();
  assert.equal(ui.at(-1).state,'waiting');
  const {requestId:firstWatch} = messages.at(-1);
  session.localIntentChanged(false);
  match(session,firstWatch,'stale');
  assert.equal(messages.at(-1).requestId,0);
  session.localIntentChanged(true);
  session.outgoing({type:'setNetworkOutputLocalDelay',requestId:3,localEnabled:true});
  session.receive({type:'networkDelayApplied',outputGeneration:4,requestId:3,localEnabled:true});
  const {requestId:watch} = messages.at(-1);
  assert.notEqual(watch,firstWatch);
  match(session,firstWatch,'stale');
  assert.equal(messages.at(-1).type,'watchTapApp');
  const listing = session.list();
  session.receive({type:'tapApps',requestId:messages.at(-1).requestId,apps:[
    {name:'B',token:'manual',sameOutput:true,identity:'signed-B',outputName:'New DAC'}]});
  const [b] = await listing;
  assert.deepEqual(Object.keys(b).sort(),['name','outputName','sameOutput','token']);
  match(session,watch,'new-launch');
  const gen = messages.at(-1).generation;
  assert.equal(messages.at(-1).token,'new-launch');
  assert.equal(saved.blocked,'unconfirmed');
  assert.equal(open().restore().reason,'unconfirmed');
  session.receive({type:'tapPrepared',generation:gen});
  // A main/renderer restart after registration must not require another manual selection.
  const reloaded = open();
  assert.equal(reloaded.restore().ok,true);
  assert.equal(messages.at(-1).type,'watchTapApp');
  assert.equal(messages.at(-1).identity,'signed-A');
  match(reloaded,messages.at(-1).requestId,'second-launch');
  const retiringGeneration = reloaded.current.generation;
  const retired = reloaded.retire();
  reloaded.receive({type:'inputState',source:'processTap',generation:retiringGeneration,state:'stopped',reason:'cancelled'});
  await retired;
  assert.equal(open().restore().ok,true, 'confirmed normal teardown must leave a restorable selection');
  session.receive({type:'inputState',source:'processTap',generation:gen,state:'processing'});
  assert.deepEqual(saved,{identity:'signed-A',name:'A',outputName:'New DAC'});
  terminal(session,gen,'targetEnded');
  const staleWatch = messages.at(-1).requestId;
  const {generation:next} = session.select(b.token);
  assert.equal(messages.at(-1).token,'manual');
  match(session,staleWatch,'late-A');
  assert.equal(messages.at(-1).generation,next);
  terminal(session,next,'permissionDenied');
  assert.equal(saved.blocked,'permissionDenied');
  assert.equal(saved.identity,'signed-B');
  const restored = open(), previous = messages.length;
  assert.equal(restored.restore().ok,false);
  assert.equal(messages.length,previous);
  assert.equal(ui.at(-1).reason,'permissionDenied');
  await restored.stop();
  assert.equal(saved,null);
  assert.equal(open().restore().ok,false);
});

test('App Audio waits for the active player to release before preparing a refreshed selection', async t => {
  const { AppAudioSession } = require('../../electron/app-audio-session.cjs');
  const commands = [], states = [];
  const session = new AppAudioSession({
    send: command => commands.push(command),
    notify: state => states.push(state),
    localEnabled: () => true,
  });
  t.after(() => session.ownerExited());
  session.receive({type:'sessionState', state:'open', outputGeneration:1});
  session.receive({type:'networkDelayApplied', requestId:0, outputGeneration:1, localEnabled:true});
  const list = async name => {
    const listed = session.list();
    const {requestId} = commands.at(-1);
    session.receive({type:'tapApps', requestId, apps:[
      {token:name, name, outputName:'DAC', sameOutput:true},
    ]});
    return (await listed)[0].token;
  };
  const report = (generation, state) => session.receive({type:'inputState', source:'processTap', generation, state});
  const {generation} = session.select(await list('Player A'));
  session.receive({type:'tapPrepared', generation});
  report(generation, 'processing');
  assert.equal(states.at(-1).state, 'processing');

  const second = await list('Player B');
  const before = commands.length;
  const switching = session.select(second);
  report(generation - 1, 'stopped');
  await new Promise(resolve => setImmediate(resolve));
  const stop = {type:'stopTap', generation};
  assert.deepEqual(commands.slice(before), [stop]);
  assert.equal(states.at(-1).state, 'stopping');
  assert.equal(states.at(-1).name, 'Player A');

  report(generation, 'stopped');
  const result = await switching;
  assert.equal(result.ok, true);
  assert.ok(result.generation > generation);
  assert.deepEqual(commands.slice(before), [stop, {type:'prepareTap', generation:result.generation, token:'Player B'}]);
});

test('an old Mac engine never offers App Audio and private commands cannot reach its pipe',async t => {
  const child = childProcess(), control = new Port();
  const host = new AudioEngineHost({root:'.',platform:'darwin',arch:'arm64',diagnostic() {},
    processFactory() {
      child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['miniaudio']}));
      return child;
    }});
  t.after(() => host.stop());
  await host.start('miniaudio',control,new Port());
  assert.equal(host.active.appAudio,undefined);
  const read = frameReader(child.stdin);
  await read();
  control.emit('message',{data:{type:'startTap',generation:1}});
  control.emit('message',{data:{type:'userActivity'}});
  assert.equal((await read()).message.type,'userActivity');
});

test('unconfirmed App Audio cleanup holds the next local setting until the owning process dies',async t => {
  const child = childProcess(), control = new Port(), exits = [];
  child.stdin.removeAllListeners('finish');
  child.kill = signal => { exits.push(signal); return true; };
  const host = new AudioEngineHost({root:'.',platform:'darwin',arch:'arm64',diagnostic() {},
    processFactory() {
      child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['miniaudio'],processTap:true}));
      return child;
    }});
  t.after(async () => { child.finish(1); await host.stop(); });
  await host.start('miniaudio',control,new Port());
  const capture = host.active.appAudio;
  capture.current = {generation:3,state:'processing',app:{name:'Player',outputName:'DAC'}};
  let released = false;
  const stopping = capture.localIntentChanged(false).then(() => { released = true; });
  child.stdout.write(encodeFrame(kinds.control,{type:'inputState',source:'processTap',generation:3,
    state:'failed',reason:'stopUnconfirmed'}));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(exits,['SIGKILL']);
  assert.equal(host.active,null);
  assert.equal(released,false);
  const retiredOwner = host.appAudioOwnerExit;
  assert.ok(retiredOwner);
  child.finish(1);
  await stopping;
  assert.equal(released,true);
  assert.deepEqual(await retiredOwner,{ok:true});
  assert.equal(host.appAudioOwnerExit,null);
});

test('cancelling a stalled consent request replaces only the child that actually exits',async t => {
  const child = childProcess(), control = new Port(), notices = [];
  child.stdin.removeAllListeners('finish');
  let killed;
  const kill = new Promise(resolve => { killed = resolve; });
  child.kill = killed;
  control.on('sent',m => notices.push(m));
  const host = new AudioEngineHost({root:'.',platform:'darwin',arch:'arm64',diagnostic() {},
    processFactory() {
      child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['miniaudio'],processTap:true}));
      return child;
    }});
  t.after(async () => { child.finish(1); await host.stop(); });
  await host.start('miniaudio',control,new Port());
  const capture = host.active.appAudio;
  capture.current = {generation:1,state:'preparing',app:{name:'Player',outputName:'DAC'}};
  let released = false;
  const stopped = capture.stop().then(result => { released = true; return result; });
  assert.equal(await kill,'SIGKILL');
  assert.equal(released,false);
  assert.deepEqual(notices.map(m => m.type),['inputState','appAudioOwnerRetiring']);
  assert.equal(notices[1].reason,'cancelled');
  child.finish(1);
  assert.deepEqual(await stopped,{ok:true,restartRequired:true});
  assert.deepEqual(await capture.stop(),{ok:true,restartRequired:true});
});

test('sidecar failure releases native capture only after the process closes',async () => {
  const child = childProcess();
  child.stdin.removeAllListeners('finish');
  const messages = [];
  const control = new Port();
  control.on('sent',m => messages.push(m.type));
  const host = new AudioEngineHost({root:'.',platform:'win32',arch:'arm64',diagnostic() {},
    onSessionExit:() => messages.push('restore'),processFactory() {
      child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['null']}));
      return child;
    }});
  await host.start('null',control,new Port(),new Port());
  host.fail(host.active,new Error('device disconnected'));
  assert.deepEqual(messages,['engineFailure']);
  child.finish(1);
  await host.stopping;
  assert.deepEqual(messages,['engineFailure','restore']);
});

test('a failed VST 3 preset write settles pending requests and bounds shutdown', { timeout: 3000 }, async t => {
  const child = childProcess(), control = new Port(), feed = new Port();
  const diagnostics = [];
  const host = new AudioEngineHost({ root: '.', platform: 'linux', arch: 'arm64',
    diagnostic: (...args) => diagnostics.push(args), processFactory() {
      child.stdout.write(encodeFrame(kinds.control, { type: 'hello', version: 1, backends: ['null'] }));
      return child;
    } });
  t.after(async () => {
    child.finish(1);
    await host.stop();
  });
  const read = frameReader(child.stdin);
  await host.start('null', control, feed);
  await read();

  child.stdin.removeAllListeners('finish');
  t.mock.method(child, 'kill', () => child.emit('kill'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = host.pluginHostRequest({ type: 'pluginHostPresetExport', id: 1 });
  assert.equal((await read()).message.id, 1);

  const error = new Error('Preset pipe closed');
  t.mock.method(child.stdin, 'write', () => { throw error; });
  const failure = once(control, 'sent');
  assert.equal(await host.pluginHostRequest({ type: 'pluginHostPresetImport', id: 2 }, Uint8Array.of(7)), null);
  assert.equal(await pending, null);
  assert.deepEqual(await failure, [{ type: 'engineFailure', reason: 'stopped' }]);
  assert.ok(control.closed && feed.closed);
  assert.deepEqual(diagnostics, [['Audio engine stopped:', error]]);

  const stopped = host.stop();
  const killed = once(child, 'kill');
  t.mock.timers.tick(SHUTDOWN_MS);
  await killed;
  t.mock.timers.tick(SHUTDOWN_MS);
  await stopped;
  assert.equal(host.stopping, null);
  assert.equal(diagnostics[1][0], 'Audio engine shutdown:');
  assert.match(diagnostics[1][1].message, /timed out/);
});

test('ASIO starts only on Windows and its control panel is owned by the main window',async () => {
  const child = childProcess(), feed = new Port(), control = new Port();
  let args;
  const editorOwner = () => { const handle = Buffer.alloc(8); handle.writeBigUInt64LE(42n); return handle; };
  const host = new AudioEngineHost({root:'.',platform:'win32',arch:'arm64',diagnostic() {},
    processFactory(_file,launchArgs) {
      args = launchArgs;
      child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['asio']}));
      return child;
    }});
  host.editorOwner = editorOwner;
  await host.start('asio',control,feed);
  assert.equal(args[args.indexOf('--backend') + 1],'asio');
  const read = frameReader(child.stdin);
  assert.equal((await read()).message.type,'hello');
  control.emit('message',{data:{type:'asioControlPanel',open:true,owner:'7'}});
  const {message} = await read();
  assert.deepEqual([message.type,message.owner],['asioControlPanel','42']);
  await host.stop();
  const linux = new AudioEngineHost({root:'.',platform:'linux',diagnostic() {},processFactory:childProcess});
  await assert.rejects(linux.start('asio',new Port(),new Port()));
});

test('the feed survives ordinary pipe backpressure and drops only after reaching its bounded queue',async () => {
  const child = childProcess(), feed = new Port();
  const host = new AudioEngineHost({root:'.',platform:'win32',arch:'arm64',testBackend:'null',diagnostic() {},
    processFactory() {
      child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['null']}));
      return child;
    }});
  await host.start('wasapi',new Port(),feed);
  const read = frameReader(child.stdin);
  assert.equal((await read()).message.type,'hello');
  const block = new Uint8Array(128 * 1024);
  const send = sequence => feed.emit('message',{data:{type:'feed',sequence,attachment:block.buffer}});
  send(0);
  assert.equal(host.active.blocked,true);
  send(1);
  assert.equal(host.active.droppedFeed,0);
  for (let i = 2; i < 16; ++i) send(i);
  const dropped = host.active.droppedFeed;
  assert.ok(dropped > 0 && dropped < 14);
  for (let i = 0; i < 16 - dropped; ++i) assert.equal((await read()).message.sequence,i);
  await host.stop();
  assert.equal(host.lastExit.droppedFeedPackets, dropped);
  assert.equal(host.lastExit.exitCode, 0);
});

test('file PCM keeps its own byte budget and stays ordered with its controls during feed backpressure',async () => {
  const child = childProcess(), feed = new Port(), file = new Port();
  const host = new AudioEngineHost({root:'.',platform:'win32',arch:'arm64',diagnostic() {},
    processFactory() {
      child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['null']}));
      return child;
    }});
  await host.start('null',new Port(),feed,file);
  try {
    const read = frameReader(child.stdin);
    assert.equal((await read()).message.type,'hello');
    for (let sequence = 0; sequence < 16; ++sequence) {
      feed.emit('message',{data:{type:'feed',sequence,attachment:new ArrayBuffer(128 * 1024)}});
    }
    assert.ok(host.active.droppedFeed > 0);
    file.emit('message',{data:{type:'fileStart',generation:1,track:1}});
    for (let sequence = 0; sequence < 4; ++sequence) {
      file.emit('message',{data:{type:'feed',generation:1,track:1,sequence,attachment:new ArrayBuffer(64 * 1024)}});
    }
    file.emit('message',{data:{type:'fileEnd',generation:1,track:1}});
    assert.equal(host.active.fileBytes,256 * 1024);
    for (let i = 0; i < 16 - host.active.droppedFeed; ++i) {
      assert.equal((await read()).message.sequence,i);
    }
    assert.equal((await read()).message.type,'fileStart');
    for (let sequence = 0; sequence < 4; ++sequence) {
      const frame = await read();
      assert.equal(frame.kind,kinds.feed);
      assert.equal(frame.message.stream,'file');
      assert.equal(frame.message.sequence,sequence);
    }
    assert.equal((await read()).message.type,'fileEnd');
    assert.equal(host.active.fileBytes,0);
  } finally {
    await host.stop();
  }
});

test('a new file generation drops unsent stale PCM instead of overflowing during a stdin stall',async () => {
  const child = childProcess(), feed = new Port(), file = new Port();
  const host = new AudioEngineHost({root:'.',platform:'win32',arch:'arm64',diagnostic() {},
    processFactory() {
      child.stdout.write(encodeFrame(kinds.control,{type:'hello',version:1,backends:['null']}));
      return child;
    }});
  await host.start('null',new Port(),feed,file);
  try {
    const read = frameReader(child.stdin);
    assert.equal((await read()).message.type,'hello');
    feed.emit('message',{data:{type:'feed',sequence:0,attachment:new ArrayBuffer(128 * 1024)}});
    assert.equal(host.active.blocked,true);
    // Each seek restarts the renderer's 256 KiB window while the pipe is still stalled.
    for (let generation = 1; generation <= 3; ++generation) {
      file.emit('message',{data:{type:'fileStart',generation,track:1}});
      for (let sequence = 0; sequence < 4; ++sequence) {
        file.emit('message',{data:{type:'feed',generation,track:1,sequence,attachment:new ArrayBuffer(64 * 1024)}});
      }
    }
    assert.equal(host.active?.ended,false);
    assert.equal(host.active.fileBytes,256 * 1024);
    assert.equal((await read()).message.sequence,0);
    for (let generation = 1; generation <= 3; ++generation) {
      const start = await read();
      assert.deepEqual([start.message.type,start.message.generation],['fileStart',generation]);
    }
    for (let sequence = 0; sequence < 4; ++sequence) {
      const frame = await read();
      assert.deepEqual([frame.message.generation,frame.message.sequence],[3,sequence]);
    }
  } finally {
    await host.stop();
  }
});

test('only an unsupported x64 CPU retries the baseline binary for enumeration',async () => {
  for (const [exitCode,count] of [[78,2],[1,1]]) {
    const attempts = [];
    const host = new AudioEngineHost({platform:'linux',arch:'x64',resources:'/app/resources',diagnostic() {},
      processFactory(file,args) {
        attempts.push(file);
        assert.deepEqual(args,['--list-devices','--backend','miniaudio']);
        const child = childProcess();
        queueMicrotask(() => {
          if (attempts.length === 1) return child.finish(exitCode);
          child.stdout.write(JSON.stringify({inputs:[],outputs:[{id:'speaker'}]}));
          child.finish(0);
        });
        return child;
      }});
    if (exitCode === 78) assert.deepEqual((await host.list('miniaudio')).outputs,[{id:'speaker'}]);
    else await assert.rejects(host.list('miniaudio'),/enumeration/);
    assert.equal(attempts.length,count);
    assert.deepEqual(attempts,executablePaths({platform:'linux',arch:'x64',resources:'/app/resources'}).slice(0,count));
  }
});

test('framed reads reject truncated headers and bodies and parse arbitrary stream boundaries', async () => {
  const original = encodeFrame(kinds.telemetry,{type:'dspTelemetry'},Buffer.from([1,2,3]));
  const read = frameReader(Readable.from([...original].map(byte => Buffer.from([byte]))));
  assert.deepEqual((await read()).attachment,Buffer.from([1,2,3]));
  assert.equal(await read(),null);
  for (const bytes of [Buffer.from([4,0,0,0]),original.subarray(0,2),original.subarray(0,-1)]) {
    await assert.rejects(frameReader(Readable.from([bytes])));
  }
});

test('instrument checkpoint frames reassemble in order and reject incomplete transfers',async () => {
  const bytes = Buffer.alloc(CHUNK_BYTES + 17,41);
  bytes[CHUNK_BYTES] = 18;
  const message = {type:'midiCheckpoints',checkpoints:[{pluginId:5,byteOffset:0,byteLength:bytes.length}]};
  const frames = [...instrumentFrames(message,bytes)];
  assert.equal(frames.length,2);
  const read = frameReader(Readable.from(frames));
  const result = await read();
  assert.deepEqual(result.message,message);
  assert.deepEqual(result.attachment,bytes);
  assert.equal(await read(),null);
  await assert.rejects(frameReader(Readable.from(frames.slice(0,1)))(),/chunk/);
});

test('VST 3 state bodies and preset files reassemble from attachment parts',async () => {
  const bytes = Buffer.alloc(2*CHUNK_BYTES + 5,7);
  bytes[CHUNK_BYTES+1] = 9;
  for (const type of ['pluginHostSetState','pluginHostStateBody','pluginHostPresetImport','pluginHostPresetData']) {
    const message = {type,id:3,requestId:4};
    const frames = [...instrumentFrames(message,bytes)];
    assert.equal(frames.length,3);
    const result = await frameReader(Readable.from(frames))();
    assert.deepEqual(result.message,message);
    assert.deepEqual(result.attachment,bytes);
  }
  const other = [...instrumentFrames({type:'pluginHostParams',id:3},bytes)];
  await assert.rejects(frameReader(Readable.from(other))(),/Invalid instrument attachment/);
});

test('only the main frame owns the driver and a full navigation releases its ports', async () => {
  const ipcMain = new EventEmitter(), handlers = new Map();
  ipcMain.handle = (name,fn) => handlers.set(name,fn);
  ipcMain.removeHandler = name => handlers.delete(name);
  const contents = Object.assign(new EventEmitter(),{mainFrame:{},postMessage(channel,{token,variant},ports) {
    assert.equal(channel,'audio-engine:ports');
    assert.equal(token,'a'.repeat(36));
    assert.equal(variant,'baseline');
    assert.equal(ports.length,3);
  }});
  const host = {stopCount:0,stop() { ++this.stopCount; },available:()=>true,
    async start(driver) { assert.equal(driver,'null'); this.started = true; return 'baseline'; },diagnostic() {}};
  class Channel { constructor() { this.port1 = new Port(); this.port2 = new Port(); } }
  const dispose = registerAudioEngineIpc({ipcMain,MessageChannelMain:Channel,host,
    getMainWindow:()=>({webContents:contents}),loadDriver:()=> 'wasapi'});
  const event = {sender:contents,senderFrame:contents.mainFrame};
  const start = handlers.get('audio-engine:start'), token = 'a'.repeat(36);
  assert.deepEqual(start({...event,senderFrame:{}},'wasapi',token),{ok:false});
  assert.deepEqual(await start(event,'wasapi','bad'),{ok:false});
  assert.equal(handlers.get('audio-engine:available')(event),true);
  assert.equal(host.started,undefined);
  assert.equal((await start(event,'null',token)).ok,true);
  const selectApp = handlers.get('audio-engine:select-app');
  const listApps = handlers.get('audio-engine:list-apps');
  const restoreApp = handlers.get('audio-engine:restore-app');
  const candidates = [{token:'handle', name:'Player', outputName:'DAC', sameOutput:true}];
  const restored = {ok:true, generation:7};
  const calls = [];
  host.active = {appAudio:{
    select: app => ({ok:app === 'handle'}),
    async list() { calls.push('list'); return candidates; },
    restore() { calls.push('restore'); return restored; },
  }};
  const subframe = {...event, senderFrame:{}};
  assert.equal(selectApp(subframe,token,'handle').ok,false);
  assert.equal(selectApp(event,'old-connection','handle').ok,false);
  assert.equal(selectApp(event,token,'handle').ok,true);
  assert.deepEqual(await listApps(subframe,token),{ok:false});
  assert.deepEqual(restoreApp(subframe,token),{ok:false});
  assert.deepEqual(await listApps(event,'old-connection'),[]);
  assert.deepEqual(restoreApp(event,'old-connection'),{ok:false});
  assert.deepEqual(await listApps(event,token),candidates);
  assert.deepEqual(restoreApp(event,token),restored);
  assert.deepEqual(calls,['list','restore']);
  const before = host.stopCount;
  assert.deepEqual(await start(event,'null',token,'old-connection'),{ok:false});
  assert.equal(host.stopCount,before);
  contents.emit('did-start-navigation',{},'file:///app',true,true);
  assert.equal(host.stopCount,before);
  contents.emit('did-start-navigation',{},'file:///app',false,true);
  assert.equal(host.stopCount,before+1);
  assert.equal(selectApp(event,token,'handle').ok,false);
  assert.deepEqual(await listApps(event,token),[]);
  assert.deepEqual(restoreApp(event,token),{ok:false});
  assert.deepEqual(calls,['list','restore']);
  const retired = {stop:async () => retired.releaseResult};
  host.start = async () => { host.active = {appAudio:retired}; return 'baseline'; };
  assert.equal((await start(event,'null',token)).ok,true);
  assert.deepEqual(await start(event,'null',token,token),{ok:false});
  host.active = null;
  retired.releaseResult = {ok:true,restartRequired:true};
  assert.deepEqual(await handlers.get('audio-engine:stop-app')(event,token),retired.releaseResult);
  assert.equal((await start(event,'null',token,token)).ok,true);
  host.lastExit = {variant:'single'};
  host.start = async () => {
    host.active = {exitInfo:{variant:'baseline'}};
    await Promise.resolve();
    host.active = null;
    throw new Error('Handshake failed');
  };
  assert.deepEqual(await start(event,'null',token),{ok:false,reason:'unavailable',variant:'baseline'});
  host.start = async () => { throw new Error('No executable attempted'); };
  assert.deepEqual(await start(event,'null',token),{ok:false,reason:'unavailable'});
  dispose();
  assert.equal(handlers.size,0);
});
