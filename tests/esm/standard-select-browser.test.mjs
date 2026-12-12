import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const selectUrl = moduleUrl(read('../../js/ui/standard-select.js'));
const motionUrl = moduleUrl(read('../../js/ui/motion.js'));
const capabilitiesUrl = moduleUrl(read('../../js/audio/plugin-execution-capabilities.js'));
const routingUrl = moduleUrl(read('../../js/ui/pipeline/pipeline-routing-dialog.js')
  .replace("'../standard-select.js'", JSON.stringify(selectUrl))
  .replace("'../motion.js'", JSON.stringify(motionUrl))
  .replace("'../../audio/plugin-execution-capabilities.js'", JSON.stringify(capabilitiesUrl)));
const css = read('../../css/effetune-theme.css') + read('../../css/effetune.css')
  .replace('@import url("effetune-theme.css");', '');

test('mobile dropdowns open on touch release and allow scrolling from the control', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 700 }, hasTouch: true });
    await page.setContent('<body class="layout-mobile"><select style="margin-top:200px;width:200px;height:50px"><option>One</option><option>Two</option></select><div style="height:2000px"></div></body>');
    await page.addStyleTag({ content: css });
    await page.evaluate(async url => (await import(url)).enableStandardSelects(document), selectUrl);
    const select = page.locator('select');
    const list = page.locator('.standard-select-list');
    const cdp = await page.context().newCDPSession(page);
    const bounds = await select.boundingBox();
    const x = bounds.x + 30;
    const y = bounds.y + 25;
    const touch = (type, offset = 0) => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x, y: y + offset }]
    });
    await touch('touchStart');
    assert.equal(await list.isVisible(), false);
    await select.evaluate(element => element.addEventListener('pointerup', () => {
      element.dataset.expandedOnRelease = element.getAttribute('aria-expanded');
    }, { once: true }));
    await touch('touchEnd');
    assert.equal(await select.getAttribute('data-expanded-on-release'), 'false');
    assert.equal(await list.isVisible(), true);
    await page.keyboard.press('Escape');
    await touch('touchStart');
    await touch('touchCancel');
    assert.equal(await list.isVisible(), false);
    await touch('touchStart');
    for (const offset of [-20, -50, -90]) await touch('touchMove', offset);
    await touch('touchEnd');
    await page.waitForFunction(() => window.scrollY > 0);
    assert.equal(await list.isVisible(), false);
    // A move away and back must not become a tap even if no native pan starts.
    await select.dispatchEvent('pointerdown', { pointerType: 'touch', pointerId: 10, button: 0, clientX: 30, clientY: 30 });
    await select.dispatchEvent('pointermove', { pointerType: 'touch', pointerId: 10, clientX: 50, clientY: 30 });
    await select.dispatchEvent('pointerup', { pointerType: 'touch', pointerId: 10, clientX: 30, clientY: 30 });
    await select.dispatchEvent('click', { detail: 1 });
    assert.equal(await list.isVisible(), false);
    await select.focus();
    await page.keyboard.press('Enter');
    assert.equal(await list.isVisible(), true);
  } finally {
    await browser.close();
  }
});

test('iOS dropdown taps and commits avoid focusing the native select in both layouts', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, hasTouch: true });
    await page.setContent('<!doctype html><select><option>One</option><option>Two</option></select>');
    await page.addStyleTag({ content: css });
    await page.evaluate(async url => {
      window.webkit = { messageHandlers: { effetuneIOS: { postMessage() {} } } };
      window.selectFocusCalls = 0;
      window.selectValueEvents = [];
      const select = document.querySelector('select');
      select.focus = options => {
        window.selectFocusCalls++;
        HTMLElement.prototype.focus.call(select, options);
      };
      for (const type of ['input', 'change']) {
        select.addEventListener(type, () => window.selectValueEvents.push([type, select.value]));
      }
      (await import(url)).enableStandardSelects(document);
    }, selectUrl);
    const select = page.locator('select');
    const list = page.getByRole('listbox');
    for (const mobile of [true, false]) {
      await select.evaluate((field, mobile) => {
        document.body.classList.toggle('layout-mobile', mobile);
        field.selectedIndex = 0;
      }, mobile);
      await select.tap();
      assert.equal(await list.isVisible(), true);
      assert.equal(await page.evaluate(() => window.selectFocusCalls), 0);
      await list.getByRole('option', { name: 'Two' }).tap();
      assert.equal(await select.inputValue(), 'Two');
      assert.equal(await list.isVisible(), false);
      assert.equal(await page.evaluate(() => window.selectFocusCalls), 0);
    }
    assert.deepEqual(await page.evaluate(() => window.selectValueEvents), [
      ['input', 'Two'], ['change', 'Two'], ['input', 'Two'], ['change', 'Two']
    ]);
    await select.evaluate(field => HTMLElement.prototype.focus.call(field));
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    assert.equal(await select.inputValue(), 'One');
    assert.equal(await select.evaluate(field => document.activeElement === field), true);
    assert.equal(await page.evaluate(() => window.selectFocusCalls), 0);
  } finally {
    await browser.close();
  }
});

