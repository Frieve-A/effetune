import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

async function loadAppPage(browser) {
    const page = await browser.newPage();
    const origin = 'https://app-audio.test';
    await page.route(origin + '/**',async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'});
      if (!/^\/(?:js|plugins)\/(?:[\w-]+\/)*[\w.-]+\.m?js$/.test(path)) return route.abort();
      const body = await readFile(new URL('../..' + path,import.meta.url));
      return route.fulfill({contentType:'text/javascript',body});
    });
    await page.goto(origin);
    return page;
}

test('Japanese audio settings have room for their selected values on desktop and mobile',async()=>{
  const browser=await chromium.launch({args:['--allow-file-access-from-files']});
  try{
    const page=await browser.newPage({locale:'ja-JP',viewport:{width:1280,height:900}});
    await page.goto(new URL('../../effetune.html',import.meta.url).href);
    await page.waitForFunction(()=>window.app?.initialized);
    const devices=[
      {deviceId:'default',kind:'audioinput',label:'既定のマイク入力'},
      {deviceId:'default',kind:'audiooutput',label:'既定のスピーカー出力'}
    ];
    await page.evaluate(devices=>{
      Object.defineProperty(navigator.mediaDevices,'enumerateDevices',{value:async()=>devices});
      window.app.ensureMidiControllerManager=async()=>({
        listInputs:()=>[],listOutputs:()=>[],isSupported:()=>true,onChange(){},setDialogOpen(){}
      });
    },devices);
    const skip=page.locator('.onboarding-tour-skip');
    if(await skip.isVisible())await skip.click();
    await page.locator('#settingsMenuButton').click();
    await page.locator('#audioConfigSettingsButton').click();
    const checkFields=async()=>{
      await page.locator('#midi-input-device option:checked').waitFor({state:'attached'});
      const fields=await page.locator('.audio-config-dialog :is(select,input[type=number]):visible').evaluateAll(elements=>{
        const ctx=document.createElement('canvas').getContext('2d');
        return elements.map(el=>{
          const style=getComputedStyle(el),rect=el.getBoundingClientRect();
          ctx.font=style.font;
          const text=ctx.measureText(el.selectedOptions?.[0]?.text??el.value);
          return {id:el.id,ink:text.actualBoundingBoxAscent+text.actualBoundingBoxDescent,
            space:el.clientHeight-parseFloat(style.paddingTop)-parseFloat(style.paddingBottom),
            fits:rect.left>=0 && rect.right<=innerWidth && Math.abs(rect.width-el.parentElement.getBoundingClientRect().width)<1};
        });
      });
      for(const field of fields){
        assert.ok(field.space>=field.ink,`${field.id} has ${field.space}px for ${field.ink}px of text`);
        assert.ok(field.fits,field.id+' must fit its settings column');
      }
    };
    assert.equal(await page.locator('#output-device option:checked').innerText(),devices[1].label);
    await checkFields();
    await page.locator('#cancel-button').click();
    await page.evaluate(async devices=>{
      window.electronAPI={platform:'win32',getAudioDevices:async()=>({success:true,devices}),audioEngine:{}};
      const {showAudioConfigDialog}=await import('./js/electron/audioIntegration.js');
      await showAudioConfigDialog(true,{});
    },devices);
    assert.equal(await page.locator('#audio-driver option:checked').innerText(),'標準');
    await checkFields();
    await page.setViewportSize({width:390,height:844});
    await page.waitForFunction(()=>document.body.classList.contains('layout-mobile'));
    await checkFields();
  }finally{await browser.close();}
});

