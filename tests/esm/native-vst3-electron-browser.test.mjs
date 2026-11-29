import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {builtExecutableDirectory, requireExecutableEnv} from '../../tools/audio-engine-session.mjs';
import {launchNativeAudioFixture, waitForNativeObservation} from '../helpers/native-audio-electron.mjs';

const MIB = 1024 * 1024;
const FAULT = 'EffeTune Test Fault';
const TEST_CLASSES = ['EffeTune Test Fault','EffeTune Test Gain','EffeTune Test Instrument','EffeTune Test Latency'];

// The test plug-ins are built with the C++ tests of any configuration.
function pluginDirectory() {
  const root = path.join(builtExecutableDirectory(),'tests');
  if (!existsSync(root)) return null;
  for (const name of readdirSync(root).sort()) {
    const directory = path.join(root,name,'vst3-test-plugins');
    if (existsSync(path.join(directory,'effetune-test-fault.vst3'))) return directory;
  }
  return null;
}

const vst3Node = page => page.evaluate(() => {
  const Vst3 = window.pluginManager.pluginClasses['VST 3'];
  const plugin = window.audioManager.pipeline.find(candidate => candidate instanceof Vst3);
  return plugin && {id:plugin.id,state:plugin._runtimeState,bytes:plugin.getStateBytes()?.length ?? 0};
});