test('mobile slope field and popup size to their labels within the available width', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
    await page.setContent('<!doctype html><body class="layout-mobile"><div class="sub-synth-plugin-ui plugin-parameter-ui">' +
      '<div class="parameter-row"><label for="slope">Slope</label>' +
      '<select id="slope" class="slope-select" style="font-size:21px"><option>6dB/oct</option></select></div></div>');
    await page.addStyleTag({ content: css.replace(/^@import .*\r?\n/gm, '') +
      read('../../css/parameter-controls.css') + read('../../css/effetune-mobile.css') +
      read('../../plugins/saturation/sub_synth.css') });
    await page.evaluate(async url => (await import(url)).enableStandardSelects(document), selectUrl);
    const select = page.locator('#slope');
    const row = page.locator('.parameter-row');
    const list = page.locator('.standard-select-list');
    const initialWidth = (await select.boundingBox()).width;
    await select.evaluate(field => field.add(new Option('24dB/oct')));
    assert.ok((await select.boundingBox()).width > initialWidth);

    await select.evaluate(field => { field.style.width = '80px'; });
    await select.press('Enter');
    assert.ok((await list.boundingBox()).width > (await select.boundingBox()).width);
    assert.ok(await list.locator('[role="option"]').evaluateAll(options =>
      options.every(option => option.scrollWidth <= option.clientWidth)));
    await select.press('Escape');

    await select.evaluate(field => {
      field.style.removeProperty('width');
      field.add(new Option('24dB/oct '.repeat(20)));
    });
    assert.ok((await select.boundingBox()).width <= (await row.boundingBox()).width);
    await select.press('Enter');
    const expanded = await list.boundingBox();
    assert.ok(expanded.x >= 8 && expanded.x + expanded.width <= 312);
    await select.press('Escape');

    await page.locator('body').evaluate(body => body.classList.remove('layout-mobile'));
    await select.evaluate(field => { field.style.width = '80px'; });
    await select.press('Enter');
    assert.equal((await list.boundingBox()).width, (await select.boundingBox()).width);
  } finally {
    await browser.close();
  }
});