test('App Audio restores the remembered app after reload and Stop clears it even while waiting',async () => {
  const browser = await chromium.launch();
  try {
    const page = await loadAppPage(browser);
    const initialize = () => page.evaluate(async () => {
      const {showAudioConfigDialog} = await import('/js/electron/audioIntegration.js');
      const {AppAudioInput} = await import('/js/native/app-audio-input.js');
      let generation = 0, candidate = 0;
      const preferences = JSON.parse(localStorage.preferences || '{"audioDriver":"miniaudio","inputDeviceId":"__effetune_no_audio_input__"}');
      localStorage.preferences = JSON.stringify(preferences);
      window.uiManager = {t:(key,params) => [key,params?.app,params?.output].filter(Boolean).join(' '),setError() {}};
      window.app = {ensureMidiControllerManager:async () => ({
        listInputs:() => [{key:'Keys',name:'Keyboard',connected:true}],listOutputs:() => [],isSupported:() => true,
        onChange() {},setDialogOpen() {}
      }),applyMidiInputPreference:key => { window.midiInput = key; }};
      const manager = window.audioManager = {openSettings:{},filePlayback:{},_connectedPipelineSources:new Set(),
        _setAudioPreferencesMirror(prefs) { Object.assign(preferences,prefs); },ioManager:{setInput() {}}};
      const bridge = manager.bridge = {
        list:async () => ({ok:true,inputs:[],outputs:[],backend:'Core Audio'}),
        listApps:async () => [{token:'candidate-' + ++candidate,name:'Player <test>',outputName:'DAC',sameOutput:true}],
        selectApp:async () => { sessionStorage.selectedApp = 'Player <test>'; return {ok:true,generation:++generation}; },
        restoreApp:async () => {
          if (sessionStorage.selectedApp) manager.appAudio.receive({state:'waiting',generation:++generation,
            name:sessionStorage.selectedApp,outputName:'DAC'});
          return {ok:true};
        },
        stopApp:async () => { delete sessionStorage.selectedApp; return {ok:true}; }
      };
      manager.appAudio = new AppAudioInput(manager,'owner');
      manager.appAudio.restore();
      window.approve = () => manager.appAudio.receive({generation,state:'processing',name:'Player <test>',outputName:'DAC'});
      window.electronAPI = {platform:'darwin',audioEngine:bridge,saveAudioPreferences:async (input,options) => {
        if (!['app-audio','midi-devices','player-preferences'].includes(options.applyInPlace)) throw new Error('Unexpected reload');
        localStorage.preferences = JSON.stringify({...JSON.parse(localStorage.preferences),...input});
        return {success:true};
      }};
      window.openSettings = () => showAudioConfigDialog(true,preferences);
    });
    await initialize();
    const open = () => page.evaluate(() => window.openSettings());
    const apply = () => page.locator('#apply-button').click();
    await open();
    await page.locator('#input-device').selectOption('app-audio');
    await page.locator('#app-audio-target').selectOption({label:'Player <test> → DAC'});
    assert.equal(await page.locator('.app-audio-connection').count(),0);
    await apply();
    await page.locator('.app-audio-connection button').waitFor();
    await page.waitForTimeout(3100);
    assert.equal(await page.locator('.audio-config-dialog').count(),0);
    await page.locator('.app-audio-connection button').click();
    await page.waitForFunction(() => window.audioManager.appAudio.reason === 'cancelled');
    await open();
    assert.equal(await page.locator('#app-audio-target').inputValue(),'');
    await page.locator('#app-audio-target').selectOption({label:'Player <test> → DAC'});
    await page.locator('#replay-gain-mode').selectOption('track');
    await page.locator('#midi-input-device').selectOption('Keys');
    await apply();
    assert.deepEqual(await page.evaluate(() => [JSON.parse(localStorage.preferences).replayGainMode,window.midiInput]),
      ['track','Keys']);
    await page.evaluate(() => window.approve());
    await open();
    assert.match(await page.locator('#app-audio-help').textContent(),/processing Player <test> DAC/);
    await page.reload();
    await initialize();
    await open();
    assert.match(await page.locator('#app-audio-help').textContent(),/waiting Player <test>/);
    assert.equal(await page.locator('#app-audio-target option:checked').textContent(),'Player <test>');
    await page.locator('#app-audio-stop').click();
    await page.waitForFunction(() => window.audioManager.appAudio.reason === 'stopped');
    await page.reload();
    await initialize();
    await open();
    assert.equal(await page.locator('#input-device').inputValue(),'app-audio');
    assert.equal(await page.locator('#app-audio-target').inputValue(),'');
    assert.equal(await page.evaluate(() => window.audioManager.appAudio.busy),false);
    assert.doesNotMatch(await page.evaluate(() => localStorage.preferences),/Player <test>|candidate-|owner/);
  } finally { await browser.close(); }
});

