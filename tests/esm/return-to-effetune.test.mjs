import assert from 'node:assert/strict';
import test from 'node:test';
import { withGlobals } from '../helpers/global-test-utils.mjs';
import { returnToEffeTune, saveFeatureContext, takeFeatureContext, takeFeatureRequest } from '../../features/measurement/return-to-effetune.js';

function createWindow(origin) {
    const calls = [];
    return {
        calls,
        effetuneAndroid: { postMessage() {} },
        location: {
            origin,
            href: `${origin}/features/measurement/measurement.html`,
            replace(url) { calls.push(['replace', url]); }
        },
        history: { length: 2, back() { calls.push(['back']); } },
        navigation: {
            currentEntry: { index: 1 },
            entries: () => [
                { url: `${origin}/effetune.html` },
                { url: `${origin}/features/measurement/measurement.html` }
            ]
        },
        sessionStorage: {
            values: new Map(),
            getItem(key) { return this.values.get(key) ?? null; },
            setItem(key, value) { this.values.set(key, value); },
            removeItem(key) { this.values.delete(key); }
        }
    };
}

test('Android returns through history when the EffeTune page is immediately behind it', async () => {
    const win = createWindow('https://appassets.androidplatform.net');
    win.sessionStorage.setItem('effetune_feature_request_on_return',JSON.stringify({page:'measurement',projectId:'room-a'}));
    await withGlobals({ window: win, document: { referrer: '' } }, () => returnToEffeTune('../../effetune.html'));
    assert.deepEqual(win.calls, [['back']]);
    assert.equal(win.sessionStorage.getItem('effetune_feature_request_on_return'),null);
});

test('Android replaces a direct feature visit and restores the transient pipeline', async () => {
    const win = createWindow('https://appassets.androidplatform.net');
    win.history.length = 1;
    win.sessionStorage.setItem('effetune_transient_pipeline_state', '{}');
    await withGlobals({ window: win, document: { referrer: '' } }, () => returnToEffeTune('../../effetune.html'));
    assert.deepEqual(win.calls, [['replace', 'https://appassets.androidplatform.net/effetune.html?restorePipeline=transient']]);
    assert.equal(win.sessionStorage.getItem('effetune_feature_return_tab'), 'effects');
});

test('Room Tuning feature requests carry the project and measurement IDs once and clear on desktop failure', async () => {
    const win=createWindow('file:///app');
    await withGlobals({window:win},async()=>{
        win.electronAPI={navigateToMain:async()=>({success:true})};
        for(const feature of [
            {page:'measurement',projectId:'room-a'},
            {page:'room-tuning',projectId:'room-a',measurementId:'saved-a'},
            {page:'room-tuning',projectId:'room-a'},
        ]){
            await returnToEffeTune('../../effetune.html',{feature});
            assert.deepEqual(takeFeatureRequest(),feature);
            assert.equal(takeFeatureRequest(),null);
        }
        win.electronAPI.navigateToMain=async()=>({success:false,error:'cancelled'});
        await assert.rejects(returnToEffeTune('../../effetune.html',{feature:{page:'measurement',projectId:'room-a'}}),/cancelled/);
        assert.equal(takeFeatureRequest(),null);
    });
});

test('Android reenters EffeTune for a feature request and consumes the destination context once', async () => {
    const win=createWindow('https://appassets.androidplatform.net');
    const feature={page:'room-tuning',projectId:'room-a',measurementId:'saved-a'};
    await withGlobals({window:win,document:{referrer:''}},async()=>{
        await returnToEffeTune('../../effetune.html',{feature});
        assert.deepEqual(win.calls,[['replace','https://appassets.androidplatform.net/effetune.html']]);
        assert.deepEqual(takeFeatureRequest(),feature);
        assert.equal(takeFeatureRequest(),null);
        saveFeatureContext(feature);
        assert.deepEqual(takeFeatureContext('room-tuning'),feature);
        assert.equal(takeFeatureContext('room-tuning'),null);
    });
});

test('Web returns from measurement and benchmark while preserving feature history', async () => {
    for (const [page, mainPath] of [
        ['features/measurement/measurement.html', '../../effetune.html'],
        ['features/effetune_bench.html', '../effetune.html']
    ]) {
        const win = createWindow('https://example.test');
        win.location.href = `https://example.test/${page}`;
        win.sessionStorage.setItem('effetune_transient_pipeline_state', '{}');
        win.sessionStorage.setItem('effetune_feature_return_tab', 'player');
        await withGlobals({ window: win, document: { referrer: '' } }, () => returnToEffeTune(mainPath));
        assert.deepEqual(win.calls, []);
        assert.equal(win.location.href, 'https://example.test/effetune.html?restorePipeline=transient');
        assert.equal(win.sessionStorage.getItem('effetune_feature_return_tab'), 'player');
    }
});