test('new dropdowns automatically share themed scrollbars and native value events', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><button id="outside">Outside</button>');
    await page.addStyleTag({ content: css });
    await page.evaluate(async selectUrl => {
      const { enableStandardSelects } = await import(selectUrl);
      // Install before any dropdown exists, as new UI can be loaded later.
      enableStandardSelects(document);
      enableStandardSelects(document);
      const select = document.createElement('select');
      select.id = 'new-control';
      select.style.width = '260px';
      for (let index = 0; index < 26; index++) {
        const option = new Option(`Channel ${index + 1}`, String(index));
        option.disabled = index === 1;
        select.appendChild(option);
      }
      window.valueEvents = [];
      for (const type of ['input', 'change']) {
        select.addEventListener(type, () => window.valueEvents.push([type, select.value]));
      }
      document.body.appendChild(select);
      const scrollArea = document.createElement('div');
      scrollArea.id = 'existing-scroll-area';
      scrollArea.style.cssText = 'height: 50px; overflow: auto';
      scrollArea.innerHTML = '<div style="height: 200px">Scrollable content</div>';
      document.body.appendChild(scrollArea);
    }, selectUrl);

    const select = page.locator('#new-control');
    const list = page.locator('.standard-select-list');
    assert.equal(await list.count(), 1);
    for (const theme of ['graphite', 'paper', 'midnight', 'ember', 'mint']) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await select.click();
      const scrollbar = await list.evaluate(list => ({
        color: getComputedStyle(list).scrollbarColor,
        expected: getComputedStyle(document.querySelector('#existing-scroll-area')).scrollbarColor,
        scrolls: list.scrollHeight > list.clientHeight,
        themeTrack: getComputedStyle(list, '::-webkit-scrollbar-track').backgroundImage
      }));
      assert.equal(scrollbar.color, scrollbar.expected, theme);
      assert.notEqual(scrollbar.color, 'auto', theme);
      assert.equal(scrollbar.scrolls, true, theme);
      assert.match(scrollbar.themeTrack, /linear-gradient/, theme);
      await page.keyboard.press('Escape');
      assert.equal(await select.getAttribute('aria-expanded'), 'false');
    }

    await select.click();
    await page.locator('.standard-select-option').nth(3).click();
    assert.equal(await select.inputValue(), '3');
    assert.deepEqual(await page.evaluate(() => window.valueEvents), [['input', '3'], ['change', '3']]);
    await select.click();
    await page.locator('.standard-select-option').nth(3).click();
    assert.equal(await page.evaluate(() => window.valueEvents.length), 2);

    await page.evaluate(() => {
      const select = document.createElement('select');
      select.id = 'type-ahead-control';
      select.append(new Option('Red', 'red'), new Option('Rose', 'rose'), new Option('Blue', 'blue'));
      document.body.appendChild(select);
    });
    const typeAhead = page.locator('#type-ahead-control');
    await typeAhead.focus();
    await page.keyboard.press('r');
    await page.keyboard.press('o');
    assert.equal(await typeAhead.inputValue(), 'red');
    assert.equal(await page.locator('.standard-select-option.active').textContent(), 'Rose');
    await page.waitForTimeout(750);
    await page.keyboard.press('r');
    assert.equal(await page.locator('.standard-select-option.active').textContent(), 'Red');
    await page.keyboard.press('Escape');

    await select.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.equal(await select.inputValue(), '2');
    assert.deepEqual(await page.evaluate(() => window.valueEvents.slice(2)), [['input', '2'], ['change', '2']]);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('End');
    await page.keyboard.press('Escape');
    assert.equal(await select.inputValue(), '2');
    await select.click();
    await page.locator('#outside').click();
    assert.equal(await list.isVisible(), false);

    await page.evaluate(() => {
      for (const attributes of [{ multiple: true }, { size: 4 }, { disabled: true }]) {
        const control = document.createElement('select');
        Object.assign(control, attributes);
        control.id = Object.keys(attributes)[0];
        control.append(new Option('One'), new Option('Two'));
        document.body.appendChild(control);
      }
    });
    for (const id of ['multiple', 'size']) {
      const control = page.locator('#' + id);
      await control.focus();
      await page.keyboard.press('ArrowDown');
      assert.equal(await control.getAttribute('data-standard-select'), null);
      assert.equal(await list.isVisible(), false);
    }
    await page.locator('#disabled').dispatchEvent('pointerdown', { button: 0 });
    assert.equal(await list.isVisible(), false);
  } finally {
    await browser.close();
  }
});

test('an open dropdown follows replaced options and commits the clicked row option', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><select id="live"><option>A</option><option>B</option></select>');
    await page.addStyleTag({ content: css });
    await page.evaluate(async url => {
      (await import(url)).enableStandardSelects(document);
      window.changes = [];
      document.querySelector('#live').addEventListener('change', event => window.changes.push(event.target.value));
    }, selectUrl);
    const select = page.locator('#live');
    const rows = page.locator('.standard-select-option');
    await select.click();
    assert.deepEqual(await rows.allTextContents(), ['A', 'B']);
    await select.evaluate(field => { field.innerHTML = '<option>C</option><option>A</option><option>B</option>'; });
    await page.waitForFunction(() => document.querySelectorAll('.standard-select-option').length === 3);
    assert.deepEqual(await rows.allTextContents(), ['C', 'A', 'B']);
    await rows.nth(2).click();
    assert.equal(await select.inputValue(), 'B');
    assert.deepEqual(await page.evaluate(() => window.changes), ['B']);
  } finally {
    await browser.close();
  }
});

test('ordinary controls share a field height and the dropdown fits its container', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><main><select><option>One</option></select>' +
      '<input type="text"><input type="number"><button>Apply</button></main>');
    await page.addStyleTag({ content: css.replace(/^@import .*\r?\n/gm, '') +
      read('../../css/parameter-controls.css') + read('../../css/effetune-mobile.css') });
    await page.evaluate(async url => (await import(url)).enableStandardSelects(document), selectUrl);
    const select = page.locator('select');
    for (const [mobile, height] of [[false, 26], [true, 40]]) {
      await page.evaluate(active => document.body.classList.toggle('layout-mobile', active), mobile);
      assert.deepEqual(await page.locator('main > *').evaluateAll(fields =>
        fields.map(field => field.getBoundingClientRect().height)), Array(4).fill(height));
      assert.equal((await select.boundingBox()).width, 200);
      await select.evaluate(field => field.add(new Option('A translated option longer than the standard field')));
      assert.equal((await select.boundingBox()).width, 200);
    }
    await page.evaluate(() => {
      document.body.classList.remove('layout-mobile');
      document.querySelector('main').style.width = '110px';
    });
    assert.equal((await select.boundingBox()).width, 110);
    await select.press('Enter');
    assert.equal((await page.getByRole('listbox').boundingBox()).width, 110);
  } finally {
    await browser.close();
  }
});