test('a live Browser tone keeps App Audio connected and the same app can be selected again in Effects',async () => {
  const browser = await chromium.launch();
  try {
    const page = await loadAppPage(browser);
    await page.evaluate(() => { document.body.innerHTML = '<button>Browser</button>'; });
    await page.evaluate(() => {
      document.querySelector('button').onclick = () => { window.result = (async () => {
        const {BrowserInputController} = await import('/js/audio/browser-input-controller.js');
        const {BrowserView} = await import('/js/browser/browser-view.js');
        const {NativeAudioManager} = await import('/js/native/audio-manager.js');
        const {AppAudioInput} = await import('/js/native/app-audio-input.js');
        const context = new AudioContext();
        const audio = context.createMediaStreamDestination();
        const tone = context.createOscillator();
        tone.connect(audio);
        const original = navigator.mediaDevices.getDisplayMedia;
        navigator.mediaDevices.getDisplayMedia = async () => audio.stream;
        try {
          const worklet = URL.createObjectURL(await (await fetch('/js/native/feed-worklet.js')).blob());
          try { await context.audioWorklet.addModule(worklet); }
          finally { URL.revokeObjectURL(worklet); }
          const tap = new AudioWorkletNode(context,'effetune-native-feed',{numberOfInputs:1,numberOfOutputs:1,
            outputChannelCount:[1],processorOptions:{channels:2,frames:512}});
          tap.connect(context.destination);
          const pipe = new MessageChannel();
          tap.port.postMessage({port:pipe.port2,generation:1},[pipe.port2]);
          const signal = new Promise(resolve => { pipe.port1.onmessage = ({data}) => {
            if (data.type === 'feed' && new Float32Array(data.attachment).some(sample => Math.abs(sample) > .1)) resolve();
          }; });
          const choices = [];
          window.uiManager = {t:key => key,setError() {}};
          const manager = Object.assign(Object.create(NativeAudioManager.prototype),{
            tap,ioManager:{inputMixAllowed:() => true,setInput() {}},contextManager:{audioContext:context},_connectedPipelineSources:new Set(),
            preferences:{inputDeviceId:'app-audio'},filePlayback:{},openSettings:{inputDeviceId:''},
            bridge:{stopApp:async () => ({ok:true}),selectApp:async (_connection,token) => {
              choices.push(token); return {ok:true};
            }},
            powerPolicyController:{acquireLease:() => () => {},ensureActive:async () => true,
              selectBrowserPlaybackSource:source => manager.ensureSourceConnectedToPipeline(source)}
          });
          const capture = manager.appAudio = new AppAudioInput(manager,'owner');
          const select = async token => {
            if (!await capture.select({token,name:'Music',outputName:'DAC'})) throw new Error('Selection failed');
            capture.receive({generation:choices.length,state:'processing',name:'Music',outputName:'DAC'});
          };
          await select('first');
          const input = new BrowserInputController(manager,{onState() {},prepareCapture:() => ({generation:1}),
            setCaptureState:async () => ({ok:true})});
          if (!await input.select()) throw new Error('Browser capture could not start');
          tone.start();
          await signal;
          const before = capture.state;
          const source = input.sourceNode;
          const view = {visible:true,root:document.createElement('section'),input,closePopup() {},syncPresentation() {}};
          BrowserView.prototype.hide.call(view);
          await capture.stop();
          await select('same-app-new-token');
          tone.stop();
          pipe.port1.close();
          return [before,capture.state,!view.visible,input.active && input.sourceNode === source &&
            manager.isSourceConnectedToPipeline(source),choices];
        } finally {
          navigator.mediaDevices.getDisplayMedia = original;
          await context.close();
        }
      })(); };
    });
    await page.getByRole('button',{name:'Browser'}).click();
    await page.waitForFunction(async () => (await window.result)?.length === 5);
    assert.deepEqual(await page.evaluate(() => window.result),['processing','processing',true,true,['first','same-app-new-token']]);
  } finally { await browser.close(); }
});