// Launches the app with a catalog of the test plug-ins and waits until the VST 3 categories list
// them. The standard folders point to an empty folder; macOS and Linux still scan their fixed
// system folders.
async function launchWithTestPlugins(t, env = {}) {
  const plugins = pluginDirectory();
  if (!plugins) {
    const reason = 'Build the native audio engine and its tests first.';
    if (process.env[requireExecutableEnv] === '1') assert.fail(reason);
    t.skip(reason);
    return null;
  }
  const standard = await realpath(await mkdtemp(path.join(os.tmpdir(),'effetune-vst3-standard-')));
  t.after(() => rm(standard,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  const home = process.platform === 'win32' ? {CommonProgramFiles:standard,LOCALAPPDATA:standard} : {HOME:standard};
  const catalog = {version:1,folders:[{id:'e'.repeat(24),path:plugins}],modules:[]};
  // The effect list hides itself when the pipeline does not fit beside it, as in the default
  // 1440-pixel window on a display without a window manager to enlarge it.
  const windowState = {bounds:{width:1920,height:1080}};
  const fixture = await launchNativeAudioFixture(t,{preferences:{outputChannels:4},
    files:{'vst3-catalog.json':JSON.stringify(catalog),'window-state.json':JSON.stringify(windowState)},
    env:{...home,...env}});
  if (!fixture) return null;
  const items = fixture.page.locator('.category-row[data-category^="VST 3"] .plugin-item');
  await items.filter({hasText:FAULT}).waitFor({timeout:30000});
  return {page:fixture.page,items};
}

test('VST 3 catalog classes run in a four-channel native session', {timeout:120000}, async t => {
  const launched = await launchWithTestPlugins(t);
  if (!launched) return;
  const {page,items} = launched;
  assert.equal(await page.evaluate(() => window.audioManager.getOutputChannelCount()),4);

  // The list loads its categories from plugins.txt and the classes from the main process, and
  // files the classes by their subcategories where plugins.txt has the VST 3 category.
  const categories = await page.locator('.plugin-list-content .category-row').evaluateAll(rows =>
    rows.map(row => row.dataset.category));
  // Effect categories, then instrument categories, each alphabetical with Other last.
  const vst3 = categories.slice(categories.indexOf('Spatial') + 1,categories.indexOf('Others'));
  const effects = vst3.filter(name => name.startsWith('VST 3: '));
  const instruments = vst3.filter(name => name.startsWith('VST 3 Instruments: '));
  const ordered = names => [...names.filter(name => !name.endsWith(': Other')).sort((a,b) => a.localeCompare(b,'en',{sensitivity:'base'})),...names.filter(name => name.endsWith(': Other'))];
  assert.deepEqual(vst3,[...ordered(effects),...ordered(instruments)]);
  for (const [category,name] of [['VST 3: Other','EffeTune Test Gain'],['VST 3 Instruments: Synth','EffeTune Test Instrument']]) {
    assert.equal(await page.locator(`.category-row[data-category="${category}"] .plugin-item`).filter({hasText:name}).count(),1,name);
  }
  for (const name of TEST_CLASSES) assert.equal(await items.filter({hasText:name}).count(),1,name);

  await page.locator('#effectSearchButton').click();
  await page.locator('#effectSearchInput').fill('VST');
  for (const name of TEST_CLASSES) assert.equal(await items.filter({hasText:name}).isVisible(),true,name);
  assert.equal(await page.locator('.category-row[data-category="Spatial"]').isVisible(),false);
  await page.locator('#effectSearchButton').click();

  // Record the state of the node and of its status line until it is ready.
  await page.evaluate(() => {
    const Vst3 = window.pluginManager.pluginClasses['VST 3'];
    const trace = window.vst3Trace = {messages:[],samples:[],bodies:[]};
    const handle = Vst3.prototype._handleMessage;
    Vst3.prototype._handleMessage = function (event) {
      handle.call(this,event);
      if (event?.data?.type === 'vst3State' && event.data.id === this.id) trace.messages.push(event.data.state);
    };
    const adopt = Vst3.prototype._adoptStateBody;
    Vst3.prototype._adoptStateBody = function (data) {
      const body = data.attachment ?? data.payload;
      trace.bodies.push({applied:data.applied,rev:this._stateRev,bytes:body?.byteLength ?? 0});
      adopt.call(this,data);
    };
    const sample = () => {
      const plugin = window.audioManager.pipeline.find(candidate => candidate instanceof Vst3);
      const status = plugin?._statusElement;
      if (status?.isConnected) {
        trace.samples.push({state:plugin._runtimeState,text:status.textContent,ui:status.dataset.state});
      }
      if (plugin?._runtimeState !== 'ready') requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await items.filter({hasText:FAULT}).dblclick();
  const node = await waitForNativeObservation(() => vst3Node(page),current => current?.state === 'ready',
    {timeout:30000,description:'The VST 3 node did not become ready'});
  const trace = await page.evaluate(() => window.vst3Trace);
  assert.equal(trace.messages.includes('channels'),false,`States: ${trace.messages.join(', ')}`);
  assert.equal(trace.messages.at(-1),'ready');
  assert.ok(trace.samples.length > 0);
  for (const {state,text,ui} of trace.samples) {
    if (state === 'loading') assert.deepEqual({text,ui},{text:'Loading the plug-in...',ui:'preparing'});
    if (state === 'ready') assert.deepEqual({text,ui},{text:'',ui:'ready'});
    assert.notEqual(state,'channels');
  }

  // A state body above the 4 MB frame part size crosses the engine in parts both ways.
  const fetched = () => page.evaluate(async () => {
    const Vst3 = window.pluginManager.pluginClasses['VST 3'];
    const plugin = window.audioManager.pipeline.find(candidate => candidate instanceof Vst3);
    await plugin.fetchStateBody();
    return {bytes:plugin.getStateBytes()?.length ?? 0,body:window.vst3Trace.bodies.at(-1),rev:plugin._stateRev};
  });
  await page.evaluate(id => window.workletNode.port.postMessage({type:'vst3SetParam',id,pid:4,value:.75,end:true}),
    node.id);
  const large = await waitForNativeObservation(fetched,current => current.bytes > 6 * MIB,
    {timeout:15000,polling:200,description:'The padded state body did not arrive'});
  assert.equal(large.body.bytes,large.bytes);
  const body = await page.evaluate(() => {
    const Vst3 = window.pluginManager.pluginClasses['VST 3'];
    const plugin = window.audioManager.pipeline.find(candidate => candidate instanceof Vst3);
    window.vst3LargeBody = plugin.st;
    plugin.setParameters({st:''});
    return plugin.st.length;
  });
  assert.equal(body,0);
  await waitForNativeObservation(fetched,current => current.body.applied === current.rev && current.bytes < MIB,
    {timeout:15000,polling:200,description:'Reset did not replace the padded state body'});
  await page.evaluate(() => {
    const Vst3 = window.pluginManager.pluginClasses['VST 3'];
    window.audioManager.pipeline.find(candidate => candidate instanceof Vst3).setParameters({st:window.vst3LargeBody});
  });
  const restored = await waitForNativeObservation(fetched,current => current.body.applied === current.rev,
    {timeout:15000,polling:200,description:'The restored state body was not applied'});
  assert.equal(restored.body.bytes,large.bytes);
  assert.equal(await page.evaluate(() => {
    const Vst3 = window.pluginManager.pluginClasses['VST 3'];
    const plugin = window.audioManager.pipeline.find(candidate => candidate instanceof Vst3);
    return plugin.st === window.vst3LargeBody && plugin._runtimeState;
  }),'ready');
});

// The fault editor grows itself to 400 x 300 and edits its gain to 0.5 once attached; it logs
// these events to the file EFFETUNE_TEST_FAULT_EDITOR names.
test('a VST 3 editor edit records one undo entry and the editor closes', {timeout:120000}, async t => {
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    t.skip('Editors on Linux need an X display, such as xvfb-run.');
    return;
  }
  const logs = await realpath(await mkdtemp(path.join(os.tmpdir(),'effetune-vst3-editor-')));
  t.after(() => rm(logs,{recursive:true,force:true,maxRetries:10,retryDelay:100}));
  const editorLog = path.join(logs,'editor.log');
  const launched = await launchWithTestPlugins(t,{EFFETUNE_TEST_FAULT_EDITOR:editorLog});
  if (!launched) return;
  const {page,items} = launched;
  const events = () => existsSync(editorLog) ? readFileSync(editorLog,'utf8').trim().split(/\r?\n/) : [];
  await page.evaluate(() => {
    const Vst3 = window.pluginManager.pluginClasses['VST 3'];
    const trace = window.vst3EditorTrace = {closed:0,edits:0};
    const handle = Vst3.prototype._handleMessage;
    Vst3.prototype._handleMessage = function (event) {
      if (event?.data?.id === this.id && event.data.type === 'vst3EditorClosed') ++trace.closed;
      if (event?.data?.id === this.id && event.data.type === 'vst3StateBody' && event.data.reason === 'edit') {
        ++trace.edits;
      }
      handle.call(this,event);
    };
  });
  await items.filter({hasText:FAULT}).dblclick();
  await waitForNativeObservation(() => vst3Node(page),current => current?.state === 'ready',
    {timeout:30000,description:'The VST 3 node did not become ready'});
  const editor = page.locator('.vst3-plugin-ui button',{hasText:'Editor'});
  await waitForNativeObservation(() => editor.isEnabled(),Boolean,
    {timeout:15000,description:'The Editor button was not enabled'});
  const before = await page.evaluate(() => {
    const Vst3 = window.pluginManager.pluginClasses['VST 3'];
    const plugin = window.audioManager.pipeline.find(candidate => candidate instanceof Vst3);
    return {history:window.pipelineManager.historyManager.historyIndex,st:plugin.st};
  });

  await editor.click();
  const edited = () => page.evaluate(() => {
    const Vst3 = window.pluginManager.pluginClasses['VST 3'];
    const plugin = window.audioManager.pipeline.find(candidate => candidate instanceof Vst3);
    return {...window.vst3EditorTrace,history:window.pipelineManager.historyManager.historyIndex,st:plugin.st};
  });
  await waitForNativeObservation(edited,current => current.edits > 0 && current.history > before.history,
    {timeout:15000,polling:200,description:'The editor edit did not reach the undo history'});
  // A later body for the same edit must not add another entry.
  await new Promise(resolve => setTimeout(resolve,1000));
  const after = await edited();
  assert.deepEqual(events(),['attached 320 200','size 400 300']);
  assert.notEqual(after.st,before.st);
  assert.equal(after.history,before.history + 1);

  const node = await vst3Node(page);
  await page.evaluate(id => window.workletNode.port.postMessage({type:'vst3Editor',id,open:false}),node.id);
  await waitForNativeObservation(edited,current => current.closed === 1,
    {timeout:15000,polling:200,description:`The host did not report the closed editor (${events()})`});
  assert.deepEqual(events(),['attached 320 200','size 400 300','removed']);
  // Undo returns the body from before the editor's edit.
  await page.evaluate(() => window.pipelineManager.historyManager.undo());
  await waitForNativeObservation(edited,current => current.st === before.st,
    {timeout:15000,polling:200,description:'Undo did not restore the state body'});
  assert.equal((await edited()).history,before.history);
});
