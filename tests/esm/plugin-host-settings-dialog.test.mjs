import assert from 'node:assert/strict';
import test from 'node:test';
import { openPluginHostSettingsDialog } from '../../js/ui/plugin-host-settings-dialog.js';
import { createFakeDocument } from '../helpers/fake-dom.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(initial) {
    const doc = createFakeDocument();
    const create = doc.createElement;
    const connected = node => node === doc.body || (!!node.parentNode && connected(node.parentNode));
    const descendants = node => node.children.flatMap(child => [child, ...descendants(child)]);
    doc.createElement = tag => {
        const node = create.call(doc, tag);
        Object.defineProperty(node, 'isConnected', { get: () => connected(node) });
        node.focus = () => { doc.activeElement = node; };
        node.append = (...nodes) => nodes.forEach(child => node.appendChild(child));
        node.replaceChildren = (...nodes) => { [...node.children].forEach(child => node.removeChild(child)); node.append(...nodes); };
        node.remove = () => node.parentNode?.removeChild(node);
        node.click = () => node.dispatchEvent('click');
        node.querySelector = () => descendants(node).find(child => child.getAttribute('role') === 'dialog') || null;
        node.querySelectorAll = selector => descendants(node).filter(child => child.tagName === selector.toUpperCase());
        return node;
    };
    doc.querySelector = () => descendants(doc.body).find(node => node.className.includes('plugin-host-settings-overlay')) || null;
    const calls = [];
    let listener = null;
    let snapshot = initial;
    const api = {
        catalog: async () => snapshot,
        rescan: async () => { calls.push(['rescan']); return { ok: true }; },
        addFolder: async () => { calls.push(['addFolder']); return api.addResult; },
        removeFolder: async id => { calls.push(['removeFolder', id]); return { ok: true }; },
        retry: async fid => { calls.push(['retry', fid]); return { ok: true }; },
        onCatalogChanged: cb => { listener = cb; return () => { listener = null; }; },
        addResult: { ok: true }
    };
    const t = (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key);
    const all = () => descendants(doc.body);
    return {
        doc, api, calls, t,
        setSnapshot: next => { snapshot = next; },
        emit: next => listener?.(next),
        hasListener: () => listener !== null,
        find: text => all().find(node => node.textContent === text),
        findAll: text => all().filter(node => node.textContent === text),
        byClass: className => all().find(node => node.className === className)
    };
}

const snapshot = (overrides = {}) => ({
    classes: [{ cid: 'a' }, { cid: 'b' }],
    folders: { standard: ['C:\\Program Files\\Common Files\\VST3'], added: [{ id: 'f1', label: 'D:\\Plugins' }] },
    failures: [{ fid: 'm1', file: 'Broken.vst3', reason: 'crash', at: 0, cids: [] }],
    scanning: false,
    ...overrides
});

test('renders folders, count and failures, and drives Add, Remove, Retry and Rescan', async () => {
    const f = fixture(snapshot());
    openPluginHostSettingsDialog({ win: { document: f.doc }, api: f.api, t: f.t });
    assert.equal(f.byClass('plugin-host-settings-status').textContent, 'pluginHost.settings.scanning');
    assert.ok(f.find('pluginHost.action.add').disabled);
    await tick();
    assert.equal(f.byClass('plugin-host-settings-status').textContent, 'pluginHost.settings.count:{"count":2}');
    assert.ok(f.find('C:\\Program Files\\Common Files\\VST3'));
    assert.ok(f.find('D:\\Plugins'));
    assert.ok(f.find('Broken.vst3 · pluginHost.failure.crash'));
    assert.ok(!f.find('pluginHost.action.add').disabled);

    await f.find('pluginHost.action.remove').click();
    await f.find('pluginHost.action.retry').click();
    await f.find('pluginHost.action.add').click();
    await f.find('pluginHost.action.rescan').click();
    assert.deepEqual(f.calls, [['removeFolder', 'f1'], ['retry', 'm1'], ['addFolder'], ['rescan']]);
    assert.ok(f.byClass('plugin-host-settings-error').hidden);

    f.emit(snapshot({ scanning: true, failures: [] }));
    assert.equal(f.byClass('plugin-host-settings-status').textContent, 'pluginHost.settings.scanning');
    assert.ok(f.find('pluginHost.action.rescan').disabled);
    assert.equal(f.find('pluginHost.settings.failedPlugins').parentNode.hidden, true);
});

test('shows the error for failed actions but not for a cancelled folder dialog', async t => {
    t.mock.method(console, 'error', () => {});
    const f = fixture(snapshot());
    openPluginHostSettingsDialog({ win: { document: f.doc }, api: f.api, t: f.t });
    await tick();
    const error = f.byClass('plugin-host-settings-error');
    f.api.addResult = { ok: false, cancelled: true };
    await f.find('pluginHost.action.add').click();
    assert.ok(error.hidden);
    f.api.addResult = { ok: false };
    await f.find('pluginHost.action.add').click();
    assert.ok(!error.hidden);
    f.api.addFolder = async () => { throw new Error('ipc'); };
    await f.find('pluginHost.action.add').click();
    assert.ok(!error.hidden);
});

test('opens once, closes with Escape and stops listening to catalog changes', async () => {
    const f = fixture(snapshot());
    const handle = openPluginHostSettingsDialog({ win: { document: f.doc }, api: f.api, t: f.t });
    await tick();
    assert.equal(openPluginHostSettingsDialog({ win: { document: f.doc }, api: f.api, t: f.t }), null);
    assert.ok(f.hasListener());
    await f.doc.dispatchEvent('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
    assert.ok(!f.hasListener());
    assert.equal(f.doc.listenerCount('keydown'), 0);
    assert.equal(f.doc.querySelector(), null);
    handle.close();
    assert.equal(openPluginHostSettingsDialog({ win: { document: f.doc }, api: undefined, t: f.t }), null);
});
