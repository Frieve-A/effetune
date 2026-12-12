import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';
import { NO_AUDIO_INPUT_DEVICE_ID } from '../../js/audio/audio-device-constants.js';
import { startIsolatedStaticServer, stopIsolatedStaticServer } from '../../tools/run-power-browser-smoke.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const selectUrl = moduleUrl(read('../../js/ui/standard-select.js'));
const navigationUrl = moduleUrl(read('../../js/ui/dpad-navigation.js')
    .replace("'./standard-select.js'", JSON.stringify(selectUrl))
    .replace("'./library/library-view-shared.js'", JSON.stringify(moduleUrl(read('../../js/ui/library/library-view-shared.js')))));
let browser;
test.before(async () => { browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] }); });
test.after(async () => browser?.close());

async function fixture(t, html) {
    const page = await browser.newPage({ viewport: { width: 700, height: 400 } });
    t.after(() => page.close());
    await page.setContent(`<!doctype html><style>
        .row { display:flex; gap:10px; align-items:center; margin-bottom:10px }
        .row > * { width:90px; box-sizing:border-box }
        </style>${html}`);
    await page.evaluate(async ({ selectUrl, navigationUrl }) => {
        const { installDpadNavigation, isDpadBackEvent } = await import(navigationUrl);
        (await import(selectUrl)).enableStandardSelects(document);
        installDpadNavigation(document);
        window.back = [];
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape') window.back.push([e.target.id, isDpadBackEvent(e)]);
        });
    }, { selectUrl, navigationUrl });
    return page;
}

async function pressTo(page, key, selector) {
    await page.keyboard.press(key);
    assert.equal(await page.locator(selector).evaluate(el => el === document.activeElement), true,
        `${key} should focus ${selector}; got ${await page.evaluate(() => document.activeElement.outerHTML.slice(0, 200))}`);
}

function canceled(page, key, options = {}) {
    return page.evaluate(({ key, options }) => !document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key, bubbles: true, cancelable: true, ...options
    })), { key, options });
}

test('arrows follow rendered geometry across regions and yield to owners, traps, and composite rows', async t => {
    const page = await fixture(t, `<section data-dpad-region>
        <div class="row"><button id="a">A</button><button id="b">B</button></div>
        <div class="row"><button id="c">C</button><div tabindex="0"><button id="d">D</button></div></div>
        <div class="row"><button disabled>Disabled</button><button style="visibility:hidden">Hidden</button></div>
        <div inert><button>Inert</button></div><div aria-hidden="true"><button>Hidden</button></div>
        <button tabindex="-1">Skipped</button>
        </section><section data-dpad-region>
        <div class="row"><div tabindex="0" data-dpad-composite id="row"><button id="child">Child</button></div></div>
        <div data-dpad-composite><button>Outside entry excluded</button></div></section>
        <div role="dialog"><button id="trapped">Dialog</button></div><button id="outside">Outside</button>`);
    await page.locator('#a').click();
    assert.equal(await page.locator('#a').evaluate(el => el.matches(':focus-visible')), false);
    await pressTo(page, 'ArrowRight', '#b');
    assert.equal(await page.locator('#b').evaluate(el => el.matches(':focus-visible')), true);
    await pressTo(page, 'ArrowDown', '#d');
    await pressTo(page, 'ArrowLeft', '#c');
    await pressTo(page, 'ArrowUp', '#a');
    assert.equal(await canceled(page, 'ArrowLeft'), false);
    await page.locator('#c').focus();
    await pressTo(page, 'ArrowDown', '#row');
    await page.evaluate(() => document.addEventListener('keydown', e => e.preventDefault(), { once: true }));
    await pressTo(page, 'ArrowUp', '#row');
    await pressTo(page, 'Shift+ArrowUp', '#row');
    assert.equal(await canceled(page, 'ArrowUp', { isComposing: true }), false);
    await page.locator('#trapped').focus();
    assert.equal(await canceled(page, 'ArrowUp'), false);
    await page.locator('#outside').focus();
    assert.equal(await canceled(page, 'ArrowUp'), false);
});

