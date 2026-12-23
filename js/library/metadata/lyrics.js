import { decodeTextFileBytes, TEXT_FILE_MAX_BYTES } from './text-encoding.js';

const TIME_TAG = /^(\d{1,6}):(\d{2})(?:\.(\d{1,3}))?$/;
const LYRICS_TAGS = new Set(['uslt', 'lyrics', 'unsyncedlyrics', '©lyr', 'wm/lyrics']);
// These shared text/word budgets keep even escaped JSON below the 512 KiB worker limit.
const MAX_LINES = 2048;
const MAX_CHARACTERS = 32768;
const MAX_LINE_CHARACTERS = 4096;
const MAX_WORDS = 2048;
const MAX_RUBY = 2048;
const LRC_KANA_READING = /^[\p{Script=Hiragana}\p{Script=Katakana}ー\s'’・.-]+$/u;
const LRC_HIRAGANA_READING = /^[\p{Script=Hiragana}ー]+$/u;
const LRC_LATIN_READING = /^[\p{Script=Hiragana}\p{Script=Katakana}ーA-Za-z0-9\s'’・.-]+$/u;
const LRC_KANA_CONTENT = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LRC_READING_CONTENT = /[\p{Script=Hiragana}\p{Script=Katakana}A-Za-z]/u;
const LRC_RUBY_BASE = /([\p{Script=Han}\p{Script=Katakana}]+)$/u;
const LRC_HAN = /\p{Script=Han}/u;

function tagTime(value) {
  const match = TIME_TAG.exec(value);
  if (!match || Number(match[2]) >= 60) return null;
  return Number(match[1]) * 60 + Number(match[2]) + Number(`0.${match[3] || '0'}`);
}

function enhancedWords(text, lineTime) {
  const tags = [...text.matchAll(/<(\d{1,6}:\d{2}(?:\.\d{1,3})?)>/g)]
    .map(match => ({ index: match.index, length: match[0].length, time: tagTime(match[1]) }))
    .filter(tag => tag.time !== null);
  if (!tags.length) return null;
  const words = [];
  if (tags[0].index > 0) words.push({ time: lineTime, text: text.slice(0, tags[0].index) });
  for (let index = 0; index < tags.length; index++) {
    const tag = tags[index];
    const word = text.slice(tag.index + tag.length, tags[index + 1]?.index ?? text.length);
    if (word || index === tags.length - 1) words.push({ time: tag.time, text: word });
  }
  return words;
}

const isLrcReading = (value, allowLatin) => value.length <= 32 &&
  (allowLatin ? LRC_LATIN_READING : LRC_KANA_READING).test(value) &&
  (allowLatin ? LRC_READING_CONTENT : LRC_KANA_CONTENT).test(value);

// LRC has no single ruby standard. "(...)" and "[...]" are readings only when
// they contain kana, so ordinary Chinese lyrics and Latin annotations stay
// literal. The unambiguous Japanese "《...》" form may also carry a Latin
// reading.
function parseLrcRuby(text) {
  let base = '';
  const ruby = [];
  for (let index = 0; index < text.length;) {
    const character = text[index];
    const close = character === '(' ? ')' : character === '[' ? ']' : character === '《' ? '》' : '';
    if (close) {
      const end = text.indexOf(close, index + 1);
      const reading = end > index + 1 ? text.slice(index + 1, end) : '';
      const match = LRC_RUBY_BASE.exec(base.slice(ruby.at(-1)?.end ?? 0));
      // After more than two characters, "(...)" is a reading only when it is
      // all hiragana, so other parenthetical phrases remain lyric text. "[...]"
      // and "《...》" explicitly mark readings and may span a longer compound.
      const baseLength = match ? [...match[1]].length : 0;
      if (match && LRC_HAN.test(match[1]) &&
          (character !== '(' || baseLength <= 2 || LRC_HIRAGANA_READING.test(reading)) &&
          isLrcReading(reading, character === '《')) {
        ruby.push({ start: base.length - match[1].length, end: base.length, text: reading });
        index = end + 1;
        continue;
      }
    }
    base += character;
    index++;
  }
  return { text: base, ...(ruby.length ? { ruby } : {}) };
}

function parseLrcLine(text, lineTime) {
  const words = enhancedWords(text, lineTime);
  if (!words) return parseLrcRuby(text);
  let base = '';
  const timed = [], ruby = [];
  for (const word of words) {
    const parsed = parseLrcRuby(word.text);
    timed.push({ time: word.time, text: parsed.text });
    for (const span of parsed.ruby ?? []) {
      ruby.push({ ...span, start: span.start + base.length, end: span.end + base.length });
    }
    base += parsed.text;
  }
  return { text: base, words: timed, ...(ruby.length ? { ruby } : {}) };
}

export function parseLrc(text) {
  if (typeof text !== 'string') return null;
  let offset = 0;
  let timed = false;
  const lines = [];
  const plain = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/)) {
    const times = [];
    let remaining = raw;
    let metadata = false;
    while (remaining.startsWith('[')) {
      const end = remaining.indexOf(']');
      if (end < 0) break;
      const tag = remaining.slice(1, end);
      const time = tagTime(tag);
      if (time !== null) {
        times.push(time);
        timed = true;
      } else if (/^[A-Za-z][A-Za-z0-9_-]*:/.test(tag)) {
        const match = /^offset:([+-]?\d+)$/i.exec(tag);
        if (match && Number.isFinite(Number(match[1]))) offset = Number(match[1]) / 1000;
        metadata = true;
      } else break;
      remaining = remaining.slice(end + 1);
    }
    if (times.length) {
      const parsed = parseLrcLine(remaining, times[0]);
      const lineText = parsed.text;
      // Keep every line for later CUE selection without multiplying optional word timing.
      const keepWords = parsed.words?.length && parsed.words.length * times.length <= MAX_WORDS;
      const keepRuby = parsed.ruby?.length && parsed.ruby.length * times.length <= MAX_RUBY;
      for (const time of times) {
        const line = { time, text: lineText, ...(keepRuby ? { ruby: parsed.ruby } : {}) };
        if (keepWords) line.words = parsed.words.map(word => ({
          time: word.time + time - times[0], text: word.text
        }));
        lines.push(line);
      }
    } else if (!metadata && remaining.trim()) {
      const parsed = parseLrcRuby(remaining);
      plain.push({ text: parsed.text, ...(parsed.ruby ? { ruby: parsed.ruby } : {}) });
    }
  }
  if (!timed) return plain.length ? { synced: false, lines: plain } : null;
  for (const line of lines) {
    line.time -= offset;
    for (const word of line.words || []) word.time -= offset;
  }
  lines.sort((a, b) => a.time - b.time);
  return lines.length ? { synced: true, lines } : null;
}

