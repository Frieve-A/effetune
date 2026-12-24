import assert from 'node:assert/strict';
import test from 'node:test';
import { VisualizerRenderer } from '../../js/visualizer/visualizer-renderer.js';
import { createDefaultLayout } from '../../js/visualizer/visualizer-model.js';
import { paintOf } from '../../js/visualizer/visualizer-gl-parts.js';
import { drawUnavailable } from '../../js/visualizer/visualizer-gl.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

// Draws one GL picture per frame on a GPU that needs `gpuMs` for it.
function slowGpu() {
    let now = 0;
    const state = { gpuMs: 0, compiled: true };
    const gl = new Proxy({
        isContextLost: () => false,
        checkFramebufferStatus: () => 'FRAMEBUFFER_COMPLETE',
        getExtension: () => ({ COMPLETION_STATUS_KHR: 'COMPLETION_STATUS_KHR' }),
        getProgramParameter: (program, name) => name === 'COMPLETION_STATUS_KHR' ? state.compiled : {},
        fenceSync: () => ({ doneAt: now + state.gpuMs }),
        getSyncParameter: fence => fence.doneAt <= now ? 'SIGNALED' : 'UNSIGNALED'
    }, { get: (target, name) => target[name] ?? (/^[A-Z]/.test(name) ? name : () => ({})) });
    const context = { clearRect() {}, save() {}, restore() {}, translate() {}, scale() {}, drawImage() {} };
    const createCanvas = () => ({ addEventListener() {}, getContext: type => type === 'webgl2' ? gl : context });
    const layout = { ...createDefaultLayout(), items: [] }, sources = { getModulators: () => ({}), getFrame: () => null };
    const renderer = new VisualizerRenderer({ width: 1280, height: 720, getContext: () => context });
    renderer.drawItem = () => {};
    renderer.effects.apply = (id, canvas) => {
        if (state.drawing !== false) {
            renderer.getStage().render({ width: 1280, height: 720, quality: renderer.quality, bloom: 0, prepare() {}, draw() {} });
        }
        return { canvas, opacity: 1 };
    };
    const run = (frames, { interval = 1000 / 60, quality = 'auto' } = {}) => withGlobals({
        document: { createElement: createCanvas }, performance: { now: () => now }
    }, () => {
        for (let frame = 0; frame < frames; frame++) {
            now += interval;
            renderer.draw(layout, sources, null, now / 1000, { quality });
        }
        return renderer.quality;
    });
    return { state, renderer, run };
}

test('A GPU that keeps finishing late lowers the automatic quality step by step, but not a fixed one', async () => {
    const { state, run } = slowGpu();
    state.gpuMs = 40;
    assert.equal(await run(30), 0);
    assert.equal(await run(30), 1);
    assert.equal(await run(600), 3);
    assert.equal(await run(200, { quality: 'high' }), 0);
});

test('A GPU that finishes in time keeps the quality at any display rate and after a long pause', async () => {
    const { state, run } = slowGpu();
    state.gpuMs = 12;
    for (const rate of [30, 60, 144]) assert.equal(await run(600, { interval: 1000 / rate }), 0, `${rate} Hz`);
    state.gpuMs = 900;
    assert.equal(await run(100, { interval: 1000 }), 0);
});

test('An item stays empty without counting as undrawable until its shaders are compiled', async () => {
    const { state, renderer, run } = slowGpu();
    await run(1);
    const stage = renderer.getStage();
    const render = () => stage.render({ width: 1280, height: 720, quality: 0, bloom: 0, prepare() {}, draw() {
        stage.program('new-item', 'vertex', 'fragment');
    } });
    state.compiled = false;
    assert.equal(render(), null);
    assert.equal(stage.lost, true);
    // An item whose shaders are ready is not held up.
    assert.ok(stage.render({ width: 1280, height: 720, quality: 0, bloom: 0, prepare() {}, draw() {} }));
    state.compiled = true;
    assert.ok(render());
    assert.equal(stage.lost, false);
});

test('The quality returns after a while without late frames, and later each time', async () => {
    const { state, run } = slowGpu(), seconds = 60;
    for (const wait of [25, 55]) {
        state.gpuMs = 40;
        assert.equal(await run(80), 2);
        assert.equal(await run(60 * seconds), 3);
        state.gpuMs = 2;
        assert.equal(await run(wait * seconds), 3);
        assert.equal(await run(15 * seconds), 0);
    }
});

