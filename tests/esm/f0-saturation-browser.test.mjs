import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';

const source = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('F0 Saturation shares the Saturation transfer graph and updates its readout', { timeout: 60_000 }, async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 800 } });
    await page.setContent('<main lang="ja"></main>');
    for (const path of ['css/effetune-theme.css', 'css/parameter-controls.css', 'plugins/graph-readout.css']) {
      await page.addStyleTag({ content: source(path) });
    }
    await page.addScriptTag({ content: source('js/ui/range-fill.js'), type: 'module' });
    await page.waitForFunction(() => typeof window.bindEffeTuneNumberInput === 'function');
    for (const path of ['plugin-base.js', 'theme-palette.js', 'graph-readout.js',
      'saturation/f0_saturation.js', 'saturation/saturation.js']) {
      await page.addScriptTag({ content: source(`plugins/${path}`) });
    }

    for (const [width, theme, expectedBackground] of [
      [800, 'graphite', 'rgb(0, 0, 0)'],
      [350, 'paper', 'rgb(255, 255, 255)']
    ]) {
      await page.setViewportSize({ width, height: 800 });
      const result = await page.evaluate(async ({ theme, mobile }) => {
        document.documentElement.lang = 'ja';
        document.documentElement.dataset.theme = theme;
        document.body.classList.toggle('layout-mobile', mobile);
        window.ThemePalette.refresh();
        const f0 = new window.F0SaturationPlugin();
        const saturation = new window.SaturationPlugin();
        f0.id = 1;
        saturation.id = 2;
        const main = document.querySelector('main');
        main.replaceChildren(f0.createUI(), saturation.createUI());
        const [f0Canvas, saturationCanvas] = main.querySelectorAll('canvas');
        const labels = [...main.children[0].querySelectorAll('label')].map(label => label.textContent);
        const measure = canvas => {
          const rect = canvas.getBoundingClientRect();
          return [rect.width, rect.height, getComputedStyle(canvas).backgroundColor];
        };
        const read = async canvas => {
          const mount = canvas.parentElement;
          const rect = canvas.getBoundingClientRect();
          mount.dispatchEvent(new PointerEvent('pointermove', {
            pointerType: 'mouse', clientX: rect.left + 0.75 * rect.width, clientY: rect.top + 0.5 * rect.height
          }));
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return mount.querySelector('.graph-readout-box .graph-readout-value').textContent;
        };
        f0.setParameters({ dr: 64, bs: 0, mx: 100 });
        const unbiased = await read(f0Canvas);
        const rows = main.children[0].querySelectorAll('.parameter-row');
        const slider = rows[1].querySelector('input[type=range]');
        slider.value = '0.2';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        const biased = await read(f0Canvas);
        f0.setParameters({ mx: 0 });
        const dry = await read(f0Canvas);
        saturation.setParameters({ dr: 2, bs: 0.1, mx: 50, gn: 0 });
        const regular = await read(saturationCanvas);
        return { dimensions: [measure(f0Canvas), measure(saturationCanvas)], labels,
          unbiased, biased, dry, regular, bias: f0.bs };
      }, { theme, mobile: width < 400 });

      assert.deepEqual(result.dimensions, [[200, 200, expectedBackground], [200, 200, expectedBackground]]);
      assert.deepEqual(result.labels, ['Drive (x):', 'Bias:', 'Mix (%):']);
      assert.equal(result.bias, 0.2);
      const numeric = text => Number(text.replace(/\s/g, ''));
      const drive = 64 / Math.sqrt(1 + (64 ** 2 - 16) * 0.01 / 25);
      const divisor = drive / Math.sqrt(1 + (drive ** 2 - 16) * 0.01);
      const expected = bias => (Math.tanh(drive * (0.5 + bias)) - Math.tanh(drive * bias)) / divisor;
      assert.ok(Math.abs(numeric(result.unbiased) - expected(0)) < 0.005);
      assert.ok(Math.abs(numeric(result.biased) - expected(0.2)) < 0.005);
      assert.equal(numeric(result.dry), 0.5);
      const regular = 0.25 + (Math.tanh(1.2) - Math.tanh(0.2)) * 0.5;
      assert.ok(Math.abs(numeric(result.regular) - regular) < 0.005);
    }
  } finally {
    await browser.close();
  }
});
