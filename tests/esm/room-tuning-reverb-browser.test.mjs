import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';

test('Room Tuning Reverb switches saved layouts, updates and restores in the extension', async t => {
    const browser = await chromium.launch({ args: ['--allow-file-access-from-files'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 720, height: 720 } });
    await page.route('**/effetune.html', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!DOCTYPE html>' }));
    await page.goto(new URL('../../effetune.html', import.meta.url).href);
    await page.setContent(`<!DOCTYPE html><meta charset="utf-8"><link rel="stylesheet" href="css/effetune.css">
        <link rel="stylesheet" href="css/effetune-mobile.css">
        <link rel="stylesheet" href="plugins/reverb/ir_reverb.css">
        <style>input { transition: none !important }</style>
        <body class="layout-desktop"><script src="plugins/plugin-base.js"></script>
        <script src="plugins/reverb/rs_reverb.js"></script>
        <script src="plugins/reverb/room_tuning_reverb.js"></script></body>`);
    await page.evaluate(async () => {
        await import('./js/ui/range-fill.js');
        await RoomTuningReverbPlugin.loadDefinition();
        window.uiManager = {
            userLanguage: 'ja',
            t(key) { return key === 'roomTuningReverb.stereo' ? 'ステレオを選択' : key; },
            updateURL() {}
        };
        const { ProjectStore } = await import('./features/room-tuning/storage.js');
        const { createProject } = await import('./features/room-tuning/model.js');
        window.store = new ProjectStore();
        store.save(createProject({ name: 'Studio' }));
        store.save(createProject({ name: 'Living room '.repeat(10).trim() }));
        const { IrLibraryService } = await import('./js/ir-library/service.js');
        const { IrLibraryStore } = await import('./js/ir-library/ir-library-store.js');
        window.openLibrary = async () => {
            const files = new Map();
            const backend = {
                read: async name => files.get(name)?.slice() || null,
                exists: async name => files.has(name),
                writeAtomic: async (name, bytes) => files.set(name, new Uint8Array(bytes).slice()),
                remove: async name => files.delete(name),
                list: async () => [...files.keys()],
                cleanupTemporary: async () => {}
            };
            return new IrLibraryService(await new IrLibraryStore(backend).open());
        };
        window.irLibraryService = await openLibrary();
        window.plugin = new RoomTuningReverbPlugin();
        plugin.id = 1;
        document.body.append(plugin.createUI());
    });
    const status = page.getByRole('status');
    const button = page.getByRole('button', { name: 'Update' });
    const room = page.getByRole('combobox');
    const height = () => status.evaluate(el => {
        const panel = el.parentElement;
        if (panel.lastElementChild !== el || el.scrollHeight > el.clientHeight || el.title !== el.textContent) {
            throw new Error('The full status must be available in one line below the controls');
        }
        return panel.offsetHeight;
    });
    const confirm = async () => {
        await page.waitForFunction(() => plugin._candidate || plugin.roomIrStatus.error);
        assert.equal(await page.evaluate(() => plugin.roomIrStatus.error), undefined);
        await page.evaluate(() => plugin.onWasmAssetState(0, 3, plugin._candidate.revision));
    };
    const fits = () => page.evaluate(() => [...document.querySelectorAll('input, select, button')].every(el =>
        el.getBoundingClientRect().right <= innerWidth));
    const checkWetLevel = async expected => {
        assert.equal(await page.evaluate(() => plugin.dw), expected);
        for (const role of ['slider', 'spinbutton']) {
            assert.equal(await page.getByRole(role).first().evaluate(el => el.valueAsNumber), expected);
        }
    };
    const compareControls = async () => {
        const results = await page.evaluate(() => {
            const reference = new RSReverbPlugin();
            const other = reference.createUI();
            document.body.append(other);
            const styles = root => ['input[type=range]', 'input[type=number]'].map(selector => {
                const el = root.querySelector(selector);
                const control = getComputedStyle(el);
                const row = getComputedStyle(el.parentElement);
                return [control.color, control.backgroundColor, control.height, control.margin, row.margin, row.gap];
            });
            const pairs = ['graphite', 'paper'].map(theme => {
                document.documentElement.dataset.theme = theme;
                return [styles(document.querySelector('.ir-reverb-ui')), styles(other)];
            });
            other.remove();
            reference.cleanup();
            return pairs;
        });
        for (const [actual, standard] of results) assert.deepEqual(actual, standard);
        await page.getByRole('slider').first().press('ArrowRight');
        assert.equal(await page.evaluate(() => plugin.dw), Number(await page.getByRole('spinbutton').first().inputValue()));
    };
    await checkWetLevel(0);
    await compareControls();
    const desktop = await height();
    await page.evaluate(() => plugin.setParameters({ channel: 'L' }));
    assert.equal(await status.innerText(), 'ステレオを選択');
    assert.equal(await height(), desktop);
    assert.ok(await button.isDisabled());
    await page.evaluate(() => plugin.setParameters({ channel: null }));
    assert.ok(await button.isDisabled());
    await room.selectOption({ label: 'Studio' });
    await confirm();
    assert.match(await status.innerText(), /Active: Current · Studio/);
    assert.equal(await height(), desktop);
    const execution = (state, reason) => page.evaluate(({ state, reason }) => plugin.onMessage({
        type: 'dspExecutionState', pluginId: plugin.id, pluginType: plugin.constructor.name,
        validated: true, state, reason
    }), { state, reason });
    await execution('bypassed', 'wasmUnavailable');
    assert.ok(await button.isDisabled());
    await execution('bypassed', 'rolloutDisabled');
    assert.ok(await button.isDisabled());
    assert.match(await status.innerText(), /processing is disabled/);
    await execution('pending');
    assert.ok(await button.isEnabled());
    assert.ok(await fits());
    await page.setViewportSize({ width: 360, height: 720 });
    await page.evaluate(() => { document.body.className = 'layout-mobile'; });
    await compareControls();
    const mobile = await height();
    await page.evaluate(() => {
        for (const layout of ['plan', 'current', 'plan']) document.querySelector('[value=' + layout + ']').click();
    });
    assert.match(await status.innerText(), /^Generating reverb… · Active: Current · Studio/);
    assert.equal(await height(), mobile);
    assert.ok(await fits());
    await confirm();
    assert.match(await status.innerText(), /Active: Plan · Studio/);
    const setBypass = bypass => page.evaluate(which => {
        plugin.setEnabled(which !== 'effect');
        plugin._setSectionEnabled(which !== 'section');
        plugin.audioManager = { masterBypass: which === 'master' };
        plugin.onPipelinePositionChanged();
    }, bypass);
    for (const bypass of ['effect', 'section', 'master', 'none']) {
        const layout = await page.getByLabel('Plan').isChecked() ? 'Current' : 'Plan';
        await setBypass(bypass);
        assert.equal((await status.innerText()).includes('Active:'), bypass === 'none');
        await page.getByLabel(layout).check();
        assert.equal(await page.evaluate(() => plugin._candidate?.room.layout), layout.toLowerCase());
        if (bypass !== 'none') {
            assert.match(await status.innerText(), /^Processing is bypassed for this effect\./);
            assert.equal(await height(), mobile);
            await setBypass('none');
        }
        assert.match(await status.innerText(), /^Preparing reverb/);
        await confirm();
        assert.equal(await status.innerText(), 'Active: ' + layout + ' · Studio');
        assert.equal(await height(), mobile);
    }
    await button.click();
    assert.match(await status.innerText(), /^Generating reverb/);
    assert.equal(await height(), mobile);
    await confirm();
    await room.selectOption({ label: 'Living room '.repeat(10).trim() });
    await confirm();
    assert.match(await status.innerText(), /^Active: Plan · Living room/);
    assert.ok(await status.evaluate(el => {
        const prefix = document.createRange();
        prefix.setStart(el.firstChild, 0);
        prefix.setEnd(el.firstChild, 'Active: Plan'.length);
        return el.scrollWidth > el.clientWidth && el.scrollLeft === 0 &&
            prefix.getBoundingClientRect().right <= el.getBoundingClientRect().right;
    }));
    assert.equal(await height(), mobile);
    const deleteSelectedRoom = async () => {
        await page.evaluate(() => store.remove(document.querySelector('select').value));
        await button.click();
        await page.waitForFunction(() => !document.querySelector('select').value);
        assert.ok(await button.isDisabled());
        assert.equal(await height(), mobile);
    };
    await deleteSelectedRoom();
    assert.match(await status.innerText(), /^Room unavailable\..*Active: Plan · Living room/);
    await room.selectOption({ label: 'Studio' });
    assert.match(await status.innerText(), /^Generating reverb/);
    await confirm();
    await page.getByRole('checkbox').uncheck();
    assert.equal(await page.getByRole('slider').nth(1).isDisabled(), true);
    await deleteSelectedRoom();
    assert.match(await status.innerText(), /^Create a room in Settings > Room Tuning.*Active: Plan · Studio/);
    assert.equal(await page.evaluate(() => plugin.roomIrStatus.state), 'ready');
    await page.evaluate(async () => {
        const { createProject } = await import('./features/room-tuning/model.js');
        store.save(createProject({ name: 'Studio' }));
        const { serializePipeline } = await import('./extension/model.js');
        const { applySerializedState } = await import('./js/utils/serialization-utils.js');
        plugin.setParameters({ dw: -18 });
        window.preset = serializePipeline([plugin]);
        plugin.cleanup();
        window.plugin = new RoomTuningReverbPlugin();
        plugin.id = 2;
        applySerializedState(plugin, preset[0]);
        document.body.replaceChildren(plugin.createUI());
    });
    await confirm();
    await checkWetLevel(-18);
    assert.match(await status.innerText(), /Active: Plan · Studio/);
    assert.equal(await page.getByRole('combobox').inputValue(), '');
    assert.ok(await button.isDisabled());
    const restored = await page.evaluate(async () => {
        const { PluginManager } = await import('./js/plugin-manager.js');
        const { DSP_PARAM_PACKERS } = await import('./js/audio/dsp-params.generated.js');
        const { createPipelineModels } = await import('./extension/model.js');
        const { applySerializedState } = await import('./js/utils/serialization-utils.js');
        const { capturePreparationStatuses, observePreparationStatus, mirrorPreparationStatus,
            refreshPreparationStatuses } = await import('./extension/preparation-status-bridge.js');
        const { references } = await import('./js/user-data-backup/portable.js');
        const { ExtensionIrLibraryClient, ExtensionIrLibraryHost } = await import('./extension/ir-library.js');
        window.dspParamPackers = DSP_PARAM_PACKERS;
        const manager = new PluginManager();
        manager.pluginClasses[plugin.name] = RoomTuningReverbPlugin;
        const [reference] = references({ kind: 'pipeline', data: preset });
        const backup = (await irLibraryService.store.readBackupSnapshot()).find(item => item.entry.irId === reference.id);
        const host = new ExtensionIrLibraryHost(await openLibrary(), {});
        plugin.cleanup();
        window.irLibraryService = new ExtensionIrLibraryClient({
            async request(command, args) {
                if (command !== 'irLibrary') throw new Error('Wrong request');
                return host.request(args, 'test');
            }
        });
        let statuses = [];
        window.workletNode = { context: { sampleRate: 48000 }, port: new MessageChannel().port1 };
        const editor = manager.createPlugin(plugin.name);
        editor.id = preset[0].id;
        editor.setWasmAssetTargetResolver(() => []);
        mirrorPreparationStatus(editor, () => statuses);
        applySerializedState(editor, preset[0]);
        const ui = editor.createUI();
        const statusText = () => ui.querySelector('[role=status]').textContent;
        const offline = statusText();
        window.workletNode = null;
        const [missing] = await createPipelineModels(preset, manager, 96000);
        statuses = capturePreparationStatuses([missing]);
        refreshPreparationStatuses([editor]);
        const dry = missing.extensionInitialParameters;
        const missingState = [missing.ir === reference.id, dry.de, missing.getWasmAssets().size, statusText()];
        try {
            await missing.createOfflineDspState({ sampleRate: 96000, outputChannelCount: 2 });
        } catch (error) {
            missingState.push(error.userMessageKey);
        }
        missing.cleanup();
        await irLibraryService.appendBackupItem(backup, backup.originals[0].fileName);
        const [model] = await createPipelineModels(preset, manager, 96000);
        observePreparationStatus(model, () => { statuses = capturePreparationStatuses([model]); });
        model.onWasmAssetState(0, 3, model._candidate.revision);
        refreshPreparationStatuses([editor]);
        const live = statusText();
        statuses = [];
        refreshPreparationStatuses([editor]);
        const result = [ui.querySelector('select,button') === null, model.appliedRoom?.layout, model.de,
            offline, live, statusText(), editor.getWasmAssets().size];
        editor.cleanup();
        model.cleanup();
        return { result, missingState };
    });
    assert.deepEqual(restored.result, [true, 'plan', false, 'Saved: Plan · Studio', 'Active: Plan · Studio', 'Saved: Plan · Studio', 0]);
    const [kept, dry, assets, message, key] = restored.missingState;
    assert.deepEqual([kept, dry, assets, key], [true, false, 0, 'roomTuningReverb.error.offline']);
    assert.match(message, /Restore a backup/);
});