test('A picture of a fixed size neither lowers the quality nor hides the others that do', async () => {
    const { state, renderer, run } = slowGpu();
    const { apply } = renderer.effects;
    const drawFixed = () => renderer.getStage().render({ width: 1280, height: 720, maxSize: 1600, bloom: 0, prepare() {}, draw() {} });
    state.gpuMs = 40;
    renderer.effects.apply = (id, canvas) => (drawFixed(), { canvas, opacity: 1 });
    assert.equal(await run(600), 0);
    renderer.effects.apply = (id, canvas) => {
        const result = apply(id, canvas);
        drawFixed();
        return result;
    };
    assert.equal(await run(600), 3);
});

test('The quality returns at once after the GL items have changed or gone', async () => {
    const { state, renderer, run } = slowGpu();
    state.gpuMs = 40;
    assert.equal(await run(80), 2);
    state.gpuMs = 2;
    assert.equal(await run(600), 2);
    renderer.glStage.createScope();
    assert.equal(await run(600), 0);

    state.gpuMs = 40;
    assert.equal(await run(80), 2);
    state.drawing = false;
    assert.equal(await run(600), 0);
});

// Draws the message on a canvas where every character is half as wide as the font is high.
function unavailableMessage(width, height, window) {
    const lines = [];
    const context = {
        canvas: { width, height }, save() {}, restore() {}, resetTransform() {},
        measureText(text) { return { width: text.length * parseFloat(this.font) / 2 }; },
        fillText(text, x, y) { lines.push({ text, y, size: parseFloat(this.font), width: this.measureText(text).width }); }
    };
    return withGlobals({ window }, () => drawUnavailable(context, '#ffffff', 1)).then(() => lines);
}

test('The unavailable message tells desktop and browser users what to do', async () => {
    const text = async window => (await unavailableMessage(960, 540, window)).map(line => line.text).join(' ');
    assert.match(await text({}), /in your browser and reopen/);
    assert.match(await text({ electronAPI: {} }), /in Settings > Config\.\.\., then restart EffeTune\.$/);
    const keys = [];
    const uiManager = { t: key => (keys.push(key), 'translated') };
    assert.equal(await text({ uiManager }), 'translated');
    assert.equal(await text({ uiManager, electronAPI: {} }), 'translated');
    assert.deepEqual(keys, ['visualizer.drumsUnavailable', 'visualizer.drumsUnavailableDesktop']);
});

test('The unavailable message wraps into a narrow item and keeps its beginning in a low one', async () => {
    const narrow = await unavailableMessage(120, 240, { electronAPI: {} });
    assert.ok(narrow.length > 3);
    for (const line of narrow) assert.ok(line.width <= 120 * .92, line.text);
    assert.equal(narrow[0].size, 13);
    const low = await unavailableMessage(120, 40, { electronAPI: {} });
    assert.equal(low[0].size, 10);
    assert.match(low[0].text, /^3D view/);
    assert.ok(low[0].y > 0 && low[0].y < 10);

    const japanese = '3D表示を利用できません。「ハードウェア」をオンにして、再起動してください。';
    for (let width = 40; width <= 200; width += 7) {
        const lines = await unavailableMessage(width, 2000, { uiManager: { t: () => japanese } });
        assert.equal(lines.map(line => line.text).join(''), japanese);
        for (const { text } of lines) assert.doesNotMatch(text, /^[。、」ェー]|「$/, `${width}: ${text}`);
    }
});

test('A gradient over one octave gives a note the same color in every octave', () => {
    const paint = (mapping, { direction = 'frequency', low = 36 } = {}) => paintOf({
        mode: 'gradient', direction, mapping, color: '#ffffff', motion: { mode: 'none', speed: 0, reverse: false },
        stops: [{ pos: 0, color: '#ff0000' }, { pos: .5, color: '#00ff00' }, { pos: 1, color: '#0000ff' }]
    }, 0, position => low + position * 48);
    const colorOf = ({ colorAt }, midi) => colorAt((midi - 36) / 48);
    const octave = paint('octave'), range = paint('range');
    assert.deepEqual(colorOf(octave, 43), colorOf(octave, 67));
    assert.notDeepEqual(colorOf(range, 43), colorOf(range, 67));
    // The 12 notes divide the gradient evenly, and the whole width of a C has the color of a C.
    assert.deepEqual(colorOf(octave, 66), [0, 255, 0]);
    for (const midi of [59.51, 60]) assert.deepEqual(colorOf(octave, midi), [255, 0, 0]);
    assert.notDeepEqual(colorOf(octave, 59.49), [255, 0, 0]);
    assert.notEqual(octave.key, paint('octave', { low: 24 }).key);

    const [first, second] = ['octave', 'range'].map(mapping => paint(mapping, { direction: 'intensity' }));
    assert.equal(first.source, 1);
    assert.deepEqual(first.colorAt(.7), second.colorAt(.7));
});
