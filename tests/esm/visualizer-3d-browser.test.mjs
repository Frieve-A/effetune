import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { LAYOUTS_3D, SHAPES_3D, TYPES_3D } from '../../js/visualizer/visualizer-3d-types.js';

const ORIGIN = 'https://effetune.test';
// Set this to a folder to keep the pictures for a look at them.
const pictures = process.env.EFFETUNE_VISUALIZER_3D_PICTURES;
let browser, page;

test.before(async () => {
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    await page.route(`${ORIGIN}/**`, route => {
        const path = new URL(route.request().url()).pathname;
        return path === '/' ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' })
            : route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: readFileSync(new URL(`../..${path}`, import.meta.url)) });
    });
    // Without this extension the stage waits for its shaders, so the first frame already has a picture.
    await page.addInitScript(() => {
        const { getExtension } = WebGL2RenderingContext.prototype;
        WebGL2RenderingContext.prototype.getExtension = function (name) {
            return name === 'KHR_parallel_shader_compile' ? null : getExtension.call(this, name);
        };
    });
    await page.goto(`${ORIGIN}/`);
    await page.evaluate(async () => {
        const { PLUGIN_SUPPORT_SCRIPTS } = await import('/js/plugin-support-scripts.js');
        const { TelemetryFrameType } = await import('/js/audio/telemetry-hub.js');
        const { VisualizerRenderer } = await import('/js/visualizer/visualizer-renderer.js');
        const { normalizeLayout } = await import('/js/visualizer/visualizer-model.js');
        const { createSyntheticSources } = await import('/tests/helpers/visualizer-3d-sources.mjs');
        window.TelemetryFrameType = TelemetryFrameType;
        const analyzers = ['spectrum_analyzer', 'oscilloscope', 'stereo_meter', 'note_spectrogram', 'chroma_spiral', 'rhythm_analyzer'];
        for (const path of [...PLUGIN_SUPPORT_SCRIPTS, ...analyzers.map(name => `plugins/analyzer/${name}.js`)]) {
            await new Promise((resolve, reject) => {
                document.head.append(Object.assign(document.createElement('script'), { src: `/${path}`, onload: resolve, onerror: reject }));
            });
        }
        let clock = 0;
        performance.now = () => clock * 1000;
        // Draws the start of a performance and keeps the renderer for more.
        window.perform = (items, scenario = 'music', graphScale = 1) => {
            clock = 0;
            const layout = normalizeLayout({ graphScale, items: items.map((item, index) => ({
                id: `item-${index}`, rect: { x: 0, y: 0, w: 1, h: 1 }, ...item })) });
            const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
            const renderer = new VisualizerRenderer(canvas), sources = createSyntheticSources({ scenario });
            sources.setLayout(layout);
            const advance = () => {
                clock += .1;
                sources.advance(clock);
                renderer.draw(layout, sources, null, clock, { quality: 'high' });
            };
            for (let frame = 0; frame < 12; frame++) advance();
            return { canvas, renderer, advance, dispose() { renderer.dispose(); sources.dispose(); } };
        };
        // The light and the opacity of the corners of a picture without its background.
        window.measure = canvas => {
            const { width, height } = canvas, { data } = canvas.getContext('2d').getImageData(0, 0, width, height);
            let light = 0;
            for (let i = 0; i < data.length; i += 4) light += (data[i] + data[i + 1] + data[i + 2]) * data[i + 3] / 255;
            const corners = [0, width - 1, (height - 1) * width, height * width - 1].map(index => data[index * 4 + 3]);
            return { light: light / (width * height), corner: Math.max(...corners) };
        };
        window.show = (item, scenario) => {
            const stage = window.perform([item], scenario);
            try {
                return { ...window.measure(stage.renderer.layers.get('item-0').display.signalCanvas), url: stage.canvas.toDataURL() };
            } finally { stage.dispose(); }
        };
    });
});
test.after(() => browser.close());

async function show(name, item, scenario) {
    const { url, ...measured } = await page.evaluate(([item, scenario]) => window.show(item, scenario), [item, scenario]);
    if (pictures) {
        mkdirSync(pictures, { recursive: true });
        writeFileSync(join(pictures, `${name}-${scenario}.png`), Buffer.from(url.split(',')[1], 'base64'));
    }
    return measured;
}

