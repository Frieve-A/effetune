import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { libraryCount } from '../../js/ui/library/library-view-components.js';

const LOCALES = ['en', 'ja', 'ar', 'es', 'fr', 'hi', 'ko', 'pt', 'ru', 'zh'];
const PAGED_KEYS = [
  'library.action.analyzeLoudness', 'library.action.writeLoudnessTags',
  'library.properties.loudness', 'library.properties.truePeak', 'library.properties.loudnessRange',
  'library.loudness.progress', 'library.loudness.result', 'library.loudness.confirmWrite', 'library.loudness.noTags',
  'library.loudness.writeResult', 'library.loudness.skip.unsupported', 'library.loudness.skip.changed',
  'library.loudness.skip.unavailable', 'dialog.audioConfig.replayGainTarget', 'dialog.audioConfig.replayGainTarget.manual',
  'dialog.audioConfig.replayGainTarget.auto', 'dialog.audioConfig.replayGainAutoCoverage', 'dialog.audioConfig.replayGainPeakCeiling',
  'library.column.trackNo', 'library.sort.added',
  'library.paged.loading', 'library.paged.loadFailed', 'library.paged.retry',
  'library.paged.selectAll', 'library.paged.deselectAll', 'library.paged.selectionStale',
  'library.paged.reselect', 'library.paged.selectionTooLarge',
  'library.paged.exportSkippedTracks',
  'library.paged.cueScanWarningSummary', 'library.paged.cueScanWarningInvalid',
  'library.paged.cueScanWarningUnsupported', 'library.paged.cueScanWarningTooLarge',
  'library.paged.cueScanWarningAction',
  'library.paged.reselectFailed', 'library.paged.playlistVersionUnavailable',
  'library.paged.serviceUnavailable', 'library.paged.selectTrack',
  'library.paged.previous', 'library.paged.next',
  'library.browse.folders', 'library.browse.tracksInFolder',
  'library.browse.viewTree', 'library.browse.viewFlat', 'library.state.emptyFolder',
  'library.search.playlistsPlaceholder',
  'library.status.unresolved',
  'library.properties.sourceType', 'library.properties.cueTrack',
  'library.properties.cuePath', 'library.properties.sourcePath',
  'library.properties.region', 'library.properties.sourceEnd',
  'library.title', 'library.action.cancel', 'library.action.replaceFolders',
  'library.confirm.mergeFolders',
  'library.job.action.operation', 'library.job.action.play',
  'library.job.action.playNext', 'library.job.action.queue',
  'library.job.action.addToPlaylist', 'library.job.action.importPlaylist',
  'library.job.waiting', 'library.job.cancelling',
  'library.job.phase.received', 'library.job.phase.snapshotting',
  'library.job.phase.materializing', 'library.job.phase.ready',
  'library.job.phase.cancel_requested', 'library.job.phase.committing',
  'library.job.phase.starting_playback',
  'library.job.terminal.succeeded', 'library.job.terminal.failed',
  'library.job.terminal.cancelled', 'library.job.terminal.interrupted',
  'library.job.progressKnown', 'library.job.progressUnknown',
  'library.queue.previousPage', 'library.queue.nextPage', 'library.queue.trackNumber',
  'library.error.actionFailed', 'library.error.playbackStartTimeout',
  'library.error.playbackStartFailed', 'error.playbackCommandFailed'
];
const REMOVED_LIBRARY_KEYS = [
  'library.search.showAll',
  'library.action.reorder',
  'library.action.remove',
  'library.paged.exportSkippedCueTracks',
  'library.status.moreTracks',
  'library.status.tracks',
  'library.status.albums',
  'library.state.neverScanned'
];

function readValues(locale) {
  const source = readFileSync(new URL(`../../js/locales/${locale}.json5`, import.meta.url), 'utf8');
  const values = new Map();
  for (const match of source.matchAll(/^\s*"([^"]+)"\s*:\s*"((?:\\.|[^"\\])*)"\s*,?\s*$/gm)) {
    values.set(match[1], match[2]);
  }
  return values;
}

function placeholders(value) {
  return [...String(value).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map(match => match[1]).sort();
}

test('paged Library, durable job, and queue strings have locale and placeholder parity', () => {
  const english = readValues('en');
  for (const locale of LOCALES) {
    const values = readValues(locale);
    for (const key of PAGED_KEYS) {
      assert.ok(values.get(key), `${locale} is missing ${key}`);
      assert.deepEqual(placeholders(values.get(key)), placeholders(english.get(key)), `${locale} placeholder mismatch for ${key}`);
    }
    for (const key of REMOVED_LIBRARY_KEYS) {
      assert.equal(values.has(key), false, `${locale} still contains removed key ${key}`);
    }
  }
});

test('track and album counts define every plural form a locale would otherwise take from English', () => {
  const english = readValues('en');
  for (const locale of LOCALES) {
    const values = readValues(locale);
    const categories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
    for (const key of ['library.count.tracks', 'library.count.albums']) {
      assert.deepEqual(placeholders(values.get(`${key}.other`)), ['count'], `${locale} ${key}.other`);
      for (const [formKey] of [...values].filter(([name]) => name.startsWith(`${key}.`))) {
        assert.ok(categories.includes(formKey.slice(key.length + 1)), `${locale} defines unused ${formKey}`);
      }
      for (const form of categories.filter(form => english.has(`${key}.${form}`))) {
        assert.ok(values.get(`${key}.${form}`), `${locale} is missing ${key}.${form}`);
      }
    }
  }
});

test('count text follows the page language plural rules and falls back to the other form', () => {
  const previousDocument = globalThis.document;
  const translate = values => (key, params) => values.has(key) ? values.get(key).replace('{count}', params.count) : key;
  try {
    globalThis.document = { documentElement: { lang: 'ru' } };
    const russian = translate(readValues('ru'));
    assert.deepEqual([1, 3, 5, 21].map(count => libraryCount(russian, 'library.count.tracks', count)),
      ['1 трек', '3 трека', '5 треков', '21 трек']);
    globalThis.document = { documentElement: { lang: 'fr' } };
    assert.equal(libraryCount(translate(readValues('fr')), 'library.count.tracks', 1000000), '1000000 morceaux');
    globalThis.document = undefined;
    const english = translate(readValues('en'));
    assert.deepEqual([1, 2, null].map(count => libraryCount(english, 'library.count.tracks', count)),
      ['1 track', '2 tracks', '… tracks']);
  } finally {
    globalThis.document = previousDocument;
  }
});

test('MIDI archive settings and file selection have translations in every locale', () => {
  const keys = [
    'dialog.config.libraryIncludeMidiArchives', 'dialog.config.libraryIncludeMidiArchivesHelp',
    'midi.archive.chooseFiles', 'midi.archive.open', 'midi.archive.noPlayableFiles', 'midi.archive.tooLarge',
    'midi.archive.tooManyFiles'
  ];
  for (const locale of LOCALES) {
    const values = readValues(locale);
    for (const key of keys) {
      assert.ok(values.get(key), `${locale} is missing ${key}`);
    }
  }
});
