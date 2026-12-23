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

const XF_READING_CHARACTER = /[\p{Script=Hiragana}\p{Script=Katakana}ーｰﾞﾟA-Za-z0-9 '’・.-]/u;
const XF_WORD_CHARACTER = /[\p{L}\p{N}\p{M}'’]/u;

function xfBaseClass(character) {
    // Small ヵ and ヶ act as kanji in counters such as "一ヶ月".
    if (/[\p{Script=Han}ヵヶ]/u.test(character)) return 'han';
    if (/\p{Script=Hiragana}/u.test(character)) return 'hira';
    if (/\p{Script=Katakana}/u.test(character) || character === 'ー') return 'kata';
    if (/[\p{Script=Latin}0-9'’]/u.test(character)) return 'latin';
    return '';
}

// Readings cover the contiguous run of the same script immediately before the
// marker. Explicit ruby after hiragana or another script covers the whole word,
// as in "行く[いく]". Text before `floor` or under an earlier annotation is not
// available: "(phrase)" after a reading is ordinary lyric text.
function xfBaseRun(line, mode, floor = 0) {
    const text = line?.text;
    if (!text) return null;
    const limit = Math.max(floor, line.ruby?.at(-1)?.end ?? 0);
    let index = text.length, count = 0, group;
    while (index > limit) {
        let start = index - 1;
        const code = text.charCodeAt(start);
        if (code >= 0xdc00 && code <= 0xdfff && start > limit) start--;
        const character = text.slice(start, index);
        const current = xfBaseClass(character);
        group ??= current;
        if (mode === 'paren' && group !== 'han' && group !== 'latin') return null;
        const wholeWord = !group || group === 'hira';
        if (wholeWord ? !XF_WORD_CHARACTER.test(character) : current !== group) break;
        index = start;
        count++;
    }
    if (!count || (mode === 'paren' && count > 2)) return null;
    return { start: index, end: text.length };
}

// Returns the annotation that starts after the marker at texts[event][index],
// with the position of its closing bracket, or null when the bracket belongs to
// the lyric text: it is unclosed, holds a display control, or is not a reading.
function readXfAnnotation(texts, event, index, mode) {
    const close = mode === 'ruby' ? ']' : ')';
    let text = '', escaped = false;
    for (index++; event < texts.length; event++, index = 0) {
        for (; index < texts[event].length; index++) {
            const character = texts[event][index];
            if (escaped) {
                if (character === 'r' || character === 'n') return null;
                text += character === 't' ? ' ' : character;
                escaped = false;
            } else if (character === '\\') escaped = true;
            else if (character === close) return text.trim() ? { text, event, index } : null;
            else if (mode === 'ruby' ? /[[\t\r\n/%<]/.test(character) : !XF_READING_CHARACTER.test(character)) return null;
            else text += character;
        }
    }
    return null;
}

// XF lyrics are a timed stream of syllables with display controls. Reading
// "(...)" and ruby "[...]" may span events, so they are resolved here rather
// than in the parser, keeping the raw cues available for other consumers.
function buildXfLines(cues, duration, lines) {
    const texts = cues.map(cue => parseXfSongTags(cue.text ?? '').text);
    let paragraph = 0, line = null, singer = '', annotation = null, escaped = false, eventStart = 0;
    const finish = () => {
        if (line) lines.push(line);
        line = null;
        eventStart = 0;
    };
    const clear = time => { finish(); lines.push({ time, text: '', paragraph: ++paragraph }); };
    const ensureLine = time => line ??= { time, text: '', words: [], paragraph, ...(singer ? { singer } : {}) };
    for (const [event, cue] of cues.entries()) {
        if (cue.singer && cue.singer !== singer) {
            if (line && !line.text) line.singer = cue.singer;
            singer = cue.singer;
        }
        eventStart = line?.text.length ?? 0;
        let word = '';
        const flushWord = () => {
            if (!word) return;
            line.words.push({ time: cue.seconds, text: word });
            word = '';
        };
        const append = value => {
            ensureLine(cue.seconds);
            line.text += value;
            word += value;
        };
        const text = texts[event];
        const literal = singer === 'w' || singer === 'x';
        for (let index = 0; index < text.length; index++) {
            if (annotation) {
                // Skip the annotation, which may close in a later event.
                if (event < annotation.event) break;
                index = annotation.index;
                annotation = null;
                continue;
            }
            const character = text[index];
            if (escaped) {
                escaped = false;
                if (character === 'r') { flushWord(); finish(); }
                else if (character === 'n') { flushWord(); clear(cue.seconds); }
                else if (character === 't') append(line?.text ? ' ' : '    ');
                else append(character);
                continue;
            }
            if (character === '\\') { escaped = true; continue; }
            if (character === '[' || (!literal && character === '(')) {
                flushWord();
                const mode = character === '[' ? 'ruby' : 'paren';
                // Ruby stays within its event unless the event starts with the marker.
                const base = xfBaseRun(line, mode, mode === 'ruby' && line?.text.length > eventStart ? eventStart : 0);
                annotation = base && readXfAnnotation(texts, event, index, mode);
                if (annotation) (line.ruby ??= []).push({ ...base, text: annotation.text });
                else append(character);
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
