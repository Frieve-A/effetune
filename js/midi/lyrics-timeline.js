import { parseXfSongTags } from './xf.js';

// Lyrics use the song's seconds clock; they never create a second transport.
const dataCache = new WeakMap();

export function quarterToSeconds(timeline, quarter) {
    const map = timeline.tempoMap;
    let low = 0, high = map.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (map[middle].quarter <= quarter) low = middle + 1; else high = middle;
    }
    const tempo = map[Math.max(0, low - 1)];
    return tempo.seconds + (quarter - tempo.quarter) * tempo.microsecondsPerQuarter / 1000000;
}

const XF_READING_CHARACTER = /[\p{Script=Hiragana}\p{Script=Katakana}ーA-Za-z0-9 '’・.-]/u;

function xfBaseClass(character) {
    if (/\p{Script=Han}/u.test(character)) return 'han';
    if (/\p{Script=Hiragana}/u.test(character)) return 'hira';
    if (/\p{Script=Katakana}/u.test(character) || character === 'ー') return 'kata';
    if (/[A-Za-z0-9]/.test(character)) return 'latin';
    return '';
}

// Readings cover the contiguous run of the same script immediately before the
// marker. A trailing ruby annotation is not available for another reading:
// "(phrase)" after a reading is ordinary lyric text, not a second reading.
function xfBaseRun(line, mode) {
    const text = line?.text;
    if (!text) return null;
    const spans = line.ruby || [];
    let index = text.length, group = '';
    while (index > 0) {
        let start = index - 1;
        const code = text.charCodeAt(start);
        if (code >= 0xdc00 && code <= 0xdfff && start > 0) start--;
        const character = text.slice(start, index);
        const current = xfBaseClass(character);
        if (!current) break;
        if (!group) {
            group = current;
            if (mode === 'paren' && group !== 'han' && group !== 'latin') return null;
            if (mode === 'ruby' && group === 'hira') return null;
        } else if (current !== group) break;
        if (spans.some(span => span.start < index && span.end > start)) break;
        index = start;
    }
    if (index >= text.length) return null;
    if (mode === 'paren' && [...text.slice(index)].length > 2) return null;
    return { start: index, end: text.length };
}

function decodeXfReading(raw) {
    let text = '';
    for (let index = 0; index < raw.length; index++) {
        const character = raw[index];
        if (character === '\\' && index + 1 < raw.length) {
            const escaped = raw[++index];
            text += escaped === 't' ? ' ' : escaped;
        } else text += character;
    }
    return text;
}

function isXfReading(raw) {
    let content = false;
    for (let index = 0; index < raw.length; index++) {
        const character = raw[index];
        if (character === '\\') {
            if (index + 1 >= raw.length) return false;
            index++;
            content = true;
            continue;
        }
        if (!XF_READING_CHARACTER.test(character)) return false;
        if (!/\s/.test(character)) content = true;
    }
    return content;
}

// XF lyrics are a timed stream of syllables with display controls. Reading
// "(...)" and ruby "[...]" may span events, so they are resolved here rather
// than in the parser, keeping the raw cues available for other consumers.
function buildXfLines(cues, duration, lines) {
    let paragraph = 0, line = null, singer = '', reading = null, escaped = false, abandonReading;
    const finish = () => {
        if (line) lines.push(line);
        line = null;
        reading = null;
    };
    const clear = time => { finish(); lines.push({ time, text: '', paragraph: ++paragraph }); };
    const ensureLine = time => line ??= { time, text: '', words: [], paragraph, ...(singer ? { singer } : {}) };
    for (const cue of cues) {
        if (cue.singer && cue.singer !== singer) {
            if (line && !line.text) line.singer = cue.singer;
            singer = cue.singer;
        }
        let word = '', wordTime = cue.seconds;
        const flushWord = () => {
            if (!word) return;
            ensureLine(wordTime);
            line.words.push({ time: wordTime, text: word });
            word = '';
        };
        const append = (value, time = cue.seconds) => {
            if (!value) return;
            ensureLine(time);
            if (!word) wordTime = time;
            line.text += value;
            word += value;
        };
        // Invalid "(...)" phrases remain visible verse text, while markup such
        // as a reading "[...]" nested inside the phrase is still applied.
        const appendLiteral = (raw, time) => {
            let localEscape = false;
            for (let index = 0; index < raw.length; index++) {
                const character = raw[index];
                if (localEscape) {
                    localEscape = false;
                    if (character === 't') append(line?.text ? ' ' : '    ', time);
                    else append(character, time);
                    continue;
                }
                if (character === '\\') { localEscape = true; continue; }
                if (character === '[') {
                    const base = xfBaseRun(line, 'ruby');
                    if (!base) { append('[', time); continue; }
                    let inner = '', closed = false;
                    while (++index < raw.length) {
                        const innerCharacter = raw[index];
                        if (innerCharacter === '\\' && index + 1 < raw.length) {
                            inner += '\\' + raw[++index];
                            continue;
                        }
                        if (innerCharacter === ']') { closed = true; break; }
                        inner += innerCharacter;
                    }
                    if (closed && inner) {
                        (line.ruby ??= []).push({ start: base.start, end: base.end,
                            text: decodeXfReading(inner) });
                    } else {
                        append('[' + inner + (closed ? ']' : ''), time);
                    }
                    continue;
                }
                if (character === '^' || character === '>') append(' ', time);
                else append(character, time);
            }
        };
        abandonReading = () => {
            const pending = reading;
            reading = null;
            if (!pending || !line) return;
            append(pending.open, pending.time);
            appendLiteral(pending.raw, pending.time);
            flushWord();
        };
        const closeReading = () => {
            const pending = reading;
            reading = null;
            if (!pending || !line) return;
            if (isXfReading(pending.raw)) {
                const text = decodeXfReading(pending.raw);
                if (text && pending.start < pending.end) {
                    (line.ruby ??= []).push({ start: pending.start, end: pending.end, text });
                    return;
                }
            }
            append(pending.open, pending.time);
            appendLiteral(pending.raw, pending.time);
            if (pending.close === ')') append(')', pending.time);
            flushWord();
        };
        const text = parseXfSongTags(cue.text ?? '').text;
        const literal = singer === 'w' || singer === 'x';
        for (let index = 0; index < text.length; index++) {
            const character = text[index];
            if (reading) {
                if (reading.escape) {
                    reading.raw += '\\' + character;
                    reading.escape = false;
                } else if (character === '\\') reading.escape = true;
                else if (character === reading.close) closeReading();
                else if (character === '\t' || character === '\r' || character === '\n' ||
                    character === '/' || character === '%' || character === '<') {
                    // An unclosed reading is malformed; keep its visible prefix
                    // as text and let the display control apply normally.
                    abandonReading();
                    index--;
                } else reading.raw += character;
                continue;
            }
            if (escaped) {
                escaped = false;
                if (character === 'r') { flushWord(); finish(); }
                else if (character === 'n') { flushWord(); clear(cue.seconds); }
                else if (character === 't') append(line?.text ? ' ' : '    ');
                else append(character);
                continue;
            }
            if (character === '\\') { escaped = true; continue; }
            if (character === '[') {
                flushWord(); ensureLine(cue.seconds);
                const base = xfBaseRun(line, 'ruby');
                if (base) reading = { kind: 'ruby', open: '[', close: ']', raw: '',
                    start: base.start, end: base.end, time: cue.seconds, escape: false };
                else append('[');
            } else if (!literal && character === '(') {
                flushWord(); ensureLine(cue.seconds);
                const base = xfBaseRun(line, 'paren');
                if (base) reading = { kind: 'paren', open: '(', close: ')', raw: '',
                    start: base.start, end: base.end, time: cue.seconds, escape: false };
                else append('(');
            } else if (character === '^') append(' ');
            else if (character === '>') append(line?.text ? ' ' : '    ');
            else if (character === '/' || character === '%') { flushWord(); finish(); }
            else if (character === '<') { flushWord(); clear(cue.seconds); }
            else if (character === '\t') append(line?.text ? ' ' : '    ');
            else if (character === '\r') { flushWord(); finish(); }
            else if (character === '\n') { flushWord(); clear(cue.seconds); }
            else append(character);
        }
        flushWord();
    }
    if (reading) abandonReading();
    finish();
    if (lines.length && duration > lines.at(-1).time) lines.push({ time: duration, text: '', paragraph });
    return paragraph;
}

/** Convert score syllables into the existing Lyrics line/word display contract. */
export function getMidiLyricsData(timeline, { part = '', verse = '' } = {}) {
    const lyrics = timeline?.lyrics;
    if (!lyrics?.cues?.length) return null;
    let selections = dataCache.get(lyrics);
    if (!selections) dataCache.set(lyrics, selections = new Map());
    const key = JSON.stringify([part, verse]);
    if (selections.has(key)) return selections.get(key);
    let cues = lyrics.cues;
    if (lyrics.source !== 'wrd') {
        part ||= cues[0].part;
        cues = cues.filter(cue => cue.part === part);
        verse ||= cues[0]?.verse;
        cues = cues.filter(cue => cue.verse === verse);
    }
    const lines = [];
    const midiText = ['midi', 'kar', 'xf'].includes(lyrics.source);
    const karControls = lyrics.source === 'kar' || lyrics.karControls === true;
    let paragraph = 0;
    if (lyrics.source === 'wrd') {
        for (const cue of cues) lines.push({ time: cue.seconds, text: cue.text });
    } else if (lyrics.source === 'xf' && cues.some(cue => cue.xf)) {
        paragraph = buildXfLines(cues, timeline.duration, lines);
    } else {
        let line = null, previous = null;
        const finish = () => { if (line) lines.push(line); line = null; previous = null; };
        for (const cue of cues) {
            if (!cue.text && cue.extend) {
                if (cue.endLine || cue.endParagraph) finish();
                continue;
            }
            if (line && (cue.breakBefore || cue.seconds - (previous?.endSeconds ?? cue.seconds) > 1 || line.text.length >= 80)) finish();
            if (midiText) {
                const clear = () => {
                    finish();
                    lines.push({ time: cue.seconds, text: '', paragraph: ++paragraph });
                };
                const text = cue.text;
                // MIDI CR starts a line; LF starts a paragraph. CRLF is one line break.
                for (const piece of text.split(/(\r\n|\r|\n)/)) {
                    if (piece === '\n') clear();
                    else if (piece === '\r' || piece === '\r\n') finish();
                    else if (piece) {
                        let value = piece;
                        if (karControls && (value.startsWith('/') || value.startsWith('\\'))) {
                            if (value[0] === '\\') clear(); else finish();
                            value = value.slice(1);
                        }
                        if (value) {
                            line ??= { time: cue.seconds, text: '', words: [], paragraph };
                            line.text += value; line.words.push({ time: cue.seconds, text: value });
                        }
                    }
                }
            } else if (cue.text) {
                line ??= { time: cue.seconds, text: '', words: [] };
                const cjkBoundary = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(line.text) ||
                    /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(cue.text);
                const join = line.text && !cjkBoundary && !['begin', 'middle'].includes(previous?.syllabic) ? ' ' : '';
                const word = join + cue.text;
                line.text += word; line.words.push({ time: cue.seconds, text: word });
            }
            previous = cue;
            if (cue.endLine || cue.endParagraph) finish();
        }
        finish();
        if (lines.length && timeline.duration > lines.at(-1).time) lines.push({ time: timeline.duration, text: '',
            ...(midiText ? { paragraph } : {}) });
    }
    const data = lines.length ? { synced: true, screen: lyrics.source === 'wrd', lines } : null;
    if (data && midiText && paragraph) {
        // Keep paragraph bounds outside the render loop, including timed empty clears.
        data.paragraphs = [];
        for (let index = 0; index < lines.length; index++) {
            const number = lines[index].paragraph;
            data.paragraphs[number] ??= { start: index, end: index };
            data.paragraphs[number].end = index;
        }
    }
    selections.set(key, data);
    return data;
}
