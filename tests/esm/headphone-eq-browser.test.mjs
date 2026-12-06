import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import { designRoomEq } from '../../js/room-eq/design-core.js';

const read = path => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
const origin = 'https://headphone-eq.test';
const autoEq = 'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results';
const styles = ['css/effetune.css', 'css/effetune-mobile.css', 'plugins/eq/room_eq.css',
  'plugins/graph-readout.css', 'plugins/eq/headphone_eq.css'];
const response = 'frequency,raw,target\n20,75,72\n1000,80,80\n20000,88,80';
const model = '7Hz x Crinacle Zero 2';
const sourceRows = [
  [model, 'Super Review', 'in-ear', ''],
  [model, 'Hi End Portable', 'in-ear', ''],
  [model, 'crinacle', '711 in-ear', '711'],
  ['7Hz Salnotes Zero 2', 'ToneDeafMonk', 'in-ear', ''],
  ['7Hz Salnotes Zero', 'Super Review', 'in-ear', ''],
  ['KZ ZSN', 'Rtings', 'HMS II.3 in-ear', 'HMS II.3']
];
const index = sourceRows.map(([name, source, form, rig]) => {
  const path = [source, form, name].map(encodeURIComponent).join('/');
  return `- [${name}](./${path}) by ${source}${rig ? ` on ${rig}` : ''}`;
}).join('\n');

async function withHeadphoneEq(mobile, run) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: mobile ? 360 : 1024, height: 920 },
      isMobile: mobile, hasTouch: mobile });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route(`${origin}/**`, async route => {
      const path = new URL(route.request().url()).pathname.slice(1);
      if ([...styles, 'css/effetune-theme.css', 'css/parameter-controls.css'].includes(path)) {
        await route.fulfill({ contentType: 'text/css', body: await read(path) });
      } else if (path === 'js/ui/range-fill.js') {
        await route.fulfill({ contentType: 'text/javascript', body: await read(path) });
      } else {
        await route.abort();
      }
    });
    await page.route(`${origin}/`, route => route.fulfill({ contentType: 'text/html', body:
      `<meta name="viewport" content="width=device-width, initial-scale=1">
        <body class="${mobile ? 'layout-mobile' : ''}"><main id="effect" style="margin:12px"></main></body>` }));
    await page.goto(origin);
    for (const path of styles) await page.addStyleTag({ url: `${origin}/${path}` });
    await page.evaluate(async () => { await import('/js/ui/range-fill.js'); });
    for (const path of ['plugins/theme-palette.js', 'plugins/plugin-base.js', 'plugins/fir-asset-eq.js',
      'plugins/graph-point-interaction.js', 'plugins/graph-readout.js', 'plugins/eq/room_eq.js',
      'plugins/eq/headphone_eq.js']) {
      await page.addScriptTag({ content: await read(path) });
    }
    await page.evaluate(({ autoEq, index, response }) => {
      window.measurementFetches = [];
      window.fetch = async url => {
        window.measurementFetches.push(url);
        if (url === `${autoEq}/INDEX.md`) {
          return window.indexUnavailable ? new Response('', { status: 503 }) : new Response(index);
        }
        if (url.endsWith('pending.csv')) {
          return new Promise(resolve => { window.finishPending = () => resolve(new Response(response)); });
        }
        if (url.endsWith('missing.csv')) return new Response('', { status: 404 });
        if (url.endsWith('HMS%20II.3%20in-ear/KZ%20ZSN/KZ%20ZSN.csv')) {
          return new Response('frequency,raw\n20,80\n20000,85');
        }
        if (url.endsWith('GraphicEQ.txt')) return new Response('GraphicEQ: 20 -2; 20000 3');
        return new Response(response);
      };
      window.testHeadphone = new window.HeadphoneEQPlugin();
      // Hold the implicit design while the test checks the graph before and after a preview arrives.
      window.testHeadphone._scheduleDesign = () => {};
      document.querySelector('#effect').append(window.testHeadphone.createUI());
    }, { autoEq, index, response });
    await run(page);
    await page.evaluate(() => window.testHeadphone.cleanup());
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