test('alignment wins over a closer diagonal, and the focused scroll area reveals its next control', async t => {
    const page = await fixture(t, `<div data-dpad-region style="height:80px;overflow:auto">
        <button id="start">Start</button><div style="margin:10px 0 0 200px"><button>Diagonal</button></div>
        <div style="margin-top:500px"><button id="end">End</button></div></div>`);
    await page.locator('#start').focus();
    await pressTo(page, 'ArrowDown', '#end');
    assert.ok(await page.locator('[data-dpad-region]').evaluate(el => el.scrollTop > 400));
});

test('range adjustment is explicit and exits on blur, vertical navigation or a single Back', async t => {
    const page = await fixture(t, `<div role="dialog">
        <div class="row"><button id="before">Before</button><input type="range" id="range"><button id="after">After</button></div>
        <div class="row"><div></div><button id="below">Below</button></div></div>`);
    await page.locator('#before').focus();
    await pressTo(page, 'ArrowRight', '#range');
    const range = page.locator('#range');
    await pressTo(page, 'ArrowRight', '#after');
    assert.equal(await range.inputValue(), '50');
    await pressTo(page, 'ArrowLeft', '#range');
    await page.keyboard.press('Enter');
    await pressTo(page, 'ArrowRight', '#range');
    assert.equal(await range.inputValue(), '51');
    await pressTo(page, 'ArrowDown', '#below');
    assert.equal(await range.getAttribute('data-dpad-adjusting'), null);
    await pressTo(page, 'ArrowUp', '#range');
    await page.keyboard.press('Enter');
    assert.equal(await canceled(page, 'GoBack'), true);
    assert.deepEqual(await page.evaluate(() => window.back), []);
    assert.equal(await range.getAttribute('data-dpad-adjusting'), null);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    assert.equal(await range.getAttribute('data-dpad-adjusting'), null);
    await page.keyboard.press('Enter');
    await page.locator('#after').focus();
    assert.equal(await range.getAttribute('data-dpad-adjusting'), null);
    await range.focus();
    assert.equal(await canceled(page, 'ArrowUp'), true);
    await page.keyboard.press('ArrowUp');
    assert.equal(await range.inputValue(), '51');
});

test('Home and End change a scoped range only during adjustment', async t => {
    const page = await fixture(t, `<div data-dpad-region><input type="range" id="volume"></div>
        <div role="dialog"><input type="range" id="speed"></div><input type="range" id="outside">`);
    for (const id of ['volume', 'speed', 'outside']) {
        const range = page.locator('#' + id);
        await range.press('End');
        assert.equal(await range.inputValue(), id === 'outside' ? '100' : '50');
        await range.press('Home');
        assert.equal(await range.inputValue(), id === 'outside' ? '0' : '50');
        if (id === 'outside') continue;
        await range.press('Enter');
        await range.press('End');
        assert.equal(await range.inputValue(), '100');
        await range.press('Home');
        assert.equal(await range.inputValue(), '0');
    }
});

test('RTL search retains the caret until the physical left or right edge', async t => {
    const page = await fixture(t, `<div class="row" data-dpad-region><button id="left">Left</button>
        <input id="search" type="search" dir="rtl" value="موسيقى"><button id="right">Right</button></div>`);
    const search = page.locator('#search');
    const length = (await search.inputValue()).length;
    await search.focus();
    await search.evaluate(el => el.setSelectionRange(0, 0));
    await pressTo(page, 'ArrowLeft', '#search');
    assert.equal(await search.evaluate(el => el.selectionStart), 1);
    await pressTo(page, 'ArrowRight', '#search');
    assert.equal(await search.evaluate(el => el.selectionStart), 0);
    await pressTo(page, 'ArrowRight', '#right');
    await search.focus();
    await search.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
    await pressTo(page, 'ArrowRight', '#search');
    assert.equal(await search.evaluate(el => el.selectionStart), length - 1);
    await pressTo(page, 'ArrowLeft', '#search');
    await pressTo(page, 'ArrowLeft', '#left');
});