export function lyricsFromLrcBytes(bytes) {
  try {
    if (bytes.byteLength > TEXT_FILE_MAX_BYTES) return null;
    return parseLrc(decodeTextFileBytes(bytes));
  } catch {
    return null;
  }
}

function lyricsFromSylt(value) {
  if (!Array.isArray(value?.syncText)) return null;
  const fragments = value.syncText.filter(fragment => typeof fragment?.text === 'string' &&
    Number.isFinite(fragment.timestamp));
  const lines = [];
  const append = pieces => {
    if (!pieces.length) return;
    const line = { time: pieces[0].time, text: pieces.map(piece => piece.text).join('') };
    if (pieces.length > 1) line.words = pieces;
    lines.push(line);
  };
  if (!fragments.some(fragment => /[\r\n]/.test(fragment.text))) {
    for (const fragment of fragments) {
      if (fragment.text) append([{ time: fragment.timestamp / 1000, text: fragment.text }]);
    }
  } else {
    let pieces = [];
    for (const fragment of fragments) {
      const parts = fragment.text.split(/\r\n|\n|\r/);
      for (let index = 0; index < parts.length; index++) {
        if (index > 0) {
          append(pieces);
          pieces = [];
        }
        if (parts[index]) pieces.push({ time: fragment.timestamp / 1000, text: parts[index] });
      }
    }
    append(pieces);
  }
  const synced = value.timeStampFormat === 2;
  if (synced) lines.sort((a, b) => a.time - b.time);
  return lines.length ? { synced, lines: synced ? lines : lines.map(line => ({ text: line.text })) } : null;
}

