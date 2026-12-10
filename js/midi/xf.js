// Yamaha XF stores karaoke lyrics and song information in extra SMF chunks,
// or inline in ordinary lyric events. Lyrics embed reading/ruby marks and
// character-set tags, so the parser and display timeline share these helpers.

export const XF_ENCODINGS = Object.freeze({
    LATIN: 'windows-1252',
    JP: 'shift_jis',
    KR: 'euc-kr',
    HZ: 'gb18030',
    B5: 'big5',
    CY: 'koi8-r',
    VN: 'windows-1258',
    L1: 'windows-1252'
});

const XF_HEADER_FIELDS = Object.freeze({
    XFhd: ['date', 'country', 'category', 'beat', 'instrument', 'vocalType', 'composer', 'lyricist',
        'arranger', 'performer', 'programmer', 'keyword'],
    XFln: ['language', 'songName', 'composer', 'lyricist', 'arranger', 'performer', 'programmer']
});

export function xfEncoding(language) {
    return XF_ENCODINGS[String(language || '').trim().toUpperCase()] ?? null;
}

/** Decode XF text with the language tag from its header, falling back to UTF-8. */
export function decodeXfText(bytes, language) {
    const encoding = xfEncoding(language);
    if (encoding) {
        try { return new TextDecoder(encoding).decode(bytes).replaceAll('\0', ''); }
        catch { /* Unknown TextDecoder label: let the caller's detector decide. */ }
    }
    return new TextDecoder().decode(bytes).replaceAll('\0', '');
}

/** Remove XF reading/ruby and display controls for a one-line metadata label. */
export function xfPlainText(value) {
    let text = '', escaped = false, closing = '';
    for (const character of String(value ?? '')) {
        if (escaped) {
            if (!closing) text += character;
            escaped = false;
            continue;
        }
        if (character === '\\') { escaped = true; continue; }
        if (closing) {
            if (character === closing) closing = '';
            continue;
        }
        if (character === '[') { closing = ']'; continue; }
        if (character === '(') { closing = ')'; continue; }
        if (character === '^' || character === '>' || character === '%') { text += ' '; continue; }
        if (character === '<') continue;
        text += character;
    }
    return text.replace(/\s+/g, ' ').trim();
}

/** Parse one XFhd/XFln text event. Unknown or truncated headers return null. */
export function parseXfHeader(text) {
    const [id, ...values] = String(text ?? '').split(':', 13);
    const fields = XF_HEADER_FIELDS[id];
    if (!fields) return null;
    const header = { id };
    fields.forEach((field, index) => { header[field] = xfPlainText(values[index]); });
    return header;
}

/** Parse the $Lyrc cue that declares melody channels, display offset and encoding. */
export function parseXfLyricsHeader(text) {
    if (!String(text ?? '').startsWith('$Lyrc:')) return null;
    const [, channels = '', offset = '', language = ''] = String(text).split(':', 4);
    return {
        channels: channels.split(',').map(value => Number.parseInt(value, 10)).filter(Number.isFinite),
        offset: Number.parseInt(offset, 10) || 0,
        language: language.trim().toUpperCase()
    };
}

/**
 * Read the leading "{@language}" and "{#song info}" tags of one lyric event.
 * The language tag is ASCII, so it can be consumed before the rest is decoded;
 * song info values keep their encoding and are stripped after decoding.
 */
export function parseXfLyricTag(bytes, language = '') {
    let offset = 0, current = language, tagged = false;
    while (offset + 1 < bytes.length && bytes[offset] === 0x7b) {
        const close = bytes.indexOf(0x7d, offset + 1);
        if (close < 0) break;
        let tag = '', ascii = true;
        for (let index = offset + 1; index < close; index++) {
            if (bytes[index] >= 0x80) { ascii = false; break; }
            tag += String.fromCharCode(bytes[index]);
        }
        if (!ascii) {
            if (bytes[offset + 1] === 0x23) tagged = true;
            break;
        }
        if (tag.startsWith('@')) {
            current = tag.slice(1).trim().toUpperCase();
            tagged = true;
            offset = close + 1;
            continue;
        }
        if (tag.startsWith('#')) tagged = true;
        break;
    }
    return { language: current, offset, tagged };
}

/** Strip leading song information tags and return them as lowercase keys. */
export function parseXfSongTags(value) {
    let text = String(value ?? ''), changed = true;
    const info = {};
    while (changed) {
        changed = false;
        const item = /^\{#(?:([^=}]*)=([^}]*))?\}/.exec(text);
        if (item) {
            if (item[1] !== undefined) info[item[1].trim().toLowerCase()] = item[2].trim();
            text = text.slice(item[0].length);
            changed = true;
            continue;
        }
        const language = /^\{@([A-Za-z0-9]+)\}/.exec(text);
        if (language) { text = text.slice(language[0].length); changed = true; }
    }
    return { text, info };
}