test('text fields keep caret movement and deletion, and Back invokes one marked Escape', async t => {
    const page = await fixture(t, `<div data-dpad-region><div class="row"><button id="left">Left</button>
        <input id="text" value="abc"><button id="right">Right</button></div>
        <div class="row"><div></div><textarea id="area"></textarea></div></div><button id="outside">Outside</button>`);
    const input = page.locator('#text');
    await input.focus();
    await input.evaluate(el => el.setSelectionRange(1, 2));
    await pressTo(page, 'ArrowLeft', '#text');
    await pressTo(page, 'ArrowLeft', '#text');
    await pressTo(page, 'ArrowLeft', '#left');
    await pressTo(page, 'ArrowRight', '#text');
    await page.keyboard.press('End');
    await pressTo(page, 'ArrowRight', '#right');
    await pressTo(page, 'ArrowLeft', '#text');
    await page.keyboard.press('Backspace');
    assert.equal(await input.inputValue(), 'ab');
    await pressTo(page, 'ArrowDown', '#area');
    assert.equal(await canceled(page, 'ArrowUp'), false);
    await page.locator('#left').focus();
    for (const key of ['BrowserBack', 'GoBack', 'Backspace']) assert.equal(await canceled(page, key), true);
    await page.keyboard.press('Escape');
    await page.locator('#outside').focus();
    assert.equal(await canceled(page, 'Backspace'), false);
    assert.equal(await canceled(page, 'BrowserBack'), true);
    assert.deepEqual(await page.evaluate(() => window.back), [
        ['left', true], ['left', true], ['left', true], ['left', false], ['outside', true]
    ]);
    await input.evaluate(el => { el.type = 'email'; el.value = 'a@b'; });
    await input.focus();
    await page.keyboard.press('End');
    await pressTo(page, 'ArrowLeft', '#text');
    await pressTo(page, 'ArrowRight', '#text');
    await pressTo(page, 'ArrowRight', '#right');
    await input.focus();
    await page.keyboard.press('Home');
    await pressTo(page, 'ArrowLeft', '#left');
});

test('number, radio, checkbox and standard select share navigation while selection remains explicit', async t => {
    const page = await fixture(t, `<div data-dpad-region>
        <div class="row"><button id="nw">NW</button><button id="up">Up</button></div>
        <div class="row"><input id="check" type="checkbox"><input id="number" type="number" value="10">
        <input type="radio" id="radio" name="choice"><input type="radio" id="other" name="choice"></div>
        <div class="row"><button id="sw">SW</button><select id="select"><option>One</option><option>Two</option></select>
        <button id="se">SE</button></div><div class="row"><div></div><button id="down">Down</button></div></div>`);
    await page.locator('#number').focus();
    for (const [key, target] of [['ArrowUp', '#up'], ['ArrowDown', '#select'], ['ArrowLeft', '#check'], ['ArrowRight', '#radio']]) {
        await page.locator('#number').focus();
        await pressTo(page, key, target);
    }
    assert.equal(await page.locator('#number').inputValue(), '10');
    await page.keyboard.press('Enter');
    await pressTo(page, 'ArrowRight', '#other');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#radio').isChecked(), true);
    assert.equal(await page.locator('#other').isChecked(), false);
    await page.locator('#check').focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#check').isChecked(), true);
    for (const [key, target] of [['ArrowUp', '#number'], ['ArrowDown', '#down'], ['ArrowLeft', '#sw'], ['ArrowRight', '#se']]) {
        await page.locator('#select').focus();
        await pressTo(page, key, target);
        assert.equal(await page.locator('#select').getAttribute('aria-expanded'), 'false');
    }
    await page.locator('#select').focus();
    await page.keyboard.press('Enter');
    await pressTo(page, 'ArrowRight', '#select');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#select').inputValue(), 'Two');
});

