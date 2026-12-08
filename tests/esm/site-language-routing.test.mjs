import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const siteSource = fs.readFileSync(path.join(repoRoot, 'assets', 'js', 'site.js'), 'utf8');
const languageCodes = ['en', 'zh', 'es', 'hi', 'ar', 'pt', 'ru', 'ja', 'ko', 'fr'];

function createSiteHarness({
  pathname,
  search = '',
  hash = '',
  storedLanguage = 'en',
  basePath = '',
  browserLanguages = ['en'],
  distributionMenu,
  navigatorProperties = {},
  windowProperties = {}
}) {
  const origin = 'https://example.test';
  const normalizedBase = basePath.replace(/\/+$/, '');
  const assigned = [];
  const replaced = [];
  const storage = new Map();
  if (storedLanguage) {
    storage.set('effetune.site.language', storedLanguage);
  }

  let changeListener = null;
  const select = {
    value: '',
    addEventListener(type, listener) {
      if (type === 'change') changeListener = listener;
    }
  };
  const languages = languageCodes.map(code => ({
    code,
    label: code,
    url: code === 'en'
      ? `${normalizedBase}/`
      : `${normalizedBase}/docs/i18n/${code}/`
  }));
  const location = {
    origin,
    pathname,
    search,
    hash,
    href: `${origin}${pathname}${search}${hash}`,
    assign(url) {
      assigned.push(url);
    },
    replace(url) {
      replaced.push(url);
    }
  };
  const windowRef = {
    ...windowProperties,
    location,
    localStorage: {
      getItem(key) {
        return storage.get(key) ?? null;
      },
      setItem(key, value) {
        storage.set(key, value);
      }
    },
    addEventListener() {},
    setTimeout(callback) {
      callback();
    }
  };
  const documentRef = {
    getElementById(id) {
      if (id === 'site-language-data') {
        return { textContent: JSON.stringify(languages) };
      }
      if (id === 'site-ui-text') {
        return { textContent: '{}' };
      }
      return null;
    },
    querySelector(selector) {
      return selector === '[data-language-select]' ? select : null;
    },
    querySelectorAll(selector) {
      return selector === '.distribution-more' && distributionMenu ? [distributionMenu] : [];
    },
    addEventListener() {}
  };

  vm.runInNewContext(siteSource, {
    console,
    document: documentRef,
    navigator: { language: browserLanguages[0] || 'en', languages: browserLanguages, ...navigatorProperties },
    URL,
    window: windowRef
  }, { filename: 'assets/js/site.js' });

  return {
    assigned,
    replaced,
    select,
    storage,
    changeLanguage(language) {
      assert.ok(changeListener, 'language change listener');
      select.value = language;
      changeListener();
    }
  };
}

test('DSP overview language routing preserves base URL, query, hash, and path ending', () => {
  for (const pathname of ['/base/dsp', '/base/dsp/', '/base/dsp/index.html']) {
    const harness = createSiteHarness({
      pathname,
      search: '?mode=compact',
      hash: '#start',
      basePath: '/base'
    });

    harness.changeLanguage('ar');

    assert.deepEqual(
      harness.assigned,
      ['https://example.test/base/dsp/ar/?mode=compact#start'],
      pathname
    );
    assert.deepEqual(harness.replaced, [], pathname);
  }
});

test('full English DSP guide is not automatically redirected by language preference', () => {
  for (const pathname of ['/dsp', '/dsp/', '/dsp/index.html']) {
    const browserHarness = createSiteHarness({
      pathname,
      storedLanguage: null,
      browserLanguages: ['ja-JP', 'en']
    });
    const storedHarness = createSiteHarness({
      pathname,
      storedLanguage: 'ja'
    });

    assert.deepEqual(browserHarness.replaced, [], `browser language: ${pathname}`);
    assert.deepEqual(storedHarness.replaced, [], `stored language: ${pathname}`);

    if (pathname === '/dsp/') {
      for (const harness of [browserHarness, storedHarness]) {
        assert.equal(harness.select.value, 'en');
        harness.changeLanguage('ja');
        assert.deepEqual(harness.assigned, ['https://example.test/dsp/ja/']);
      }
    }
  }
});

test('localized homepage DSP links open and retain the full English guide', () => {
  for (const language of languageCodes.filter(code => code !== 'en')) {
    const source = fs.readFileSync(
      path.join(repoRoot, 'docs', 'i18n', language, 'README.md'),
      'utf8'
    );
    const harness = createSiteHarness({
      pathname: '/dsp/',
      storedLanguage: language
    });

    const dspLinks = source.match(/<a\b[^>]*\sdata-distribution="dsp"[^>]*>/g) || [];
    assert.equal(dspLinks.length, 1, language);
    assert.match(dspLinks[0], /\shref="\/dsp\/"/, language);
    assert.deepEqual(harness.replaced, [], language);
  }
});