async function assertStandardInputStyle(search) {
  const { actual, standard } = await search.evaluate(input => {
    const sample = document.createElement('div');
    sample.className = 'plugin-parameter-ui';
    sample.innerHTML = '<div class="parameter-row"><input type="text"></div>';
    document.body.append(sample);
    const appearance = field => {
      const style = getComputedStyle(field);
      return { height: style.height, fontSize: style.fontSize, borderRadius: style.borderRadius,
        backgroundImage: style.backgroundImage, borderColor: style.borderColor };
    };
    const styles = { actual: appearance(input), standard: appearance(sample.querySelector('input')) };
    sample.remove();
    return styles;
  });
  assert.deepEqual(actual, standard);
}

test('Headphone EQ offers distinct keyboard and touch actions for the same search result', { timeout: 60_000 }, async () => {
  await withHeadphoneEq(false, async page => {
    const search = page.getByRole('searchbox');
    await assertStandardInputStyle(search);
    const results = page.getByRole('list', { name: 'AutoEq search results' });
    const selected = page.getByRole('region', { name: 'Selected measurements' });
    await search.fill(' ７Ｈｚ Salnotes x Crinacle Zero：2 ');
    await results.getByRole('listitem').nth(3).waitFor();
    assert.equal(await results.getByRole('listitem').count(), 4);
    assert.equal(await selected.count(), 0);
    await search.press('ArrowDown');
    assert.match(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), /^Load .*Super Review/);
    await page.keyboard.press('Tab');
    assert.match(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), /^Use .*Super Review/);
    await page.keyboard.press('Space');
    await selected.getByText('Selected measurements (1)', { exact: true }).waitFor();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Space');
    await selected.getByText('Selected measurements (2)', { exact: true }).waitFor();
    const estimates = results.getByRole('checkbox', { name: /crinacle · 711 · Estimated from EQ/ });
    assert.equal(await estimates.isChecked(), false);
    await estimates.check();
    await selected.getByText('Selected measurements (3)', { exact: true }).waitFor();

    const legend = page.locator('.headphone-eq-graph .graph-readout-legend');
    const valueLabels = () => legend.locator('[data-label]').evaluateAll(rows => rows.map(row => row.dataset.label));
    const reference = 'Relative Reference + Target Adjust';
    const graph = page.getByRole('img', { name: 'Headphone EQ response' });
    const frequency = 7962.143;
    const checkGraphPoint = async (curves, readings) => {
      const values = await page.evaluate(frequency => {
        const x = Math.log10(frequency);
        return window.testHeadphone._graphCurves().map(curve => curve &&
          window.GraphReadout.seriesValueAt(curve[0], curve[1], x));
      }, frequency);
      curves.forEach((expected, index) => {
        if (expected === null) assert.equal(values[index], null);
        else assert.ok(Math.abs(values[index] - expected) < 0.001, `Series ${index} read ${values[index]} dB`);
      });
      await graph.scrollIntoViewIfNeeded();
      const box = await graph.boundingBox();
      await page.mouse.move(box.x + box.width * (Math.log10(frequency / 20) / 3), box.y + box.height * 0.78);
      const cursor = legend.locator('.graph-readout-cursor');
      await cursor.waitFor();
      assert.equal(await cursor.textContent(), '7.96 kHz');
      assert.deepEqual(await legend.locator('.graph-readout-value:not(:empty)').allTextContents(), readings);
      await page.mouse.move(0, 0);
    };
    assert.deepEqual(await valueLabels(), ['Mean Deviation (Level-Aligned)', reference]);
    await checkGraphPoint([1.495, 0, null, null], ['+1.5 dB', '+0.0 dB']);
    const config = await page.evaluate(() => window.testHeadphone._designConfig());
    const { response, ...settings } = config;
    const result = await designRoomEq({ config: settings,
      sources: [{ measurement: { id: 'headphone-eq', averageFrequencyResponse: response } }] });
    await page.evaluate(({ response, previews }) => {
      const plugin = window.testHeadphone;
      plugin._lastDesign = { response, previews };
      plugin.drawGraph();
    }, { response, previews: result.previews });
    assert.deepEqual(await valueLabels(), ['Mean Deviation (Level-Aligned, Smoothed)', reference,
      'Correction', 'Corrected Mean Deviation (Predicted)']);
    await checkGraphPoint([1.509, 0, -1.454, 0.175], ['+1.5 dB', '+0.0 dB', '−1.5 dB', '+0.2 dB']);

    await search.fill('7Hz Salnotes Zero');
    await results.getByRole('listitem').first().waitFor();
    assert.equal(await results.getByRole('listitem').count(), 1);
    assert.equal(await selected.getByRole('listitem').count(), 3);
    await search.fill('ZSNPro2');
    const noMatches = page.getByText(/No matching headphones/);
    await noMatches.waitFor();
    await search.press('Escape');
    assert.equal(await search.inputValue(), '');
    assert.equal(await search.evaluate(input => document.activeElement === input), true);
    assert.equal(await noMatches.count(), 0);
    assert.equal(await results.isVisible(), false);
    assert.equal(await selected.getByRole('listitem').count(), 3);
    await search.fill('zero:2');
    await search.press('ArrowDown');
    await page.keyboard.press('Enter');
    await selected.getByText('Selected measurements (1)', { exact: true }).waitFor();
    assert.equal(await selected.getByRole('listitem').count(), 1);
    assert.equal(await results.getByRole('checkbox', { checked: true }).count(), 1);
    const fetches = await page.evaluate(() => window.measurementFetches.filter(url => url.endsWith('INDEX.md')).length);
    assert.equal(fetches, 1);
  });

  await withHeadphoneEq(true, async page => {
    const search = page.getByRole('searchbox');
    await assertStandardInputStyle(search);
    await search.fill('Zero-2');
    const results = page.getByRole('list', { name: 'AutoEq search results' });
    await results.getByRole('button', { name: /Load .*Super Review/ }).tap();
    const selected = page.getByRole('region', { name: 'Selected measurements' });
    await selected.getByText('Selected measurements (1)', { exact: true }).waitFor();
    await search.fill('zsn');
    await results.getByRole('checkbox', { name: /KZ ZSN.*HMS II.3/ }).tap();
    await selected.getByText('Selected measurements (2)', { exact: true }).waitFor();
    await selected.getByText('Target needed', { exact: true }).waitFor();
    await page.getByText(/2 selected\. 1 measurement needs a target curve/).waitFor();
    assert.equal(await page.locator('.headphone-eq-graph .graph-readout-legend').count(), 0);

    const addUrl = page.getByRole('button', { name: 'Add measurement URL' });
    const clear = page.getByRole('button', { name: 'Clear search', exact: true });
    await search.fill(`${origin}/pending.csv`);
    assert.equal(await addUrl.isEnabled(), true);
    assert.equal(await clear.textContent(), '×');
    await clear.tap();
    assert.equal(await search.inputValue(), '');
    assert.equal(await search.evaluate(input => document.activeElement === input), true);
    assert.equal(await clear.isVisible(), false);
    assert.equal(await addUrl.isEnabled(), false);
    assert.equal(await results.isVisible(), false);
    assert.equal(await selected.getByRole('listitem').count(), 2);

    const picker = page.waitForEvent('filechooser');
    await selected.getByRole('button', { name: /Load target for KZ ZSN/ }).tap();
    await (await picker).setFiles({ name: 'External target.txt', mimeType: 'text/plain',
      buffer: Buffer.from('20 0\n20000 5') });
    await selected.getByText('Target — External target', { exact: true }).waitFor();
    const fits = await page.evaluate(() => {
      const panel = document.querySelector('.headphone-eq-plugin-ui');
      const graph = panel.querySelector('.headphone-eq-graph');
      return panel.scrollWidth <= panel.clientWidth && graph.scrollWidth <= graph.clientWidth;
    });
    assert.equal(fits, true);
    await selected.getByRole('button', { name: /Remove KZ ZSN/ }).tap();
    await selected.getByText('Selected measurements (1)', { exact: true }).waitFor();
    assert.equal(await page.locator('.graph-readout-legend [data-label="Measurement"]').count(), 1);
    await selected.getByRole('button', { name: /Remove .*Super Review/ }).tap();
    await page.getByText('Load a headphone measurement to start.', { exact: true }).waitFor();
    assert.equal(await selected.count(), 0);
    assert.equal(await page.locator('.headphone-eq-graph .graph-readout-legend').count(), 0);
  });
});

