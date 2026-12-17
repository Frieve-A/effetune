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
          window.swing = new SwingPlugin();
          swing.id = 1;
          document.querySelector('.plugin-parameters').replaceChildren(swing.createUI());
        }, { width, theme });
        const range = page.locator('input[type=range]');
        const number = page.locator('input[type=number]');
        const values = controls => controls.evaluateAll(inputs => inputs.map(input => input.valueAsNumber));
        assert.deepEqual(await page.locator('.parameter-row > label').allTextContents(),
          ['1/4 (%):', '1/8 (%):', '1/16 (%):']);
        assert.deepEqual(await values(range), [12.5, 0, 0]);
        await range.nth(1).press('ArrowRight');
        await number.nth(0).fill('0');
        await number.nth(0).press('Tab');
        await number.nth(2).fill('-10');
        await number.nth(2).press('Tab');
        assert.deepEqual(await values(range), [0, 0.5, -10]);
        assert.deepEqual(await values(number), [0, 0.5, -10]);
        assert.deepEqual(await page.evaluate(() => {
          const restored = new SwingPlugin();
          restored.setSerializedParameters(swing.getSerializableParameters());
          const { am4, am8, am16 } = restored.getParameters();
          return { am4, am8, am16 };
        }), { am4: 0, am8: 0.5, am16: -10 });
        const status = page.getByRole('status');
        for (const state of ['bypassed', 'active']) {
          await page.evaluate(state => swing.onMessage({
            type: 'dspExecutionState', pluginId: 1, pluginType: 'SwingPlugin',
            validated: true, state, reason: state === 'bypassed' ? 'unsupportedSampleRate' : null
          }), state);
          assert.equal(await status.isVisible(), state === 'bypassed');
          if (state === 'bypassed') assert.match(await status.innerText(), /48 kHz/);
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