test('homepage distinguishes Android tablets in desktop mode from touch-enabled computers', () => {
  const chrome = ' AppleWebKit/537.36 Chrome/149.0.0.0 Safari/537.36';
  const linuxChrome = 'Mozilla/5.0 (X11; Linux x86_64)' + chrome;
  const chromeOs = 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0)' + chrome;
  const linuxFirefox = 'Mozilla/5.0 (X11; Linux x86_64; rv:149.0) Gecko/20100101 Firefox/149.0';
  const cases = [
    ['Android tablet Chrome', linuxChrome, 'Linux', true, ['android', 'web']],
    ['touch-enabled Linux Chrome', linuxChrome, 'Linux', false, ['desktop', 'web', 'chrome']],
    ['touch-enabled ChromeOS', chromeOs, 'Chrome OS', false, ['web', 'install', 'chrome']],
    ['Android tablet Firefox', linuxFirefox, null, true, ['android', 'web']],
    ['touch-enabled Linux Firefox', linuxFirefox, null, false, ['desktop', 'web']]
  ];

  for (const [name, userAgent, platform, hasOrientationChange, expected] of cases) {
    const visibleLinks = ['web'];
    const classList = { replace() {} };
    const web = {
      classList,
      before(link) { visibleLinks.unshift(link.name); }
    };
    const menu = {
      parentElement: { querySelector: () => web },
      querySelector(selector) {
        return { name: selector.split('"')[1] ?? selector, classList };
      },
      before(link) { visibleLinks.push(link.name); }
    };

    const navigatorProperties = { userAgent, maxTouchPoints: 5 };
    if (platform) {
      navigatorProperties.userAgentData = { platform, mobile: false, brands: [{ brand: 'Google Chrome', version: '149' }] };
    }
    createSiteHarness({
      pathname: '/',
      distributionMenu: menu,
      navigatorProperties,
      windowProperties: hasOrientationChange ? { onorientationchange: null } : {}
    });

    assert.deepEqual(visibleLinks, expected, name);
  }
});

test('direct localized DSP overview follows its URL before stored preference', () => {
  const harness = createSiteHarness({
    pathname: '/dsp/ar/index.html',
    storedLanguage: 'ja'
  });

  assert.equal(harness.select.value, 'ar');
  assert.equal(harness.storage.get('effetune.site.language'), 'ar');
  assert.deepEqual(harness.replaced, []);

  harness.changeLanguage('ja');
  harness.changeLanguage('en');

  assert.deepEqual(harness.assigned, [
    'https://example.test/dsp/ja/',
    'https://example.test/dsp/'
  ]);
});

test('direct localized docs pages follow their URL before stored or browser preference', () => {
  for (const pathname of ['/docs/i18n/ja/', '/docs/i18n/ja/plugins/lofi.html']) {
    const crawlerHarness = createSiteHarness({
      pathname,
      storedLanguage: null,
      browserLanguages: ['en-US']
    });
    const storedHarness = createSiteHarness({
      pathname,
      storedLanguage: 'fr'
    });

    for (const harness of [crawlerHarness, storedHarness]) {
      assert.deepEqual(harness.replaced, [], pathname);
      assert.equal(harness.select.value, 'ja', pathname);
      assert.equal(harness.storage.get('effetune.site.language'), 'ja', pathname);
    }
  }

  const englishHarness = createSiteHarness({
    pathname: '/docs/plugins/lofi.html',
    storedLanguage: null,
    browserLanguages: ['ja-JP', 'en']
  });
  assert.deepEqual(englishHarness.replaced, ['https://example.test/docs/i18n/ja/plugins/lofi.html']);
});

test('standalone listening guides preserve their page when switching languages', () => {
  for (const guide of [
    'platform-comparison',
    'music-player',
    'music-library',
    'visualizer',
    'measurement',
    'pipeline-analyzer',
    'controller-mapping',
    'browser-extension',
    'openhome',
    'vst3',
    'au'
  ]) {
    for (const language of languageCodes) {
      const pathname = language === 'en'
        ? `/base/docs/${guide}.html`
        : `/base/docs/i18n/${language}/${guide}.html`;
      const harness = createSiteHarness({ pathname, basePath: '/base', hash: '#guide' });
      assert.equal(harness.select.value, language);
      harness.changeLanguage('ja');
      harness.changeLanguage('en');
      assert.deepEqual(harness.assigned, [
        `https://example.test/base/docs/i18n/ja/${guide}.html#guide`,
        `https://example.test/base/docs/${guide}.html#guide`
      ]);
    }
  }
});

test('DSP subroutes without localized pages do not invent locale routes', () => {
  const harness = createSiteHarness({
    pathname: '/dsp/effects/bit-crusher/',
    search: '?view=reference',
    hash: '#parameters'
  });

  harness.changeLanguage('ar');

  assert.deepEqual(harness.assigned, []);
  assert.deepEqual(harness.replaced, []);
});

test('English-only pages are not automatically redirected for a non-English browser', () => {
  for (const pathname of [
    '/dsp/effects/bit-crusher/',
    '/docs/plugin-development.html',
    '/docs/version-history.html'
  ]) {
    const harness = createSiteHarness({
      pathname,
      storedLanguage: null,
      browserLanguages: ['ja-JP', 'en']
    });

    assert.deepEqual(harness.replaced, [], pathname);
  }
});

test('root and translated docs language routing retains its existing targets', () => {
  const rootHarness = createSiteHarness({ pathname: '/' });
  rootHarness.changeLanguage('ja');
  assert.deepEqual(rootHarness.assigned, ['https://example.test/docs/i18n/ja/']);

  const docsHarness = createSiteHarness({
    pathname: '/docs/i18n/ar/faq.html',
    storedLanguage: 'ar'
  });
  docsHarness.changeLanguage('ja');
  docsHarness.changeLanguage('en');
  assert.deepEqual(docsHarness.assigned, [
    'https://example.test/docs/i18n/ja/faq.html',
    'https://example.test/docs/faq.html'
  ]);
});