async function assertAnswersSound(name, item) {
    const silence = await show(name, item, 'silence'), music = await show(name, item, 'music');
    assert.ok(silence.light > 0, `${name} shows its skeleton in silence`);
    assert.ok(music.light > silence.light * 1.1, `${name} lights up: ${silence.light} to ${music.light}`);
    assert.ok(music.corner < 8, `${name} leaves the corners clear: ${music.corner}`);
}

for (const type of Object.keys(TYPES_3D)) {
    test(`${type} draws a picture with its default settings`, async () => {
        const { light, corner } = await show(type, { type }, 'music');
        assert.ok(light > 0);
        assert.ok(corner < 8, String(corner));
    });
}

for (const shape of SHAPES_3D) {
    test(`Spectrum 3D answers sound as ${shape}`, () => assertAnswersSound(shape, { type: 'spectrum-3d', params: { shape } }));
}

for (const layout of LAYOUTS_3D) {
    test(`Spectrum 3D answers sound in the ${layout} layout`, () => assertAnswersSound(layout, { type: 'spectrum-3d', params: { layout, ts: 2 } }));
}

test('The graph scale of the layout widens the lines and enlarges the text', async () => {
    const [small, large] = await page.evaluate(() => [1, 3].map(graphScale => {
        const stage = window.perform([{ type: 'spectrum-3d', params: { shape: 'lines' } }], 'music', graphScale);
        try {
            const { signalCanvas, canvas } = stage.renderer.layers.get('item-0').display;
            return { lines: window.measure(signalCanvas).light, text: window.measure(canvas).light };
        } finally { stage.dispose(); }
    }));
    assert.ok(large.lines > small.lines * 1.1, `lines: ${small.lines} to ${large.lines}`);
    assert.ok(large.text > small.text * 1.1, `text: ${small.text} to ${large.text}`);
});

test('A lost WebGL context leaves the picture out until it returns', { timeout: 30000 }, async () => {
    const [before, lost, restored] = await page.evaluate(async () => {
        const stage = window.perform([{ type: 'spectrum-3d' }]), { glStage } = stage.renderer;
        const light = () => window.measure(stage.renderer.layers.get('item-0').display.signalCanvas).light;
        const event = name => new Promise(resolve => glStage.canvas.addEventListener(name, resolve, { once: true }));
        const extension = glStage.gl.getExtension('WEBGL_lose_context'), lights = [light()];
        try {
            const lost = event('webglcontextlost');
            extension.loseContext();
            await lost;
            // The context can be asked back only after the event has been handled.
            await new Promise(resolve => setTimeout(resolve));
            stage.advance();
            lights.push(light());
            const restored = event('webglcontextrestored');
            extension.restoreContext();
            await restored;
            stage.advance();
            lights.push(light());
            return lights;
        } finally { stage.dispose(); }
    });
    assert.equal(lost, 0);
    assert.ok(restored > before * .5, `${before} before, ${restored} after`);
});

test('3D items and Drums share one context without mixing their pictures', async () => {
    const { contexts, difference, drums } = await page.evaluate(() => {
        const half = { x: 0, y: 0, w: .5, h: 1 }, field = { type: 'spectrum-3d', rect: half };
        const read = stage => stage.canvas.getContext('2d').getImageData(0, 0, 160, 180).data;
        let contexts = 0;
        const getContext = OffscreenCanvas.prototype.getContext, getElementContext = HTMLCanvasElement.prototype.getContext;
        const count = original => function(type, ...rest) {
            if (type === 'webgl2') contexts++;
            return original.call(this, type, ...rest);
        };
        OffscreenCanvas.prototype.getContext = count(getContext);
        HTMLCanvasElement.prototype.getContext = count(getElementContext);
        const stages = [];
        try {
            stages.push(window.perform([field, { type: 'drums', rect: { ...half, x: .5 } }]));
            const shared = contexts;
            stages.push(window.perform([field]));
            const [together, alone] = stages.map(read);
            return { contexts: shared, difference: together.reduce((sum, value, i) => sum + Math.abs(value - alone[i]), 0) / together.length,
                drums: window.measure(stages[0].renderer.layers.get('item-1').canvas).light };
        } finally {
            stages.forEach(stage => stage.dispose());
            OffscreenCanvas.prototype.getContext = getContext;
            HTMLCanvasElement.prototype.getContext = getElementContext;
        }
    });
    assert.equal(contexts, 1);
    assert.ok(difference < 1, String(difference));
    assert.ok(drums > 0);
});