test('missing focus prefers the front modal or active view, and repeat Enter is scoped', async t => {
    const page = await fixture(t, `<div data-dpad-region><button>First</button>
        <button class="view-switch-button" aria-pressed="true" id="active">View</button></div>
        <button id="outside">Outside</button><div role="dialog" aria-modal="true"><button>Old dialog</button></div>
        <div role="alertdialog" aria-modal="true"><button id="modal">Front dialog</button></div>`);
    await pressTo(page, 'Enter', '#modal');
    await page.locator('[aria-modal]').evaluateAll(elements => elements.forEach(el => el.remove()));
    await pressTo(page, 'ArrowDown', '#active');
    assert.equal(await canceled(page, 'Enter', { repeat: true }), true);
    await page.locator('#outside').focus();
    assert.equal(await canceled(page, 'Enter', { repeat: true }), false);
});

test.describe('D-pad in EffeTune', () => {
    let server;
    test.before(async () => { server = await startIsolatedStaticServer(); });
    test.after(() => stopIsolatedStaticServer(server?.child));

    async function appPage(t, mobile = false) {
        const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        t.after(async () => {
            await page.close();
            assert.deepEqual(errors, []);
        });
        await page.addInitScript(inputDeviceId => {
            window.EFFECTUNE_DEV_SERVER = true;
            localStorage.setItem('effetune_app_config', JSON.stringify({ language: 'en', onboardingTourShown: true }));
            localStorage.setItem('effetune_audio_preferences', JSON.stringify({ inputDeviceId, useWasmDsp: false }));
        }, NO_AUDIO_INPUT_DEVICE_ID);
        await page.goto(server.baseURL + '/effetune.html', { waitUntil: 'commit' });
        await page.waitForFunction(() => window.app?.initialized);
        return page;
    }

    async function catalogPage(t, initialView, count, viewport, extraFolders = 0) {
        const page = await appPage(t);
        if (viewport) await page.setViewportSize(viewport);
        await page.context().route('**/seed-library-catalog.mjs', route => route.fulfill({
            contentType: 'text/javascript', headers: { 'Cross-Origin-Embedder-Policy': 'require-corp' }, body: `
                import { WebSqliteCatalogRepository } from '/js/library/repository/web-catalog-repository.js';
                import { createReferenceFixtureLoader } from '/tools/library-scale/reference-fixture.mjs';
                const repository = new WebSqliteCatalogRepository({ authority: 'test' });
                try {
                    await repository.open();
                    const complete = repository.completeMetadataParseBatch.bind(repository);
                    repository.completeMetadataParseBatch = batch => {
                        for (const { request } of batch.completions) {
                            if (${initialView === 'albums'}) request.metadata.album = 'Album ' + request.metadata.trackUid;
                            else request.metadata.album += '作品集'.repeat(180);
                        }
                        return complete(batch);
                    };
                    await createReferenceFixtureLoader(repository)({ count: ${count}, seed: 42 });
                    if (${extraFolders}) await repository.upsertFolders(Array.from({length: ${extraFolders}}, (_, i) => ({
                        id: 'folder-' + i, kind: 'web-fsa', displayName: 'Music ' + i, status: 'active',
                        lifecycleVersion: 1, scanGeneration: 0, addedAt: i + 2, lastScanAt: null
                    })));
                    await repository.close();
                    postMessage(null);
                } catch (error) { postMessage(error.stack ?? String(error)); }
            `
        }));
        await page.evaluate(async initialView => {
            const worker = new Worker('/seed-library-catalog.mjs', { type: 'module' });
            try {
                await new Promise((resolve, reject) => {
                    worker.onmessage = event => event.data ? reject(new Error(event.data)) : resolve();
                    worker.onerror = event => reject(new Error(event.message));
                });
            } finally {
                worker.terminate();
            }
            await window.uiManager.showLibraryView({ initialView, focusSearch: false });
        }, initialView);
        await page.locator('.library-paged-row[data-ordinal="0"]').first().waitFor();
        return page;
    }

    async function delayCatalogReads(page, methods, delay) {
        await page.evaluate(({ methods, delay }) => {
            const manager = window.uiManager.libraryView.manager;
            window.catalogReads = [];
            let pending = 0;
            window.repeatsDuringRead = 0;
            document.addEventListener('keydown', event => {
                if (event.isTrusted && event.repeat && pending) window.repeatsDuringRead++;
            }, true);
            for (const method of methods) {
                const read = manager[method].bind(manager);
                manager[method] = async request => {
                    pending++;
                    try {
                        await new Promise(resolve => setTimeout(resolve, delay));
                        const result = await read(request);
                        window.catalogReads.push([method, result.pageStartOrdinal, result.rows.length]);
                        return result;
                    } finally { pending--; }
                };
            }
        }, { methods, delay });
    }

    async function holdToOrdinal(page, key, boundary, maxRepeats) {
        const visited = new Set();
        try {
            for (let repeat = 0; repeat < maxRepeats; repeat++) {
                await page.keyboard.down(key);
                await new Promise(resolve => setTimeout(resolve, 30));
                const [ordinal, loss] = await page.evaluate(() => [
                    Number(document.activeElement.closest('.library-paged-row')?.dataset.ordinal ?? -1),
                    window.trackFocusLoss
                ]);
                assert.ok(!loss, JSON.stringify(loss));
                if (ordinal >= 0) visited.add(ordinal);
                if (ordinal === boundary) return visited;
            }
            assert.fail(JSON.stringify({ key, boundary, lastFocused: [...visited].at(-1),
                reads: await page.evaluate(() => window.catalogReads.slice(-8)) }));
        } finally { await page.keyboard.up(key); }
    }

    test('track Page Down and Page Up traverse a multi-page SQLite catalog', async t => {
        const count = 2_401;
        const page = await catalogPage(t, 'tracks', count, { width: 3440, height: 2400 });
        await delayCatalogReads(page, ['readContextPageAtOrdinal', 'queryTracks'], 90);
        const { step, nearPageEnd } = await page.evaluate(() => {
            const view = window.uiManager.libraryView;
            return { step: Math.floor(view.content.clientHeight / view.getTrackRowHeight()),
                nearPageEnd: view.pagedState.rows.length - 3 };
        });
        const initial = nearPageEnd % step;
        await page.locator(`.library-paged-row[data-ordinal="${initial}"]`).focus();
        await page.evaluate(() => {
            const view = window.uiManager.libraryView;
            let lastOrdinal = 0;
            function checkFocus() {
                const active = document.activeElement;
                const row = active.closest('.library-paged-row');
                if (!view.content.contains(active)) {
                    window.trackFocusLoss = { lastOrdinal, active: active.tagName, scrollTop: view.content.scrollTop,
                        viewport: view.pagedViewportOrdinal, reads: window.catalogReads.slice(-3) };
                    return;
                }
                if (row) lastOrdinal = Number(row.dataset.ordinal);
                requestAnimationFrame(checkFocus);
            }
            checkFocus();
        });
        for (let ordinal = initial + step; ordinal <= nearPageEnd; ordinal += step) {
            await page.keyboard.down('PageDown');
            await page.waitForFunction(target => document.activeElement.dataset.ordinal === String(target), ordinal);
        }
        // Let overscan publish its uncached page between two repeat events.
        await page.waitForFunction(() => window.catalogReads.some(([method]) => method === 'readContextPageAtOrdinal'));
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await page.evaluate(() => document.activeElement.dataset.ordinal), String(nearPageEnd),
            JSON.stringify(await page.evaluate(() => window.trackFocusLoss)));
        for (const [key, boundary] of [['PageDown', count - 1], ['PageUp', 0]]) {
            await holdToOrdinal(page, key, boundary, 190);
        }
    });

    test('held ArrowDown keeps its column through uncached SQLite album pages on a tall display', async t => {
        const count = 648;
        const page = await catalogPage(t, 'albums', count, { width: 3440, height: 2400 });
        const [total, columns] = await page.evaluate(() => [window.uiManager.libraryView.pagedState.totalCount, window.uiManager.libraryView.pagedGridColumns]);
        assert.equal(total, count);
        assert.ok(columns > 1);
        const column = (count - 1) % columns;
        await page.locator(`[data-ordinal="${column}"] .library-paged-entity-open`).focus();
        await delayCatalogReads(page, ['readContextPageAtOrdinal', 'queryEntities'], 250);
        const visited = await holdToOrdinal(page, 'ArrowDown', count - 1, Math.ceil(count / columns) + 100);
        assert.ok([...visited].every(ordinal => ordinal % columns === column));
        assert.equal(await page.locator(`[data-ordinal="${count - 1}"] .library-paged-entity-open:focus`).count(), 1);
        const reads = await page.evaluate(() => ({ pages: window.catalogReads.map(([, start]) => start),
            repeats: window.repeatsDuringRead }));
        for (const start of [200, 400, 600]) assert.ok(reads.pages.includes(start), JSON.stringify(reads));
        assert.ok(reads.repeats > 0);
    });

    test('album and playlist card sizes stay stable when switching between scrolling and short grids', async t => {
        const page = await catalogPage(t, 'albums', 50, { width: 1768, height: 900 });
        await page.evaluate(async () => {
            const { playlists } = window.uiManager.libraryView.manager;
            await playlists.create('One');
            await playlists.create('Two');
        });
        // Only Albums needs a scrollbar. Its gutter crosses the eight-column breakpoint.
        await page.addStyleTag({ content: `
            .library-content { width: 1526px; box-sizing: border-box }
            .library-content:has(.library-paged-row[data-ordinal="10"]) { scrollbar-gutter: stable }
            .library-content::-webkit-scrollbar { width: 15px }
        ` });
        const card = ordinal => `.library-paged-media-card[data-ordinal="${ordinal}"] .library-paged-entity-open`;
        const size = () => page.locator('.library-paged-media-card').first().evaluate(row => {
            const { width, height } = row.getBoundingClientRect();
            return { width, height };
        });
        for (const view of ['playlists', 'albums']) {
            await page.locator(`.library-nav-item[data-view="${view}"]`).click();
            await page.locator(view === 'playlists' ? '.library-new-playlist' : '.library-paged-media-card[data-ordinal="10"]').waitFor();
            await page.locator(card(0)).focus();
            const before = await size();
            await pressTo(page, 'ArrowRight', card(1));
            assert.deepEqual(await size(), before, view);
            await pressTo(page, 'ArrowLeft', card(0));
            assert.deepEqual(await size(), before, view);
        }
    });

    test('folder names and actions keep separate horizontal paths and stable card widths', async t => {
        const page = await catalogPage(t, 'tracks', 50, { width: 1768, height: 900 }, 7);
        // The fixture has no FSA handles. Keep one folder that needs to reconnect.
        await page.evaluate(() => {
            const manager = window.uiManager.libraryView.manager;
            const query = manager.queryEntities.bind(manager);
            manager.queryEntities = async request => {
                const result = await query(request);
                result.rows.forEach((row, i) => { row.status = i === 2 ? 'needs-permission' : 'active'; });
                return result;
            };
        });
        // A scrolling Tracks list and a short Folders grid straddle the eight-column breakpoint.
        await page.addStyleTag({ content: `
            .library-content { width: 1526px; box-sizing: border-box }
            .library-content:has(.library-paged-tracks) { scrollbar-gutter: stable }
            .library-content::-webkit-scrollbar { width: 15px }
        ` });
        await page.locator('.library-nav-item[data-view="folders"]').click();
        const folder = (ordinal, part = 'main') => `[data-ordinal="${ordinal}"] .library-paged-folder-${part}`;
        const cardWidth = () => page.locator('.library-paged-folder-row').first().evaluate(row => row.getBoundingClientRect().width);
        await page.locator(folder(0)).focus();
        const width = await cardWidth();
        await pressTo(page, 'ArrowRight', folder(1));
        assert.equal(await cardWidth(), width);
        assert.deepEqual(await page.locator(folder(1)).evaluate(main => [
            getComputedStyle(main).outlineStyle, getComputedStyle(main.parentElement, '::after').outlineStyle
        ]), ['none', 'solid']);
        await pressTo(page, 'ArrowLeft', folder(0));
        await pressTo(page, 'ArrowDown', folder(0, 'rescan'));
        await pressTo(page, 'ArrowRight', folder(0, 'remove'));
        await pressTo(page, 'ArrowRight', folder(1, 'rescan'));
        await pressTo(page, 'ArrowLeft', folder(0, 'remove'));
        await pressTo(page, 'ArrowUp', folder(0));
        // Longer labels can wrap the buttons onto separate lines.
        await page.addStyleTag({ content: '.library-paged-folder-actions button { flex-basis: 100% }' });
        await pressTo(page, 'ArrowDown', folder(0, 'rescan'));
        await pressTo(page, 'ArrowDown', folder(0, 'remove'));
        await pressTo(page, 'ArrowDown', folder(7));
        await page.locator(folder(2)).focus();
        await pressTo(page, 'ArrowDown', folder(2, 'rescan'));
        await pressTo(page, 'ArrowUp', folder(2, 'reconnect'));
        await pressTo(page, 'ArrowUp', folder(2));
        await page.locator(folder(0)).focus();
        await page.locator('.library-content:visible').evaluate(content => { content.style.height = '225px'; });
        await page.keyboard.press('ArrowDown');
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        assert.equal(await page.locator(folder(0, 'rescan') + ':focus').count(), 1);
    });

    test('desktop view switch, Library navigation, settings, and expanded Visualizer', async t => {
        const page = await appPage(t);
        await page.evaluate(() => { delete Element.prototype.checkVisibility; });
        await pressTo(page, 'ArrowDown', '#effectPipelineButton');
        await pressTo(page, 'ArrowRight', '#openLibraryButton');
        await page.keyboard.press('Enter');
        await page.waitForSelector('body.view-library .library-nav-item');
        await page.keyboard.press('ArrowDown');
        assert.equal(await page.evaluate(() => !!document.activeElement.closest('.library-view')), true);
        // Escape also works when the geometric destination is the search field.
        if (!await page.locator('.library-nav-item:focus').count()) await page.keyboard.press('Escape');
        const start = await page.locator('.library-nav-item:focus').getAttribute('data-view');
        await page.keyboard.press('ArrowDown');
        const next = await page.locator('.library-nav-item:focus').getAttribute('data-view');
        assert.notEqual(next, start);
        await page.keyboard.press('ArrowUp');
        assert.equal(await page.locator('.library-nav-item:focus').getAttribute('data-view'), start);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await page.waitForFunction(view => window.uiManager.libraryView.currentView === view, next);

        const settings = page.locator('#settingsMenuButton');
        await settings.press('Enter');
        assert.equal(await page.locator('#settingsMenu button:visible:enabled').first().evaluate(el => el === document.activeElement), true);
        await pressTo(page, 'Backspace', '#settingsMenuButton');
        assert.equal(await page.locator('#settingsMenu').isVisible(), false);
        await settings.click();
        assert.equal(await settings.evaluate(el => el === document.activeElement), true);
        await settings.click();

        await page.locator('#visualizerButton').press('Enter');
        const expand = page.locator('body.view-visualizer .visualizer-expand');
        await expand.waitFor();
        await pressTo(page, 'ArrowDown', '#whatsThisLink');
        await page.keyboard.press('ArrowDown');
        assert.equal(await page.locator('.visualizer-toolbar :focus').count(), 1,
            await page.evaluate(() => document.activeElement.outerHTML.slice(0, 250)));
        await pressTo(page, 'ArrowDown', '.visualizer-expand');
        await page.keyboard.press('Enter');
        await page.waitForSelector('.visualizer-expand[aria-pressed="true"]');
        await page.keyboard.press('Backspace');
        assert.equal(await expand.getAttribute('aria-pressed'), 'false');
    });

    test('player volume, queue expansion, and network output picker', async t => {
        const page = await appPage(t);
        await page.evaluate(async () => {
            const player = await window.uiManager.createAudioPlayer([], false);
            player.ui.createPlayerUI();
        });
        await page.locator('.speed-button').focus();
        await pressTo(page, 'ArrowRight', '.player-volume');
        const volume = await page.locator('.player-volume').inputValue();
        await pressTo(page, 'ArrowRight', '.player-mute');
        await pressTo(page, 'ArrowRight', '.expand-button');
        assert.equal(await page.locator('.player-volume').inputValue(), volume);
        await page.keyboard.press('Enter');
        await page.waitForSelector('.audio-player[data-expanded="true"] > .player-playlist', { state: 'attached' });

        await page.evaluate(async () => {
            const { initNetworkOutputPicker } = await import('/js/electron/networkOutputPicker.js');
            const status = { enabled: true, targets: [], localEnabled: true };
            window.electronAPI = { networkOutputV1: {
                getStatus: async () => status, setPickerOpen: async () => status, onStatus() {}
            } };
            try {
                initNetworkOutputPicker(window.uiManager);
            } finally {
                delete window.electronAPI;
            }
        });
        await page.locator('#networkOutputButton').press('Enter');
        await page.waitForFunction(() => document.activeElement.closest('#networkOutputPicker:popover-open'));
        await page.keyboard.press('Backspace');
        await page.waitForFunction(() => document.activeElement.id === 'networkOutputButton');
        assert.equal(await page.locator('#networkOutputPicker').isVisible(), false);
    });

    test('mobile bottom views and Back across a single Library history entry', async t => {
        const page = await appPage(t, true);
        await page.evaluate(() => { delete Element.prototype.checkVisibility; });
        await page.locator('.mobile-menu-button').press('Enter');
        assert.equal(await page.locator('.mobile-overflow-menu button:visible:enabled').first()
            .evaluate(el => el === document.activeElement), true);
        await pressTo(page, 'Backspace', '.mobile-menu-button');
        await page.locator('.mobile-menu-button').blur();
        await pressTo(page, 'ArrowDown', '.mobile-bottom-button[aria-current="page"]');
        await page.locator('.mobile-bottom-button[data-view="player"]').focus();
        await pressTo(page, 'ArrowRight', '.mobile-bottom-button[data-view="library"]');
        await pressTo(page, 'ArrowRight', '.mobile-bottom-button[data-view="effects"]');
        await pressTo(page, 'ArrowLeft', '.mobile-bottom-button[data-view="library"]');
        await page.keyboard.press('Enter');
        await page.waitForSelector('body.view-library .library-content');
        const previous = await page.evaluate(() => {
            const view = window.uiManager.libraryView;
            view.navigateToView('albums');
            const index = history.state.index;
            view.navigateToDetail({ type: 'album', id: 'dpad-test', name: 'D-pad test' });
            view.content.focus();
            return index;
        });
        await page.keyboard.press('Backspace');
        await page.waitForFunction(index => history.state.index === index && !window.uiManager.libraryView.detail, previous);
        assert.equal(await page.evaluate(() => window.uiManager.libraryView.currentView), 'albums');
    });
});