test('Headphone EQ distinguishes imported sources after offline restoration', { timeout: 60_000 }, async () => {
  await withHeadphoneEq(false, async page => {
    await page.evaluate(() => { window.indexUnavailable = true; });
    const search = page.getByRole('searchbox');
    const selected = page.getByRole('region', { name: 'Selected measurements' });
    const waitForCount = count => selected.getByText(`Selected measurements (${count})`, { exact: true }).waitFor();
    const asset = encodeURIComponent(model);
    await search.fill(model);
    await page.getByText(/The headphone list could not be downloaded/).waitFor();
    await search.fill(`${autoEq}/crinacle/Bruel%20%26%20Kjaer%204620%20in-ear/${asset}/${asset}%20GraphicEQ.txt`);
    await search.press('Enter');
    await waitForCount(1);

    await page.evaluate(() => { window.indexUnavailable = false; });
    await search.fill(model);
    await page.getByRole('list', { name: 'AutoEq search results' }).getByRole('checkbox', { name: /crinacle · 711/ }).waitFor();
    await search.fill(`https://github.com/jaakkopasanen/AutoEq/tree/master/results/crinacle/711%20in-ear/${asset}`);
    const addUrl = page.getByRole('button', { name: 'Add measurement URL' });
    await addUrl.click();
    await waitForCount(2);

    const filename = 'Local measurement.csv';
    for (const [body, count] of [[response, 3], [response.replace('20,75,72', '20,74,72'), 4]]) {
      const picker = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: 'Add Measurement', exact: true }).click();
      await (await picker).setFiles({ name: filename, mimeType: 'text/csv', buffer: Buffer.from(body) });
      await waitForCount(count);
    }
    await search.fill(`${origin}/private-folder/custom.csv?secret=hidden`);
    await addUrl.click();
    await waitForCount(5);

    const labels = [
      `${model} — crinacle · Bruel & Kjaer 4620 in-ear · Estimated from EQ`,
      `${model} — crinacle · 711 · Estimated from EQ`,
      `${filename} (1)`, `${filename} (2)`, 'headphone-eq.test / custom.csv'
    ];
    const checkActions = async () => {
      for (const label of labels) {
        assert.equal(await selected.getByRole('button', { name: `Remove ${label}`, exact: true }).count(), 1);
        assert.equal(await selected.getByRole('button', { name: `Load target for ${label}`, exact: true }).count(), 1);
      }
    };
    await checkActions();
    const saved = await page.evaluate(() => JSON.stringify(window.testHeadphone.getSerializableParameters()));
    assert.doesNotMatch(saved, /private-folder|secret=hidden/);
    const reads = await page.evaluate(() => window.measurementFetches.length);
    await page.evaluate(saved => {
      window.testHeadphone.cleanup();
      window.indexUnavailable = true;
      window.HeadphoneEQPlugin._autoEqIndex = null;
      window.testHeadphone = new window.HeadphoneEQPlugin();
      window.testHeadphone._scheduleDesign = () => {};
      window.testHeadphone.setSerializedParameters(JSON.parse(saved));
      document.querySelector('#effect').replaceChildren(window.testHeadphone.createUI());
    }, saved);
    await waitForCount(5);
    await checkActions();
    assert.equal(await page.evaluate(() => window.measurementFetches.length), reads);

    const picker = page.waitForEvent('filechooser');
    await selected.getByRole('button', { name: `Load target for ${filename} (2)`, exact: true }).click();
    await (await picker).setFiles({ name: 'Second target.txt', mimeType: 'text/plain',
      buffer: Buffer.from('20 2\n20000 4') });
    await selected.getByText('Target — Second target', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(filename => window.testHeadphone.selectedMeasurements
      .filter(row => row.label === filename).map(row => row.tn), filename), ['Local measurement target', 'Second target']);

    await selected.getByRole('button', { name: `Remove ${filename} (2)`, exact: true }).click();
    await waitForCount(4);
    await selected.getByRole('button', { name: `Remove ${filename}`, exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(filename => window.testHeadphone.selectedMeasurements
      .filter(row => row.label === filename).map(row => row.mr[0]), filename), [75]);
  });
});