test('explicit app selection wins over automatic reconnection and denied targets can be forgotten',async () => {
  const browser = await chromium.launch();
  try {
    const page = await loadAppPage(browser);
    const initialize = () => page.evaluate(async () => {
      const {showAudioConfigDialog} = await import('/js/electron/audioIntegration.js');
      const {AppAudioInput} = await import('/js/native/app-audio-input.js');
      window.uiManager = {t:(key,params) => [key,params?.app].filter(Boolean).join(' '),setError() {}};
      const prefs = {audioDriver:'miniaudio', inputDeviceId:sessionStorage.input || 'app-audio'};
      const manager = window.audioManager = {openSettings:{},ioManager:{setInput() {}},
        _setAudioPreferencesMirror(p) { Object.assign(prefs,p); }};
      let generation = 0;
      window.attempts = [];
      const publish = window.publish = (state,reason) => manager.appAudio.receive({
        state,reason,generation:++generation,name:sessionStorage.target,outputName:'DAC'
      });
      manager.bridge = {list:async () => ({ok:true,inputs:[],outputs:[],backend:'Core Audio'}),
        listApps:async () => [{token:'candidate-b',name:'B',outputName:'DAC',sameOutput:true}],
        selectApp:async (_,token) => {
          window.attempts.push(token);
          if (window.rejectNext) { window.rejectNext = false; return {ok:false,reason:'reselect'}; }
          sessionStorage.target = 'B';
          publish('preparing');
          return {ok:true};
        },
        restoreApp:async () => {
          if (sessionStorage.target) publish(sessionStorage.denied ? 'failed' : 'waiting',
            sessionStorage.denied ? 'permissionDenied' : undefined);
        },
        stopApp:async () => { delete sessionStorage.target; delete sessionStorage.denied; return {ok:true}; }};
      manager.appAudio = new AppAudioInput(manager,'owner');
      manager.appAudio.restore();
      window.electronAPI = {platform:'darwin',audioEngine:manager.bridge,saveAudioPreferences:async p => {
        sessionStorage.input = p.inputDeviceId;
        return {success:true};
      }};
      window.openSettings = () => showAudioConfigDialog(true,prefs);
    });
    const open = () => page.evaluate(() => window.openSettings());
    const apply = () => page.locator('#apply-button').click();
    await page.evaluate(() => { sessionStorage.target = 'A'; });
    await initialize();
    await open();
    const target = page.locator('#app-audio-target');
    await target.selectOption('candidate-b');
    await page.evaluate(() => { window.publish('preparing'); window.publish('processing'); window.rejectNext = true; });
    await apply();
    assert.match(await page.locator('#app-audio-help').textContent(),/processing A.*reselect/);
    assert.equal(await target.inputValue(),'');
    await page.evaluate(() => window.publish('waiting'));
    await target.selectOption('candidate-b');
    await page.evaluate(() => { window.publish('preparing'); window.publish('processing'); });
    await apply();
    assert.deepEqual(await page.evaluate(() => [window.attempts, sessionStorage.target]),[['candidate-b','candidate-b'],'B']);
    await page.evaluate(() => window.publish('processing'));
    await open();
    await apply();
    assert.equal(await page.evaluate(() => window.attempts.length),2);

    for (const action of ['stop','none']) {
      await page.evaluate(() => { sessionStorage.target = 'B'; sessionStorage.denied = 'yes'; });
      await page.reload();
      await initialize();
      await open();
      assert.match(await page.locator('#app-audio-help').textContent(),/permissionDenied B/);
      if (action === 'stop') await page.locator('#app-audio-stop').click();
      else {
        await page.locator('#input-device').selectOption('__effetune_no_audio_input__');
        await apply();
      }
      await page.waitForFunction(() => !sessionStorage.target);
      await page.reload();
      await initialize();
      assert.deepEqual(await page.evaluate(() => [window.audioManager.appAudio.state,window.audioManager.appAudio.hasSelection]),
        ['stopped',false]);
    }
  } finally { await browser.close(); }
});
