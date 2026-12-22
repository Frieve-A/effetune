import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';
import { THEME_PRESETS } from '../../js/theme-registry.mjs';

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');

test('Swing controls, preset and bypass notice work on desktop and mobile', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ locale: 'ja-JP' });
    await page.setContent('<html lang="ja"><div class="plugin-parameters"></div></html>');
    for (const css of ['effetune-theme', 'parameter-controls', 'effetune', 'effetune-mobile']) {
      await page.addStyleTag({ content: read('css/' + css + '.css') });
    }
    await page.addScriptTag({ type: 'module', content: read('js/ui/range-fill.js') });
    await page.addScriptTag({ content: read('plugins/plugin-base.js') });
    await page.addScriptTag({ content: read('plugins/modulation/swing.js') });
    for (const width of [960, 360]) {
      await page.setViewportSize({ width, height: 540 });
      for (const { id: theme } of THEME_PRESETS) {
        await page.evaluate(({ width, theme }) => {
          document.documentElement.dataset.theme = theme;
          document.body.classList.toggle('layout-mobile', width === 360);
          window.dspTelemetryHub = {
            subscribe(id, type, callback) {
              if (id === 1 && type === 37) window.sendSwing = callback;
              return () => { window.sendSwing = null; };
            }
          };
          window.swing = new SwingPlugin();
          swing.id = 1;
          document.querySelector('.plugin-parameters').replaceChildren(swing.createUI());
        }, { width, theme });
        const range = page.locator('input[type=range]');
        const number = page.locator('input[type=number]');
        const values = controls => controls.evaluateAll(inputs => inputs.map(input => input.valueAsNumber));
        assert.deepEqual(await page.locator('.parameter-row > label').allTextContents(),
          ['Phase (%):', '1/4 (%):', '1/8 (%):', '1/16 (%):']);
        assert.deepEqual(await values(range), [0, 12.5, 0, 0]);
        await range.first().press('End');
        await range.nth(2).press('ArrowRight');
        await number.nth(1).fill('0');
        await number.nth(1).press('Tab');
        await number.nth(3).fill('-10');
        await number.nth(3).press('Tab');
        assert.deepEqual(await values(range), [50, 0, 0.5, -10]);
        assert.deepEqual(await values(number), [50, 0, 0.5, -10]);
        assert.deepEqual(await page.evaluate(() => {
          const restored = new SwingPlugin();
          restored.setSerializedParameters(swing.getSerializableParameters());
          const { ph, am4, am8, am16 } = restored.getParameters();
          return { ph, am4, am8, am16 };
        }), { ph: 50, am4: 0, am8: 0.5, am16: -10 });
        const status = page.getByRole('status');
        const meter = page.getByRole('meter');
        assert.ok(await meter.evaluate(element =>
          element === element.parentElement.firstElementChild &&
          element.parentElement.lastElementChild.getAttribute('role') === 'status'));
        assert.deepEqual(await meter.locator('span').allTextContents(),
          ['-20', '-15', '-10', '-5', '0', '+5', '+10', '+15', '+20']);
        for (const percent of [-12.5, 0, 12.5]) {
          const edges = await meter.evaluate((element, percent) => {
            const payload = new DataView(new ArrayBuffer(12));
            payload.setUint32(0, 48000, true);
            payload.setUint32(4, 13440, true);
            payload.setFloat32(8, percent, true);
            window.sendSwing({ formatVersion: 1, payload });
            const style = getComputedStyle(element, '::before');
            const width = element.getBoundingClientRect().width;
            return [width > 0 && width === element.parentElement.getBoundingClientRect().width,
              ...[style.left, style.right].map(edge => Math.round(parseFloat(edge) * 100 / width))];
          }, percent);
          assert.deepEqual(edges, [true, 50 + Math.min(0, 2 * percent), 50 - Math.max(0, 2 * percent)]);
          const reading = meter.locator('.swing-reading');
          assert.equal(await reading.textContent(), Math.abs(percent).toFixed(2));
          assert.equal(await reading.getAttribute('data-sign'), percent < 0 ? '−' : percent > 0 ? '+' : '');
          assert.equal(await status.innerText(), 'Latency: 280.0 ms');
        }
        for (const state of ['bypassed', 'active']) {
          await page.evaluate(state => swing.onMessage({
            type: 'dspExecutionState', pluginId: 1, pluginType: 'SwingPlugin',
            validated: true, state, reason: state === 'bypassed' ? 'unsupportedSampleRate' : null
          }), state);
          assert.equal(await meter.getAttribute('aria-valuenow'), '0.00');
          if (state === 'bypassed') assert.match(await status.innerText(), /48 kHz/);
          else assert.equal(await status.innerText(), 'Latency: —');
        }
        assert.ok(await page.locator('input').evaluateAll(inputs => inputs.every(input => {
          const box = input.getBoundingClientRect();
          return box.width > 0 && box.left >= 0 && box.right <= innerWidth;
        })));
      }
    }
  } finally {
    await browser.close();
  }
});