test('rebuilding options while open keeps the keyboard-highlighted candidate', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><select id="live"><option>None</option><option>A</option><option>B</option></select>');
    await page.addStyleTag({ content: css });
    await page.evaluate(async url => {
      (await import(url)).enableStandardSelects(document);
      window.changes = [];
      document.querySelector('#live').addEventListener('change', event => window.changes.push(event.target.value));
    }, selectUrl);
    const select = page.locator('#live');
    const active = page.locator('.standard-select-option.active');
    const committed = page.locator('.standard-select-option[aria-selected="true"]');
    const ring = option => option.evaluate(element => {
      const style = getComputedStyle(element);
      return style.outlineStyle === 'solid' ? style.outlineWidth : '0px';
    });
    await select.click();
    assert.equal(await ring(active), '0px');
    await select.press('ArrowDown');
    assert.equal(await ring(active), '3px');
    assert.equal(await ring(committed), '0px');
    await select.evaluate(field => { field.innerHTML = '<option>None</option><option>A</option><option>B</option>'; });
    await page.waitForFunction(() => document.querySelector('.standard-select-option.active')?.textContent === 'A');
    assert.equal(await ring(active), '3px');
    await select.press('Enter');
    assert.equal(await select.inputValue(), 'A');
    assert.deepEqual(await page.evaluate(() => window.changes), ['A']);
    await select.press('Enter');
    assert.equal(await active.textContent(), 'A');
    assert.equal(await ring(active), '3px');
  } finally {
    await browser.close();
  }
});

test('settings and bus routing share themed selection and hover colors', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<button id="routing">Routing</button><select class="config-select"><option>First</option><option>Second</option></select>');
    await page.addStyleTag({ content: css });
    await page.evaluate(async ({ selectUrl, routingUrl }) => {
      const { enableStandardSelects } = await import(selectUrl);
      const { PipelineRoutingDialog } = await import(routingUrl);
      enableStandardSelects(document);
      window.uiManager = { t: key => key };
      window.plugin = { id: 'test', channel: null, inputBus: 0, outputBus: 0, updateParameters() {} };
      const routing = new PipelineRoutingDialog({ updateBusInfo() {} });
      document.querySelector('#routing').onclick = event => routing.showRoutingDialog(window.plugin, event.target);
    }, { selectUrl, routingUrl });

    for (const theme of ['graphite', 'paper', 'midnight', 'ember', 'mint']) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await page.locator('.config-select').click();
      const colors = async () => page.evaluate(() => {
        const list = document.querySelector('.standard-select-list:not([hidden])');
        const selected = getComputedStyle(list.querySelector('[aria-selected="true"]'));
        const hover = getComputedStyle(list.querySelector('.active'));
        const probe = document.createElement('span');
        probe.style.color = 'var(--et-on-accent)';
        probe.style.backgroundColor = 'var(--et-surface-20)';
        document.body.appendChild(probe);
        const expected = getComputedStyle(probe);
        const result = { selectedText: selected.color, selectedBackground: selected.backgroundColor,
          hoverText: hover.color, hoverBackground: hover.backgroundColor,
          expectedText: expected.color, expectedHover: expected.backgroundColor };
        probe.remove();
        return result;
      });
      await page.locator('.standard-select-option').nth(1).hover();
      const settingsColors = await colors();
      assert.equal(settingsColors.selectedText, settingsColors.expectedText, theme);
      assert.equal(settingsColors.hoverBackground, settingsColors.expectedHover, theme);
      await page.keyboard.press('Escape');
      await page.locator('#routing').click();
      const channel = page.locator('.routing-dialog select').first();
      assert.equal(await channel.getAttribute('data-standard-select'), 'true');
      await channel.click();
      await page.locator('.standard-select-option').nth(1).hover();
      assert.deepEqual(await colors(), settingsColors, theme);
      await page.locator('.standard-select-option').nth(1).click();
      assert.equal(await page.evaluate(() => window.plugin.channel), 'A');
      assert.equal(await page.locator('.routing-dialog').count(), 1);
      await channel.click();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => window.plugin.channel), 'L');
      await channel.focus();
      await page.keyboard.press('r');
      await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => window.plugin.channel), 'R');
      await page.locator('.routing-dialog-close').click();
      await page.evaluate(() => { window.plugin.channel = null; });
    }
  } finally {
    await browser.close();
  }
});
