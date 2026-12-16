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

const lastCharacterLength = value => {
    const code = value.charCodeAt(value.length - 1);
    return code >= 0xdc00 && code <= 0xdfff && value.length > 1 ? 2 : 1;
};

// XF lyrics are a timed stream of syllables with display controls. Reading
// "(...)" and ruby "[...]" may span events, so they are resolved here rather
// than in the parser, keeping the raw cues available for other consumers.
function buildXfLines(cues, duration, lines) {
    let paragraph = 0, line = null, singer = '', targetStart = 0, eventStart = 0, ruby = null, escaped = false;
    const finish = () => {
        if (line) lines.push(line);
        line = null; targetStart = 0; eventStart = 0; ruby = null;
    };
    const clear = time => { finish(); lines.push({ time, text: '', paragraph: ++paragraph }); };
    const ensureLine = time => line ??= { time, text: '', words: [], paragraph, ...(singer ? { singer } : {}) };
    for (const cue of cues) {
        if (cue.singer && cue.singer !== singer) {
            if (line && !line.text) line.singer = cue.singer;
            singer = cue.singer;
        }
        // "[...]" covers the base text immediately before it. When a cue starts
        // with "[", the base run began in an earlier cue, so keep targetStart.
        if (!ruby) eventStart = line?.text.length ?? 0;
        let word = '', wordTime = cue.seconds;
        const flushWord = () => {
            if (!word) return;
            ensureLine(wordTime);
            line.words.push({ time: wordTime, text: word });
            word = '';
        };
        const append = value => {
            ensureLine(cue.seconds);
            line.text += value;
            word += value;
        };
        const text = parseXfSongTags(cue.text ?? '').text;
        const literal = singer === 'w' || singer === 'x';
        for (let index = 0; index < text.length; index++) {
            const character = text[index];
            if (escaped) {
                escaped = false;
                if (character === 'r') { flushWord(); finish(); }
                else if (character === 'n') { flushWord(); clear(cue.seconds); }
                else if (ruby) ruby.text += character === 't' ? ' ' : character;
                else if (character === 't') append(line?.text ? ' ' : '    ');
                else append(character);
                continue;
            }
            if (character === '\\') { escaped = true; continue; }
            if (ruby) {
                if (character === ruby.close) {
                    if (ruby.text && ruby.start < line.text.length) {
                        (line.ruby ??= []).push({ start: ruby.start, end: line.text.length, text: ruby.text });
                    }
                    ruby = null;
                    targetStart = line.text.length;
                    eventStart = line.text.length;
                } else ruby.text += character;
                continue;
            }
            if (character === '[') {
                flushWord(); ensureLine(cue.seconds);
                const start = line.text.length > eventStart ? eventStart : targetStart;
                ruby = { start, close: ']', text: '' };
            } else if (!literal && character === '(') {
                flushWord(); ensureLine(cue.seconds);
                ruby = { start: Math.max(0, line.text.length - lastCharacterLength(line.text)), close: ')', text: '' };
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