export function lyricsFromMetadata(parsed) {
  let unsynced = null;
  for (const tags of Object.values(parsed?.native || {})) {
    if (!Array.isArray(tags)) continue;
    for (const tag of tags) {
      const id = String(tag?.id || '').toLowerCase();
      let lyrics = null;
      if (id === 'sylt') lyrics = lyricsFromSylt(tag.value);
      else if (LYRICS_TAGS.has(id)) lyrics = parseLrc(typeof tag.value === 'string' ? tag.value : tag.value?.text);
      if (lyrics?.synced) return lyrics;
      if (lyrics && !unsynced) unsynced = lyrics;
    }
  }
  return unsynced;
}

export function lyricsCandidateNames({ fileName, cue = null }) {
  const name = String(fileName || '').split(/[\\/]/).at(-1);
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const names = [];
  if (cue?.title) {
    if (cue.performer) names.push(`${cue.performer} - ${cue.title}`);
    names.push(cue.title);
  }
  if (base) names.push(base);
  return names;
}

export function findLyricsFileName(fileNames, names, extension = 'lrc') {
  const key = name => name.normalize('NFC').toLowerCase();
  const listed = new Map();
  for (const fileName of fileNames) {
    if (typeof fileName === 'string' && !listed.has(key(fileName))) listed.set(key(fileName), fileName);
  }
  for (let index = 0; index < names.length; index++) {
    const candidate = `${names[index]}.${extension}`.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_');
    const fileName = listed.get(key(candidate));
    if (fileName !== undefined) return { fileName, index };
  }
  return null;
}

function chooseLyrics(sidecar, embedded) {
  if (sidecar?.synced) return sidecar;
  if (embedded?.synced) return embedded;
  return sidecar || embedded || null;
}

export function selectLyrics({ sidecar = null, perTrack = false, embedded = null, region = null }) {
  if (perTrack && sidecar) return boundLyrics(sidecar);
  const lyrics = chooseLyrics(sidecar, embedded);
  if (!lyrics) return null;
  if (!region || (region.start === 0 && region.end === null)) return boundLyrics(lyrics);
  if (!lyrics.synced) return null;
  return boundLyrics({ synced: true, lines: lyrics.lines
    .filter(line => line.time >= region.start && (region.end === null || line.time < region.end))
    .map(line => ({ ...line, time: line.time - region.start,
      ...(line.words ? { words: line.words.map(word => ({ ...word, time: word.time - region.start })) } : {}) })) });
}

export function lyricsLineAt(lines, time) {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (lines[mid].time <= time) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

export function boundLyrics(model) {
  if (!Array.isArray(model?.lines)) return null;
  const synced = model.synced === true;
  const lines = [];
  let characters = MAX_CHARACTERS;
  let wordsLeft = MAX_WORDS;
  let rubyLeft = MAX_RUBY;
  for (const source of model.lines) {
    if (lines.length >= MAX_LINES || characters <= 0) break;
    if (typeof source?.text !== 'string' || (synced && !Number.isFinite(source.time))) continue;
    const text = source.text.slice(0, Math.min(MAX_LINE_CHARACTERS, characters));
    characters -= text.length;
    const line = synced ? { time: source.time, text } : { text };
    if (synced && Array.isArray(source.words)) {
      const words = [];
      for (const word of source.words) {
        if (wordsLeft <= 0 || characters <= 0) break;
        if (!Number.isFinite(word?.time) || typeof word.text !== 'string') continue;
        const wordText = word.text.slice(0, Math.min(MAX_LINE_CHARACTERS, characters));
        characters -= wordText.length;
        wordsLeft--;
        words.push({ time: word.time, text: wordText });
      }
      if (words.length) line.words = words;
    }
    if (Array.isArray(source.ruby) && rubyLeft > 0) {
      const ruby = [];
      for (const span of source.ruby) {
        if (rubyLeft <= 0) break;
        if (!Number.isFinite(span?.start) || !Number.isFinite(span?.end) || typeof span.text !== 'string') continue;
        const start = Math.max(0, Math.floor(span.start));
        const end = Math.min(text.length, Math.floor(span.end));
        if (start >= end || !span.text) continue;
        ruby.push({ start, end, text: span.text.slice(0, MAX_LINE_CHARACTERS) });
        rubyLeft--;
      }
      if (ruby.length) line.ruby = ruby;
    }
    lines.push(line);
  }
  return lines.length ? { synced, lines } : null;
}