test('Headphone EQ keeps direct input available after index and measurement failures', { timeout: 60_000 }, async () => {
  await withHeadphoneEq(false, async page => {
    await page.evaluate(() => { window.indexUnavailable = true; });
    const search = page.getByRole('searchbox');
    const selected = page.getByRole('region', { name: 'Selected measurements' });
    await search.fill('Zero:2');
    await page.getByText(/The headphone list could not be downloaded/).waitFor();
    await search.fill('https://headphone-eq.test/measurement.csv');
    await search.press('Enter');
    await selected.getByText('Selected measurements (1)', { exact: true }).waitFor();
    const add = page.getByRole('button', { name: 'Add measurement URL' });
    await search.fill('https://headphone-eq.test/pending.csv');
    await add.click();
    await selected.getByText('Loading measurement…', { exact: true }).waitFor();
    assert.equal(await selected.getByText('Selected measurements (1)', { exact: true }).count(), 1);
    await selected.getByRole('button', { name: /Cancel .*pending.csv/ }).click();
    await page.evaluate(() => window.finishPending());
    await search.fill('https://headphone-eq.test/missing.csv');
    await search.press('Enter');
    await selected.getByText(/Could not load this measurement/).waitFor();
    assert.equal(await selected.getByRole('button', { name: /Retry .*missing.csv/ }).count(), 1);
    assert.equal(await selected.getByText('Selected measurements (1)', { exact: true }).count(), 1);
    await selected.getByRole('button', { name: /Dismiss .*missing.csv/ }).click();

    await search.fill('https://headphone-eq.test/second.csv');
    await add.click();
    await selected.getByText('Selected measurements (2)', { exact: true }).waitFor();
    const picker = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add Measurement', exact: true }).click();
    await (await picker).setFiles({ name: 'Local measurement.csv', mimeType: 'text/csv', buffer: Buffer.from(response) });
    await selected.getByText('Selected measurements (3)', { exact: true }).waitFor();
    await page.getByRole('img', { name: 'Headphone EQ response' }).evaluate(canvas => {
      const transfer = new DataTransfer();
      const file = new File(['frequency,raw,target\n20,85,80\n20000,70,75'], 'Dropped.csv');
      transfer.items.add(file);
      canvas.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    });
    await selected.getByText('Selected measurements (1)', { exact: true }).waitFor();
    await selected.getByRole('button', { name: 'Remove Dropped.csv', exact: true }).waitFor();

    await page.evaluate(() => { window.indexUnavailable = false; });
    await search.fill('Zero:2');
    await page.getByRole('button', { name: /Load .*Super Review/ }).waitFor();
    assert.equal(await page.getByText(/The headphone list could not be downloaded/).count(), 0);
  });
});
