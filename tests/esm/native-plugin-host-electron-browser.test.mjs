import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {requireExecutableEnv} from '../../tools/audio-engine-session.mjs';
import {launchNativeAudioFixture, waitForNativeObservation} from '../helpers/native-audio-electron.mjs';
import {appleAuClasses, auRun, findBuiltFixture} from '../helpers/native-plugin-fixtures.mjs';

const MIB = 1024 * 1024;
const runProcess = promisify(execFile);
const FAULT = 'EffeTune Test Fault';
const TEST_CLASSES = ['EffeTune Test Fault','EffeTune Test Gain','EffeTune Test Instrument','EffeTune Test Latency'];
const WINDOW_STATE = JSON.stringify({bounds:{width:1280,height:800}});

// The test plug-ins are built with the C++ tests of any configuration.
const vst3Fixture = findBuiltFixture('vst3-test-plugins/effetune-test-fault.vst3');

const vst3Node = page => page.evaluate(() => {
  const Vst3 = window.pluginManager.pluginClasses['VST 3'];
  const plugin = window.audioManager.pipeline.find(candidate => candidate instanceof Vst3);
  return plugin && {id:plugin.id,state:plugin._runtimeState,bytes:plugin.getStateBytes()?.length ?? 0};
});

async function openEffectList(page) {
  // Startup layout can collapse the list after the catalog has already loaded.
  await page.waitForFunction(() => window.uiManager.pluginListManager.collapseManager.readyForLayout);
  const sidebar = page.locator('#sidebarButton');
  if (await sidebar.getAttribute('aria-expanded') === 'false') await sidebar.click();
}

// Launches the app with a catalog containing only the test plug-ins.
async function launchWithTestPlugins(t, env = {}) {
  const plugins = vst3Fixture && path.dirname(vst3Fixture);
  if (!plugins) {
    const reason = 'Build the native audio engine and its tests first.';
    if (process.env[requireExecutableEnv] === '1') assert.fail(reason);
    t.skip(reason);
    return null;
  }
  const catalog = {version:2,folders:[{id:'e'.repeat(24),path:plugins}],modules:[],audioUnits:[]};
  const fixture = await launchNativeAudioFixture(t,{preferences:{outputChannels:4},
    files:{'plugin-host-catalog.json':JSON.stringify(catalog),'window-state.json':WINDOW_STATE},env});
  if (!fixture) return null;
  const items = fixture.page.locator('.category-row[data-category^="VST 3"] .plugin-item');
  await items.filter({hasText:FAULT}).waitFor({timeout:30000});
  await openEffectList(fixture.page);
  return {page:fixture.page,items};
}

