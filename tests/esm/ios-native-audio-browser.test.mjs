import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const origin = 'http://127.0.0.1:18765';

test('iOS Core Audio sends the effect graph, AU edits, and decoded audio to the native host', async t => {
    const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
    t.after(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    const warnings = [];
    page.on('console', message => { if (['warning', 'error'].includes(message.type())) warnings.push(message.text()); });
    await context.route(`${origin}/**`, async route => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === '/effetune.html') return route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><html lang="ja"><link rel="stylesheet" href="/css/effetune.css">' +
                '<link rel="stylesheet" href="/css/effetune-mobile.css">'
        });
        const file = path.resolve(root, `.${pathname}`);
        const relative = path.relative(root, file);
        const extension = path.extname(file);
        if (relative.startsWith('..') || path.isAbsolute(relative) || !['.css', '.js', '.mjs'].includes(extension)) {
            return route.fulfill({ status: 404 });
        }
        return route.fulfill({ contentType: extension === '.css' ? 'text/css' : 'text/javascript', body: await readFile(file) });
    });
    await page.addInitScript(({ volumeHash, feedSource }) => {
        // Chromium's AudioWorklet loader bypasses Playwright routing.
        window.AudioContext = class extends window.AudioContext {
            constructor(options) {
                super(options);
                const load = this.audioWorklet.addModule.bind(this.audioWorklet);
                this.audioWorklet.addModule = async url => {
                    if (!String(url).endsWith('/js/native/feed-worklet.js')) return load(url);
                    const blob = URL.createObjectURL(new Blob([feedSource], { type: 'text/javascript' }));
                    try { return await load(blob); }
                    finally { URL.revokeObjectURL(blob); }
                };
            }
        };
        window.engineFrames = [];
        window.testCustomEditor = true;
        const emit = (id, message, kind = 'control', attachment) => window.dispatchEvent(new CustomEvent('effetune-ios', {
            detail: { event: 'engine.frame', data: { id, kind, message, attachment } }
        }));
        window.webkit = { messageHandlers: { effetuneIOS: { async postMessage({ command, payload }) {
            window.engineFrames.push({ command, payload });
            if (command !== 'engine.send') return {};
            const { id, message } = payload;
            if (message.type === 'openSession') {
                emit(id, { type: 'sessionState', state: 'open', sampleRate: 48000, deviceRate: 48000,
                    captureRate: 0, inputChannels: 0, outputChannels: 2, width: 2, backend: 'coreaudio' });
                emit(id, { type: 'dspReady', endpointEpoch: 1, iosAudioUnits: true,
                    kernels: [{ name: 'VolumePlugin', hash: volumeHash }] });
            } else if (message.type === 'configurePipeline') {
                emit(id, { type: 'pipelineApplied', branch: message.branch, revision: message.revision });
            } else if (message.type === 'startStream') {
                emit(id, { type: 'sessionState', state: 'running' });
            } else if (message.type === 'pluginHostGetParams' && message.id === 2) {
                emit(id, { type: 'pluginHostState', id: 2, state: 'ready' });
                emit(id, { type: 'pluginHostParams', id: 2, editor: true, customEditor: window.testCustomEditor,
                    params: Array.from({ length: 14 }, (_, pid) => ({
                        pid, name: pid === 0 ? 'Cutoff' : `Filter ${pid} frequency`,
                        min: 0, max: 20000, value: 0.4, unitName: 'Hz'
                    })) });
            } else if (message.type === 'pluginHostEditor' && message.id === 2) {
                emit(id, { type: 'pluginHostEditorClosed', id: 2 });
            } else if (message.type === 'setNetworkOutputPort' && message.attached) {
                const pcm = new Int16Array(4096);
                pcm.set([1200, -800]);
                emit(id, { type: 'pcm', sourceEpoch: 4, sourceFrame: 128 }, 'network',
                    btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))));
            }
            return {};
        } } } };
    }, {
        volumeHash: DSP_PARAM_PACKERS.get('VolumePlugin').hash,
        feedSource: await readFile(path.join(root, 'js/native/feed-worklet.js'), 'utf8')
    });
    await page.goto(`${origin}/effetune.html`);
    await page.addScriptTag({ url: `${origin}/plugins/plugin-base.js` });
    await page.addScriptTag({ url: `${origin}/plugins/basics/volume.js` });
    await page.addScriptTag({ url: `${origin}/plugins/hosted-plugin.js` });
    await page.addScriptTag({ url: `${origin}/plugins/au/au_plugin.js` });
    const state = await page.evaluate(async () => {
        const { IOSAudioManager } = await import('/js/ios/audio-manager.js');
        const { IOSNetworkOutput } = await import('/js/ios/network-output.js');
        const { getIOSBridge } = await import('/js/ios/bridge.js');
        const { getIOSPluginHost } = await import('/js/ios/plugin-host.js');
        const { AudioEncoder } = await import('/js/audio/audio-encoder.js');
        const { MobileNumberKeypad } = await import('/js/ui/mobile-number-keypad.js');
        const { installRangeFillStyling } = await import('/js/ui/range-fill.js');
        new MobileNumberKeypad();
        installRangeFillStyling();
        const manager = new IOSAudioManager();
        window.audioManager = manager;
        const status = await manager.initAudio();
        if (status) throw new Error(status);
        const volume = new window.VolumePlugin();
        volume.id = 1;
        volume.setParameters({ vl: -6 });
        manager.pipelineA.push(volume);
        getIOSPluginHost();
        const au = new window.AuPlugin();
        au.id = 2;
        au.setParameters({ cid: '0123456789ABCDEF01234567', kd: 'fx' });
        manager.pipelineA.push(au);
        await manager.applyBranchPipeline(manager.workletNode);
        await manager.waitForDspActivationBeforeOutput();
        window.uiManager = {
            updateURL() {},
            t: key => ({
                'pluginHost.editor.parameters': 'パラメータ',
                'backupRestore.action.close': '閉じる'
            })[key] ?? key
        };
        document.body.append(au.createUI());
        const output = new IOSNetworkOutput(getIOSBridge(), window);
        output.sessions.set('speaker', { state: 'playing', wantsPcm: true, generation: 1,
            delay: { remaining: 0, process: samples => samples }, encoders: new Map() });
        window.addEventListener('message', event => {
            if (event.data?.type === 'effetune-network-output-v1-port') manager.setNetworkOutputPort(event.ports[0]);
        });
        await output.rendererReady();
        const context = manager.audioContext;
        const direct = context.createGain();
        direct.nativeFileSource = true;
        manager.connectSourceToPipeline(direct);
        await manager.contextManager.resumeAudioContext();
        const nativeOnly = { web: context.state, hardware: manager.processingContextState,
            connected: manager.isSourceConnectedToPipeline(direct), feedTracks: manager.webFeedSources?.size ?? 0 };
        manager.disconnectSourceFromPipeline(direct);
        const signal = context.createBuffer(2, 4800, 48000);
        signal.getChannelData(0).fill(0.25);
        signal.getChannelData(1).fill(-0.25);
        const wav = new AudioEncoder().encodeWav(signal, 'float32');
        const input = context.createBufferSource();
        input.buffer = await context.decodeAudioData(await wav.arrayBuffer());
        window.testWebFeed = input;
        manager.connectSourceToPipeline(input);
        input.start();
        volume.setParameters({ vl: -12 });
        const nativeAU = au.getWorkletPluginData();
        window.audioManager = { isIOSCoreAudio: false };
        const standardAU = au.getWorkletPluginData();
        window.audioManager = manager;
        return { nativeOnly, dspPort: manager.workletNode.port.constructor.name, feeder: manager.tap.constructor.name,
            nativeAUWorklet: nativeAU.iosAudioUnit === true, standardAUWorklet: standardAU.iosAudioUnit === true };
    }).catch(error => { throw new Error(warnings.join('\n'), { cause: error }); });
    assert.deepEqual(state, { nativeOnly: { web: 'suspended', hardware: 'running', connected: true, feedTracks: 0 },
        dspPort: 'EnginePort', feeder: 'AudioWorkletNode', nativeAUWorklet: false, standardAUWorklet: true });
    await page.getByRole('button', { name: 'Editor', exact: true }).click();
    await page.waitForFunction(() => window.engineFrames.some(({ payload }) =>
        payload?.message?.type === 'pluginHostEditor' && payload.message.id === 2 && payload.message.open));
    await page.getByRole('button', { name: 'Parameters', exact: true }).click();
    const editor = page.locator('dialog.ios-au-parameters[open]');
    const cutoff = editor.getByRole('spinbutton', { name: 'Cutoff (Hz)' });
    const slider = editor.getByRole('slider', { name: 'Cutoff (Hz)' });
    assert.equal(await cutoff.inputValue(), '8000');
    await cutoff.fill('75');
    await cutoff.press('Tab');
    assert.equal(await slider.inputValue(), '75');
    await page.waitForFunction(() => window.engineFrames.some(({ payload }) => {
        const message = payload?.message;
        return message?.type === 'pluginHostSetParam' && message.id === 2 && message.pid === 0 &&
            message.value === 75 / 20000 && message.end;
    }));
    assert.deepEqual(await page.evaluate(() => window.engineFrames.filter(({ command }) =>
        command === 'au.open' || command === 'au.setParameter')), []);
    await page.keyboard.press('Escape');
    await editor.waitFor({ state: 'detached' });

    await page.setViewportSize({ width: 320, height: 640 });
    await page.evaluate(() => document.body.classList.add('layout-mobile'));
    await page.getByRole('button', { name: 'Parameters', exact: true }).click();
    const mobileLayout = await cutoff.evaluate(input => {
        const row = input.parentElement;
        const list = row.parentElement;
        const [label, slider] = row.children;
        const field = input.getBoundingClientRect();
        const range = slider.getBoundingClientRect();
        return {
            themed: getComputedStyle(input).backgroundImage !== 'none',
            labelAbove: label.getBoundingClientRect().bottom <= range.top,
            sameLine: range.top < field.bottom && field.top < range.bottom,
            touchHeight: field.height >= parseFloat(getComputedStyle(input).getPropertyValue('--et-mobile-control-height')),
            scrolls: list.scrollHeight > list.clientHeight && list.scrollWidth === list.clientWidth
        };
    });
    assert.deepEqual(mobileLayout, { themed: true, labelAbove: true, sameLine: true, touchHeight: true, scrolls: true });
    await slider.press('Home');
    assert.equal(await cutoff.inputValue(), '0');
    await cutoff.click();
    const keypad = editor.locator('.mobile-number-keypad');
    await keypad.getByRole('button', { name: '1', exact: true }).click();
    await keypad.getByRole('button', { name: '2', exact: true }).click();
    await keypad.getByRole('button', { name: '5', exact: true }).click();
    await keypad.getByRole('button', { name: 'OK' }).click();
    assert.equal(await slider.inputValue(), '125');
    await page.waitForFunction(() => window.engineFrames.some(({ payload }) =>
        payload?.message?.type === 'pluginHostSetParam' && payload.message.value === 125 / 20000));
    await editor.getByRole('button', { name: 'Close', exact: true }).click();
    await editor.waitFor({ state: 'detached' });

    await page.evaluate(() => { window.testCustomEditor = false; });
    await page.getByRole('button', { name: 'Editor', exact: true }).click();
    await editor.waitFor({ state: 'visible' });
    assert.equal(await page.getByRole('button', { name: 'Parameters', exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => window.engineFrames.filter(({ payload }) =>
        payload?.message?.type === 'pluginHostEditor').length), 1);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.engineFrames.some(entry => entry.payload?.message?.type === 'feed'));
    await page.waitForFunction(() => window.engineFrames.some(entry => entry.payload?.message?.type === 'updateParameters'));
    await page.waitForFunction(() => window.engineFrames.some(entry => entry.payload?.message?.type === 'pcm-ack'));
    const observed = await page.evaluate(() => {
        const messages = window.engineFrames.map(frame => frame.payload);
        const lastGraph = messages.filter(frame => frame?.message?.type === 'configurePipeline').at(-1);
        const change = messages.find(frame => frame?.message?.type === 'updateParameters');
        const rawInput = messages.find(frame => frame?.kind === 'feed' && frame.message?.type === 'feed');
        const pcm = new Float32Array(Uint8Array.from(atob(rawInput.attachment), char => char.charCodeAt(0)).buffer);
        const frame = pcm.findIndex(value => value > 0.1);
        const { pcm: networkPacket } = window.engineFrames.find(entry => entry.command === 'stream.packet').payload.packets[0];
        const networkPcm = new Int16Array(Uint8Array.from(atob(networkPacket), char => char.charCodeAt(0)).buffer);
        return { backend: messages.find(frame => frame?.backend)?.backend, plugins: lastGraph.message.plugins,
            auParameterRequest: messages.some(frame => frame?.message?.type === 'pluginHostGetParams' && frame.message.id === 2),
            change: change.message.pluginType,
            samples: [pcm[frame], pcm[frame + rawInput.message.frames]], networkSample: [...networkPcm.slice(0, 2)] };
    });
    await page.evaluate(() => window.audioManager.disconnectSourceFromPipeline(window.testWebFeed));
    await page.waitForFunction(() => window.audioManager.audioContext.state === 'suspended' &&
        window.audioManager.processingContextState === 'running');
    assert.equal(observed.backend, 'coreaudio');
    assert.deepEqual(observed.plugins.map(({ type, skip }) => [type, skip]), [['VolumePlugin', false], ['AuPlugin', false]]);
    assert.equal(observed.auParameterRequest, true);
    assert.equal(observed.change, 'VolumePlugin');
    assert.deepEqual(observed.samples, [0.25, -0.25], 'decoded WAV channels reach the native host before Volume');
    assert.deepEqual(observed.networkSample, [1200, -800], 'network output must use the native tap packet');

    await t.test('CUE tracks emit their own source frames and seek relative to the selected track', async () => {
        const results = await page.evaluate(async () => {
            const { AudioEncoder } = await import('/js/audio/audio-encoder.js');
            const { createRollingPcmEnvelope: envelope } = await import('/js/ui/audio-player/rolling-pcm-protocol.js');
            const sampleRate = 48000;
            const audio = new AudioBuffer({ numberOfChannels: 2, length: 2 * sampleRate, sampleRate });
            const left = audio.getChannelData(0);
            const right = audio.getChannelData(1);
            left.fill(.125);
            right.fill(.125);
            left.fill(.25, 9600, 38400);
            right.fill(-.25, 9600, 38400);
            left.fill(-.5, 38400, 57600);
            right.fill(.5, 38400, 57600);
            const wave = new AudioEncoder().encodeWav(audio, 'float32');
            const render = (startFrame, endFrame, seekFrame = 0) => new Promise((resolve, reject) => {
                const worker = new Worker('/js/vendor/rolling-pcm-decoder-worker.mjs', { type: 'module' });
                const ids = { transportId: `cue-${startFrame}`, generation: 1, segmentId: 'track' };
                let metadata;
                const slabs = [];
                const send = (type, payload, transfer) => worker.postMessage(envelope(type, ids, payload), transfer ?? []);
                worker.onerror = error => { worker.terminate(); reject(new Error(error.message)); };
                worker.onmessage = ({ data }) => {
                    if (data.type === 'ready') {
                        metadata = data;
                        if (seekFrame) {
                            ids.generation++;
                            send('seek', { frame: seekFrame });
                        } else send('fill', { targetFrame: metadata.totalFrames });
                    } else if (data.type === 'queueState' && data.generation === 2 && !slabs.length) {
                        send('fill', { targetFrame: metadata.totalFrames });
                    } else if (data.type === 'slab') {
                        const channels = data.planes.map(plane => new Float32Array(plane));
                        slabs.push({ startFrame: data.startFrame, count: data.frameCount,
                            values: channels.map(channel => [...new Set(channel)]) });
                        send('recycleSlab', { slabId: data.slabId, planes: data.planes }, data.planes);
                    } else if (data.type === 'segmentEnd' || data.type === 'error') {
                        worker.terminate();
                        if (data.type === 'error') reject(new Error(data.code));
                        else resolve({ ended: data.totalFrames, duration: metadata.durationSec, slabs });
                    }
                };
                send('open', { sourceKind: 'blob', source: wave, slabFrames: 16384, freePoolPerSizeClass: 1,
                    playbackRegion: { startFrame, endFrame, durationSec: (endFrame - startFrame) / 75 } });
            });
            return Promise.all([render(15, 60), render(60, 90, 1000)]);
        });
        assert.deepEqual(results, [
            { ended: 28800, duration: .6, slabs: [
                { startFrame: 0, count: 16384, values: [[.25], [-.25]] },
                { startFrame: 16384, count: 12416, values: [[.25], [-.25]] }
            ] },
            { ended: 19200, duration: .4, slabs: [
                { startFrame: 1000, count: 16384, values: [[-.5], [.5]] },
                { startFrame: 17384, count: 1816, values: [[-.5], [.5]] }
            ] }
        ]);
    });
});
