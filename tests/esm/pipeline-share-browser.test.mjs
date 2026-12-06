import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { createShareUrl, encodePipelineState, readPipelineParam } from '../../js/utils/pipeline-state-codec.js';

const pageUrl = new URL('../../effetune.html', import.meta.url);
const rows = Array.from({ length: 8 }, (_, index) => ({
    key: `fixture/${index}`, label: `Measurement ${index}`, mn: `M${index}`, tn: `T${index}`, me: false,
    mr: Array.from({ length: 241 }, (_, point) => point > 125 + index * 5 ? index + 1 : 0),
    mt: Array(241).fill(0)
}));

const launch = () => chromium.launch({ args: ['--allow-file-access-from-files', '--autoplay-policy=no-user-gesture-required'] });

async function openPage(browser, options) {
    const page = await browser.newPage(options);
    await page.context().route(/^https?:/, route => route.abort());
    return page;
}

async function pipelineSnapshot(page) {
    return page.evaluate(async () => {
        const pipeline = window.app.audioManager.pipeline;
        const filters = [];
        for (const plugin of pipeline.filter(p => p.name === 'Headphone EQ')) {
            const state = await plugin.createOfflineDspState({ sampleRate: 48000, outputChannelCount: 2 });
            const hash = await crypto.subtle.digest('SHA-256', state.assets.get(0).payload);
            filters.push([...new Uint8Array(hash)]);
        }
        return { settings: window.app.uiManager.getPipelineState(), filters };
    });
}

test('opening a second fragment share in the same tab restores eight measurements and their FIR once', { timeout: 90_000 }, async () => {
    const browser = await launch();
    try {
        const page = await openPage(browser, { viewport: { width: 390, height: 844 } });
        const share = count => createShareUrl('p', encodePipelineState([{
            nm: 'Headphone EQ', en: true, selectedMeasurements: rows.slice(0, count)
        }]), true);
        await page.addInitScript(() => {
            sessionStorage.loads = String(Number(sessionStorage.loads || 0) + 1);
            localStorage.setItem('effetune_app_config', JSON.stringify({ language: 'en', startupView: 'library', pipelineStartup: 'default' }));
            localStorage.setItem('effetune_audio_preferences', JSON.stringify({ inputDeviceId: 'none' }));
        });
        const ready = count => page.waitForFunction(n => window.app?.initialized &&
            window.app.audioManager.pipeline[0]?.selectedMeasurements?.length === n, count);
        const current = () => page.evaluate(async () => {
            const plugin = window.app.audioManager.pipeline[0];
            const fir = await plugin.createOfflineDspState({ sampleRate: 48000, outputChannelCount: 2 });
            const hash = await crypto.subtle.digest('SHA-256', fir.assets.get(0).payload);
            return { keys: plugin.selectedMeasurements.map(row => row.key), hash: [...new Uint8Array(hash)],
                effects: document.body.classList.contains('view-effects'), loads: Number(sessionStorage.loads) };
        });
        await page.goto(pageUrl.href + new URL(share(3)).hash);
        await ready(3);
        const three = await current();
        assert.deepEqual(three.keys, rows.slice(0, 3).map(row => row.key));
        assert.equal(three.effects, true);
        assert.equal(three.loads, 1);

        const incoming = new URL(share(8)).hash;
        await page.evaluate(hash => {
            window.app.uiManager.updateURL();
            location.assign(hash);
        }, incoming);
        await ready(8);
        const eight = await current();
        assert.deepEqual(eight.keys, rows.map(row => row.key));
        assert.notDeepEqual(three.hash, eight.hash);
        assert.equal(eight.loads, 2);
        assert.equal(eight.effects, true);
        assert.ok(readPipelineParam(new URL(page.url())));
        assert.equal(new URL(page.url()).searchParams.has('p'), false);

        const direct = await page.evaluate(async measurements => {
            const plugin = new window.HeadphoneEQPlugin();
            try {
                plugin.setSerializedParameters({ selectedMeasurements: measurements });
                const state = await plugin.createOfflineDspState({ sampleRate: 48000, outputChannelCount: 2 });
                return [...new Uint8Array(await crypto.subtle.digest('SHA-256', state.assets.get(0).payload))];
            } finally {
                plugin.cleanup();
            }
        }, rows);
        assert.deepEqual(eight.hash, direct);
    } finally {
        await browser.close();
    }
});

test('short single and mixed long pipelines open offline in fresh tabs from the Share button', { timeout: 90_000 }, async () => {
    const browser = await launch();
    try {
        const single = ({ key, label, ...params }) => ({ nm: 'Headphone EQ', en: true,
            ...params, selectedMeasurements: [{ key, label }] });
        const source = await openPage(browser);
        // Capture only the final clipboard write at the browser boundary.
        await source.addInitScript(() => {
            document.execCommand = command => {
                if (command !== 'copy') return false;
                window.copiedPipeline = document.activeElement.value;
                return true;
            };
        });
        const legacy = new URL(pageUrl);
        legacy.searchParams.set('p', encodePipelineState([single(rows[1])]));
        await source.goto(legacy.href);
        await source.waitForFunction(() => window.app?.initialized && window.app.audioManager.pipeline[0]?.selectedMeasurements?.length === 1);
        for (const mixed of [false, true]) {
            if (mixed) {
                await source.evaluate(async plugins => {
                    await window.app.uiManager.pipelineManager.clipboardManager.handlePaste(JSON.stringify(plugins));
                }, [single(rows[2]), { nm: '15Band PEQ', en: true }, { nm: '5Band PEQ', en: false }]);
            }
            const before = await pipelineSnapshot(source);
            await source.evaluate(() => {
                window.copiedPipeline = null;
                document.getElementById('shareButton').click();
            });
            await source.waitForFunction(() => !!window.copiedPipeline);
            const shared = new URL(await source.evaluate(() => window.copiedPipeline));
            assert.equal(shared.hash.startsWith('#p='), mixed);
            assert.equal(readPipelineParam(shared), before.settings);
            const fresh = await openPage(browser);
            await fresh.goto(pageUrl.href + shared.search + shared.hash);
            await fresh.waitForFunction(n => window.app?.initialized && window.app.audioManager.pipeline.length === n, mixed ? 4 : 1);
            assert.deepEqual(await pipelineSnapshot(fresh), before);
            await fresh.close();
        }
    } finally {
        await browser.close();
    }
});