test('VST 3 catalog classes run in a four-channel native session', {timeout:120000,skip:!!auRun}, async t => {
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
  assert.equal(await items.count(),TEST_CLASSES.length);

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
      if (event?.data?.type === 'pluginHostState' && event.data.id === this.id) trace.messages.push(event.data.state);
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
        if (plugin._runtimeState === 'ready') return;
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await items.filter({hasText:FAULT}).dblclick();
  const trace = await waitForNativeObservation(() => page.evaluate(() => window.vst3Trace),
    current => current.samples.at(-1)?.state === 'ready',
    {timeout:30000,description:'The connected VST 3 status line did not record the ready node'});
  const node = await vst3Node(page);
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
  await page.evaluate(id => window.workletNode.port.postMessage({type:'pluginHostSetParam',id,pid:4,value:.75,end:true}),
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
test('a VST 3 editor edit records one undo entry and the editor closes', {timeout:120000,skip:!!auRun}, async t => {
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
    const trace = window.pluginHostEditorTrace = {closed:0,edits:0};
    const handle = Vst3.prototype._handleMessage;
    Vst3.prototype._handleMessage = function (event) {
      if (event?.data?.id === this.id && event.data.type === 'pluginHostEditorClosed') ++trace.closed;
      if (event?.data?.id === this.id && event.data.type === 'pluginHostStateBody' && event.data.reason === 'edit') {
        ++trace.edits;
      }
      handle.call(this,event);
    };
  });
  await items.filter({hasText:FAULT}).dblclick();
  await waitForNativeObservation(() => vst3Node(page),current => current?.state === 'ready',
    {timeout:30000,description:'The VST 3 node did not become ready'});
  const editor = page.locator('.plugin-host-plugin-ui button',{hasText:'Editor'});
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
    return {...window.pluginHostEditorTrace,history:window.pipelineManager.historyManager.historyIndex,st:plugin.st};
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
  await page.evaluate(id => window.workletNode.port.postMessage({type:'pluginHostEditor',id,open:false}),node.id);
  await waitForNativeObservation(edited,current => current.closed === 1,
    {timeout:15000,polling:200,description:`The host did not report the closed editor (${events()})`});
  assert.deepEqual(events(),['attached 320 200','size 400 300','removed']);
  // Undo returns the body from before the editor's edit.
  await page.evaluate(() => window.pipelineManager.historyManager.undo());
  await waitForNativeObservation(edited,current => current.st === before.st,
    {timeout:15000,polling:200,description:'Undo did not restore the state body'});
  assert.equal((await edited()).history,before.history);
});

if (auRun) {
  test('Audio Unit catalog, settings and editor work in the native desktop pipeline', {timeout:120000}, async t => {
    const fixture = await launchNativeAudioFixture(t,{files:{'window-state.json':WINDOW_STATE}});
    const {application, page, profile} = fixture;
    const windows = async () => {
      const {stdout} = await runProcess(auRun.windowProbe,[String(application.process().pid)],{timeout:5000});
      return stdout.trim().split('\n').filter(Boolean).map(line => line.split(' ').map(Number));
    };
    async function addUnit(cid) {
      const entry = await waitForNativeObservation(
        () => page.evaluate(cid => window.electronAPI.pluginHostV1.catalog().then(catalog => catalog.classes.find(unit => unit.cid === cid)), cid),
        Boolean, {timeout:30000,description:'The registered Audio Unit did not reach the renderer catalog'});
      assert.equal(entry.format,'au');
      const title = `${entry.kind === 'inst' ? 'Audio Unit Instruments' : 'Audio Unit'}: ${entry.vendor}`;
      const category = page.locator(`.category-row[data-category=${JSON.stringify(title)}]`);
      await category.waitFor();
      const categories = await page.locator('.plugin-list-content .category-row').evaluateAll(rows => rows.map(row => row.dataset.category));
      const index = categories.indexOf(title);
      assert.ok(index > categories.indexOf('Analyzer') && index < categories.indexOf('Basics'));
      await openEffectList(page);
      await category.getByText(`${entry.name}${entry.vendor}`,{exact:true}).dblclick();
      return waitForNativeObservation(() => page.evaluate(cid => {
        const plugin = window.audioManager.pipeline.find(candidate => candidate instanceof window.AuPlugin && candidate.cid === cid);
        return plugin && {id:plugin.id,state:plugin._runtimeState};
      },cid), current => current?.state === 'ready', {timeout:30000,description:'The Audio Unit node did not become ready'});
    }

    const nodeItem = id => page.locator(`.pipeline-item[data-plugin-id="${id}"]`);
    async function checkEditor(id) {
      await page.evaluate(id => {
        const trace = window.auEditorTrace = {closed:0,params:0};
        window.workletNode.port.addEventListener('message', ({data}) => {
          if (data?.id !== id) return;
          if (data.type === 'pluginHostEditorClosed') ++trace.closed;
          if (data.type === 'pluginHostParams') ++trace.params;
        });
      },id);
      await nodeItem(id).getByRole('button',{name:'Editor',exact:true}).click();
      const params = await page.evaluate(id => {
        window.workletNode.port.postMessage({type:'pluginHostGetParams',id});
        return window.auEditorTrace.params;
      },id);
      const opened = await waitForNativeObservation(() => page.evaluate(() => window.auEditorTrace), trace => trace.params > params,
        {timeout:15000,description:'The Audio Unit host did not respond with its editor open'});
      assert.equal(opened.closed,0,'Opening the Audio Unit editor must succeed');
      const visible = await waitForNativeObservation(windows, values => values.length === 1,
        {timeout:10000,polling:200,description:'One Audio Unit editor window should be visible'});
      const [,width,height] = visible[0];
      assert.ok(width > 1 && height > 30, `The Audio Unit editor must have visible content (${width} × ${height})`);
      await page.evaluate(id => window.workletNode.port.postMessage({type:'pluginHostEditor',id,open:false}),id);
      await waitForNativeObservation(() => page.evaluate(() => window.auEditorTrace.closed), count => count === 1,
        {timeout:15000,description:'The Audio Unit editor did not close'});
      await waitForNativeObservation(windows, values => values.length === 0,
        {timeout:10000,polling:200,description:'The Audio Unit editor window should close'});
    }

    const node = await addUnit(auRun.classes.gain);
    await checkEditor(node.id);
    if (auRun.external) {
      const instrument = await addUnit(auRun.classes.instrument);
      await checkEditor(instrument.id);
      return;
    }
    const preset = path.join(profile,'integration.aupreset');
    await application.evaluate(({dialog}, selected) => {
      dialog.showSaveDialog = async () => ({canceled:false,filePath:selected});
      dialog.showOpenDialog = async () => ({canceled:false,filePaths:[selected]});
    },preset);
    const fetch = () => page.evaluate(async cid => {
      const plugin = window.audioManager.pipeline.find(candidate => candidate.cid === cid);
      if (plugin?._runtimeState !== 'ready') return null;
      await plugin.fetchStateBody();
      return {state:plugin.st, history:window.pipelineManager.historyManager.historyIndex};
    },auRun.classes.gain);
    const initial = await fetch();
    assert.ok(initial.state);
    const edit = value => page.evaluate(({id,value}) =>
      window.workletNode.port.postMessage({type:'pluginHostSetParam',id,pid:0,value,end:true}),{id:node.id,value});
    await edit(.25);
    const edited = await waitForNativeObservation(fetch, state => state && state.state !== initial.state && state.history > initial.history,
      {timeout:15000,description:'The Audio Unit edit did not reach Undo history'});
    assert.equal(edited.history,initial.history + 1);
    const saved = await page.evaluate(async () => {
      const manager = window.pipelineManager.presetManager;
      if (!await manager.savePreset('AU integration',{showSuccessMessage:false})) return null;
      return (await manager.getPresets())['AU integration'].plugins.find(plugin => plugin.nm === 'Audio Unit');
    });
    assert.equal(saved?.cid,auRun.classes.gain);
    assert.equal(saved.st,edited.state);
    const presetAction = action => page.evaluate(({id,action}) => window.electronAPI.pluginHostV1[action](id,'au'),{id:node.id,action});
    assert.equal((await presetAction('exportPreset')).ok,true);
    assert.match(readFileSync(preset,'utf8'),/<plist/);
    await edit(.75);
    const recent = await waitForNativeObservation(fetch, state => state && state.state !== edited.state && state.history > edited.history);
    assert.equal((await presetAction('importPreset')).ok,true);
    await waitForNativeObservation(fetch, state => state?.state === edited.state && state.history > recent.history);
    await page.evaluate(() => window.pipelineManager.historyManager.undo());
    await waitForNativeObservation(fetch, state => state?.state === recent.state);
    assert.equal(await page.evaluate(() => window.pipelineManager.presetManager.loadPreset('AU integration')),true);
    await waitForNativeObservation(fetch, state => state?.state === edited.state,
      {timeout:15000,description:'The EffeTune pipeline preset did not restore the Audio Unit state'});

    if (auRun.appleEditor) {
      const apple = await addUnit(auRun.appleEditor);
      await checkEditor(apple.id);
    } else {
      t.diagnostic('No registered Apple Audio Unit exposes a Cocoa editor on this macOS host.');
    }

    const reverb = await addUnit(appleAuClasses.reverb);
    const program = nodeItem(reverb.id).locator('.plugin-host-plugin-ui select');
    await program.waitFor();
    const programs = await program.locator('option').count();
    assert.ok(programs > 1);
    const reverbBody = () => page.evaluate(async cid => {
      const plugin = window.audioManager.pipeline.find(candidate => candidate.cid === cid);
      await plugin.fetchStateBody();
      return plugin.st;
    },appleAuClasses.reverb);
    const original = await reverbBody();
    const selected = await program.inputValue();
    await program.selectOption(selected === '0' ? '1' : '0');
    await waitForNativeObservation(reverbBody, state => state !== original,
      {timeout:15000,description:'The factory preset did not change the Audio Unit state'});
  });
}
