import { decodeLegacyMetadataBytes, detectLegacyMetadataEncoding } from '../library/metadata/text-encoding.js';
import { quarterToSeconds } from './lyrics-timeline.js';
import { recognizeMidiSystemReset, recognizeMidiDrumMode } from './system-reset.js';
import { decodeXfText, parseXfHeader, parseXfLyricTag, parseXfLyricsHeader, parseXfSongTags, xfEncoding, xfPlainText } from './xf.js';

export const SMF_MAX_BYTES = 32 * 1024 * 1024;
export const SMF_MAX_EVENTS = 250000;
const MAX_TICKS = 0xffffffff;
const MAX_SECONDS = 24 * 60 * 60;

export function scoreFileExtension(value) {
    const name = typeof value === 'string' ? value : value?.name ?? value?.fileName ?? value?.path ?? '';
    const extension = path => /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase();
    const path = name.split(/[?#]/, 1)[0];
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(name)) return extension(path);
    return extension(name) ?? extension(path);
}

export function isMidiFile(value) {
    return ['mid', 'midi', 'kar'].includes(scoreFileExtension(value));
}

function fail(code, message) {
    const error = new Error(message);
    error.code = code;
    throw error;
}

function decodeLyric(bytes, hints, encoding = null) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replaceAll('\0', ''); }
    catch {
        if (encoding) return new TextDecoder(encoding).decode(bytes).replaceAll('\0', '');
        // Metadata decoding trims titles; lyric spaces and line breaks carry meaning.
        const whitespace = byte => byte === 9 || byte === 10 || byte === 13 || byte === 32;
        let start = 0, end = bytes.length;
        while (start < end && whitespace(bytes[start])) start++;
        while (end > start && whitespace(bytes[end - 1])) end--;
        const ascii = new TextDecoder();
        return ascii.decode(bytes.subarray(0, start)) + decodeLegacyMetadataBytes(bytes.subarray(start, end), hints).replaceAll('\0', '') + ascii.decode(bytes.subarray(end));
    }
}

function decodeXfLyric(bytes, language, hints) {
    const encoding = xfEncoding(language);
    if (encoding) {
        try { return new TextDecoder(encoding, { fatal: true }).decode(bytes).replaceAll('\0', ''); }
        catch { /* Fall through to the shared lyric detector. */ }
    }
    return decodeLyric(bytes, hints);
}

function decodeMetadata(bytes, hints, encoding = null) {
    if (encoding && encoding !== 'utf-8') {
        try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
        catch {
            try { return new TextDecoder(encoding, { fatal: true }).decode(bytes).replaceAll('\0', '').trim(); }
            catch { /* A differently encoded field still uses its own metadata detection. */ }
        }
    }
    return decodeLegacyMetadataBytes(bytes, hints).replaceAll('\0', '').trim();
}

/** Parse one bounded SMF sequence. Channel events retain their original same-tick order. */
export function parseSmf(input, { fileName = '', fallbackTitle, languageHints = null } = {}) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.byteLength > SMF_MAX_BYTES) fail('midi-too-large', 'This MIDI file is too large to open.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let position = 0;
    const requireBytes = (count, end = bytes.length) => {
        if (count < 0 || position + count > end) fail('midi-corrupt', 'This MIDI file is incomplete or damaged.');
    };
    const tag = () => {
        requireBytes(4);
        const text = String.fromCharCode(...bytes.subarray(position, position + 4));
        position += 4;
        return text;
    };
    const u16 = () => { requireBytes(2); const value = view.getUint16(position); position += 2; return value; };
    const u32 = () => { requireBytes(4); const value = view.getUint32(position); position += 4; return value; };
    const vlq = end => {
        let value = 0;
        for (let count = 0; count < 4; count++) {
            requireBytes(1, end);
            const byte = bytes[position++];
            value = value * 128 + (byte & 127);
            if (!(byte & 128)) return value;
        }
        fail('midi-corrupt', 'This MIDI file contains an invalid event length.');
    };
    const header = tag();
    if (header !== 'MThd') {
        if (header === 'RIFF') fail('midi-unsupported', 'Open a standard .mid file instead of an RMID file.');
        fail('midi-corrupt', 'This file is not a standard MIDI file.');
    }
    const headerSize = u32();
    if (headerSize < 6) fail('midi-corrupt', 'This MIDI file has a damaged header.');
    requireBytes(headerSize);
    const headerEnd = position + headerSize;
    const format = u16(), trackCount = u16(), division = u16();
    if (format > 1) fail('midi-unsupported', 'This MIDI format is not supported. Use a format 0 or format 1 MIDI file.');
    if (!trackCount || trackCount > 4096 || (format === 0 && trackCount !== 1)) {
        fail('midi-corrupt', 'This MIDI file has an invalid track count.');
    }
    let secondsPerTick = null;
    if (division & 0x8000) {
        const frameCode = (division >> 8) - 256;
        const framesPerSecond = frameCode === -29 ? 30000 / 1001 : -frameCode;
        const ticksPerFrame = division & 255;
        if (![-24, -25, -29, -30].includes(frameCode) || !ticksPerFrame) {
            fail('midi-corrupt', 'This MIDI file has an invalid timing value.');
        }
        secondsPerTick = 1 / (framesPerSecond * ticksPerFrame);
    } else if (!division) fail('midi-corrupt', 'This MIDI file has an invalid timing value.');
    position = headerEnd;
    const allEvents = [];
    const lyricByteGroups = new Map();
    const rawSysex = new Map();
    const lyricHints = { ...(typeof languageHints === 'string' ? { language: languageHints } : languageHints),
        referenceTexts: [...(Array.isArray(languageHints?.referenceTexts) ? languageHints.referenceTexts : []), fileName] };
    const textFragments = [];
    const names = [];
    const xfHeaderBytes = [], xfLyricEvents = [], xfCueEvents = [];
    const inlineLyricTracks = new Set(), xfTrackHeaders = new Map();
    const xfTracks = new Set();
    const xfTagInfo = {};
    let firstXfChunkHeader = null;
    let eventCount = 0, xfEventCount = 0, durationTicks = 0, tracksRead = 0, xfOrder = 0, xfInlineLanguage = '';
    const readXfEvents = end => {
        const events = [];
        let tick = 0;
        while (position < end) {
            tick += vlq(end);
            if (tick > MAX_TICKS || ++xfEventCount > SMF_MAX_EVENTS) {
                fail('midi-too-large', 'This MIDI file contains too many events or is too long.');
            }
            requireBytes(1, end);
            if (bytes[position] !== 0xff) fail('midi-corrupt', 'This MIDI file contains an invalid XF event.');
            position++;
            requireBytes(1, end);
            const meta = bytes[position++], length = vlq(end);
            requireBytes(length, end);
            const data = bytes.subarray(position, position + length);
            position += length;
            events.push({ tick, meta, data });
            if (meta === 0x2f) break;
        }
        return events;
    };
    while (position + 8 <= bytes.length) {
        let chunk, size, end;
        try {
            chunk = tag(); size = u32();
            requireBytes(size);
            end = position + size;
        } catch (error) {
            // Real files sometimes carry padding or junk after the declared
            // tracks. Once every declared track is present, stop quietly.
            if (tracksRead >= trackCount) break;
            throw error;
        }
        if (chunk === 'XFIH' || chunk === 'XFKM') {
            // Optional XF chunks have their own event budget and leave playback timing to MTrk.
            let events = [];
            try {
                if (xfEventCount < SMF_MAX_EVENTS) events = readXfEvents(end);
            } catch (error) { /* Ignore the unreadable chunk and keep parsing. */ }
            const stream = { header: null, language: null };
            for (const event of events) {
                if (!event.data.length) continue;
                if (chunk === 'XFIH') {
                    if (event.meta === 1) xfHeaderBytes.push({ data: event.data, priority: 2 });
                } else if (event.meta === 5) xfLyricEvents.push({ ...event, order: xfOrder++, stream });
                else if (event.meta === 7) {
                    const text = decodeXfText(event.data, 'L1');
                    stream.header ??= parseXfLyricsHeader(text.trim());
                    firstXfChunkHeader ??= stream.header;
                    xfCueEvents.push({ tick: event.tick, order: xfOrder++, byteLength: event.data.length, text });
                }
            }
            position = end;
            continue;
        }
        if (chunk !== 'MTrk') {
            position = end;
            continue;
        }
        if (tracksRead >= trackCount) break;
        const track = tracksRead++;
        let tick = 0, runningStatus = 0, order = 0, ended = false;
        while (position < end) {
            tick += vlq(end);
            if (tick > MAX_TICKS || ++eventCount > SMF_MAX_EVENTS) {
                fail('midi-too-large', 'This MIDI file contains too many events or is too long.');
            }
            requireBytes(1, end);
            let status = bytes[position];
            if (status < 128) {
                if (!runningStatus) fail('midi-corrupt', 'This MIDI file contains an invalid event.');
                status = runningStatus;
            } else position++;
            const base = { tick, track, order: order++ };
            if (status < 0xf0) {
                runningStatus = status;
                const count = (status & 0xe0) === 0xc0 ? 1 : 2;
                requireBytes(count, end);
                const data1 = bytes[position++], data2 = count === 2 ? bytes[position++] : 0;
                if (data1 > 127 || data2 > 127) fail('midi-corrupt', 'This MIDI file contains an invalid event.');
                allEvents.push({ ...base, type: 'midi', status, data1, data2 });
            } else if (status === 0xff) {
                runningStatus = 0;
                requireBytes(1, end);
                const meta = bytes[position++], length = vlq(end);
                requireBytes(length, end);
                if (meta === 1 && length >= 5) {
                    const prefix = String.fromCharCode(...bytes.subarray(position, position + 5));
                    if (prefix === 'XFhd:' || prefix === 'XFln:') {
                        xfHeaderBytes.push({ data: bytes.subarray(position, position + length), priority: 1, track });
                    }
                }
                if (meta === 0x2f) {
                    if (length !== 0) fail('midi-corrupt', 'This MIDI file contains an invalid track ending.');
                    ended = true;
                } else if (meta === 0x51) {
                    if (length !== 3) fail('midi-corrupt', 'This MIDI file contains an invalid tempo.');
                    const microsecondsPerQuarter = bytes[position] * 65536 + bytes[position + 1] * 256 + bytes[position + 2];
                    if (!microsecondsPerQuarter) fail('midi-corrupt', 'This MIDI file contains an invalid tempo.');
                    allEvents.push({ ...base, type: 'tempo', microsecondsPerQuarter });
                } else if (meta === 0x58) {
                    if (length < 4 || !bytes[position] || bytes[position + 1] > 7) fail('midi-corrupt', 'This MIDI file contains an invalid time signature.');
                    allEvents.push({ ...base, type: 'timeSignature', numerator: bytes[position], denominator: 2 ** bytes[position + 1] });
                } else if (meta === 3 && length && length <= 4096) {
                    names.push({ track, bytes: bytes.subarray(position, position + length) });
                } else if (meta === 5 && length) {
                    inlineLyricTracks.add(track);
                    allEvents.push({ ...base, type: 'lyric', part: String(track), verse: '1' });
                } else if (meta === 7 && length) {
                    const text = decodeXfText(bytes.subarray(position, position + length), 'L1').trim();
                    const header = parseXfLyricsHeader(text);
                    if (header) {
                        xfTracks.add(track);
                        if (!xfTrackHeaders.has(track)) xfTrackHeaders.set(track, header);
                    }
                }
                if (meta !== 0x51 && meta !== 0x58 && !(meta === 5 && length)) {
                    allEvents.push({ ...base, type: 'meta', meta, byteLength: length,
                        dataPreview: [...bytes.subarray(position, position + Math.min(length, 16))],
                        ...(meta >= 1 && meta <= 9 ? { text: (meta === 1 ? decodeLyric : decodeMetadata)(
                            bytes.subarray(position, position + (meta === 1 ? length : Math.min(length, 256))),
                            lyricHints).replaceAll('\0', '') } : {}) });
                }
                if (meta >= 1 && meta <= 9 && length) {
                    textFragments.push({ event: allEvents.at(-1), bytes: bytes.subarray(position, position + length) });
                }
                if ((meta === 1 || meta === 5) && length) {
                    if (!lyricByteGroups.has(track)) lyricByteGroups.set(track, []);
                    lyricByteGroups.get(track).push({ event: allEvents.at(-1), bytes: bytes.subarray(position, position + length) });
                }
                position += length;
                if (ended) break;
            } else if (status === 0xf0 || status === 0xf7) {
                runningStatus = 0;
                const length = vlq(end);
                requireBytes(length, end);
                let systemReset = null, drumMode = null;
                if (length <= 11) {
                    const payload = bytes.subarray(position, position + length);
                    const packet = status === 0xf0 ? Uint8Array.of(0xf0, ...payload) : payload;
                    systemReset = recognizeMidiSystemReset(packet);
                    drumMode = recognizeMidiDrumMode(packet);
                }
                allEvents.push({ ...base, type: 'sysex', status, byteLength: length,
                    dataPreview: [...bytes.subarray(position, position + Math.min(length, 16))],
                    ...(systemReset ? { systemReset } : {}), ...(drumMode ? { drumMode } : {}) });
                // Keep complete F0...F7 packets for external MIDI output; escapes and split packets are not sendable.
                const payload = bytes.subarray(position, position + length);
                if (status === 0xf0 && payload.at(-1) === 0xf7 && payload.subarray(0, -1).every(byte => byte < 128)) {
                    const data = new Uint8Array(length + 1);
                    data[0] = 0xf0; data.set(payload, 1);
                    rawSysex.set(allEvents.at(-1), data);
                }
                position += length;
            } else fail('midi-corrupt', 'This MIDI file contains an invalid event.');
        }
        if (!ended) fail('midi-corrupt', 'This MIDI file is missing a track ending.');
        durationTicks = Math.max(durationTicks, tick);
        position = end;
    }
    if (tracksRead !== trackCount) fail('midi-corrupt', 'This MIDI file is missing a track.');
    const xfHeaders = [];
    const seenXfHeaders = new Set();
    xfHeaderBytes.sort((a, b) => b.priority - a.priority);
    for (const { data, track } of xfHeaderBytes) {
        const prefix = String.fromCharCode(...data.subarray(0, Math.min(data.length, 32)));
        const language = /^XFln:([^:]*):/.exec(prefix)?.[1] ?? (prefix.startsWith('XFhd:') ? 'L1' : null);
        const header = parseXfHeader(decodeXfText(data, language));
        if (!header) continue;
        if (track !== undefined) xfTracks.add(track);
        const key = JSON.stringify(header);
        if (seenXfHeaders.has(key)) continue;
        seenXfHeaders.add(key);
        xfHeaders.push(header);
    }
    const singleInlineLyricTrack = inlineLyricTracks.size === 1
        ? inlineLyricTracks.values().next().value : undefined;
    let globalXfLyricsHeader = null;
    // A header outside the lyric tracks can supply the default for a stream with no declaration.
    for (const [track, header] of xfTrackHeaders) {
        if (!inlineLyricTracks.has(track)) {
            globalXfLyricsHeader = header;
            break;
        }
    }
    if (singleInlineLyricTrack !== undefined) {
        globalXfLyricsHeader ??= xfTrackHeaders.get(singleInlineLyricTrack)
            ?? (!xfLyricEvents.length ? firstXfChunkHeader : null);
    }
    const xfLyricsHeader = xfTrackHeaders.values().next().value ?? firstXfChunkHeader;
    const xf = xfHeaders.length ? {
        common: xfHeaders.find(header => header.id === 'XFhd') ?? null,
        languages: xfHeaders.filter(header => header.id === 'XFln')
    } : null;
    const xfLanguage = xfLyricsHeader?.language || xf?.languages[0]?.language || '';
    // Collect track declarations first so a $Lyrc cue applies to the entire stream.
    for (const [track, fragments] of lyricByteGroups) {
        const header = xfTrackHeaders.get(track) ?? (track === singleInlineLyricTrack ? globalXfLyricsHeader : null);
        let language = header?.language || '';
        for (const { event, bytes: raw } of fragments) {
            if (event.type !== 'lyric') continue;
            const tag = parseXfLyricTag(raw, language);
            language = tag.language;
            if (language) xfInlineLanguage = language;
            const parsed = parseXfSongTags(decodeXfLyric(raw.subarray(tag.offset), language, lyricHints));
            const hasInfo = Object.keys(parsed.info).length > 0;
            if (tag.tagged || hasInfo) xfTracks.add(track);
            if (hasInfo) Object.assign(xfTagInfo, parsed.info);
            event.text = parsed.text;
            if (tag.tagged || hasInfo || language) event.xfTagged = true;
        }
    }
    const isXf = !!xf || !!xfLyricsHeader || xfLyricEvents.length > 0 || xfTracks.size > 0;
    const xfChunkFallbackLanguage = xfLanguage || xfInlineLanguage;
    let xfChunkDisplayLanguage = '';
    const xfChunkOffsets = new Map();
    for (const event of xfLyricEvents) {
        const { stream } = event;
        const defaultLanguage = stream.header?.language || xfChunkFallbackLanguage;
        const language = stream.language ?? defaultLanguage;
        const tag = parseXfLyricTag(event.data, language);
        stream.language = tag.language || language;
        const parsed = parseXfSongTags(decodeXfLyric(event.data.subarray(tag.offset), stream.language, lyricHints));
        if (!xfChunkDisplayLanguage && /\S/.test(parsed.text)) {
            xfChunkDisplayLanguage = defaultLanguage || stream.language;
        }
        Object.assign(xfTagInfo, parsed.info);
        const lyric = { tick: event.tick, track: trackCount, order: event.order, type: 'lyric', xfChunk: true,
            text: parsed.text, part: 'xf', verse: '1' };
        if (stream.header) xfChunkOffsets.set(lyric, stream.header.offset);
        allEvents.push(lyric);
    }
    for (const event of xfCueEvents) {
        allEvents.push({ tick: event.tick, track: trackCount, order: event.order, type: 'meta', meta: 7,
            xfCue: true, byteLength: event.byteLength, text: event.text });
    }
    // Names can contain only full-width Latin letters, or a single character.
    // Use the other text fields as evidence before decoding these short names.
    const metadataBytes = textFragments.filter(fragment => fragment.bytes.some(byte => byte >= 128))
        .filter(fragment => {
            try { new TextDecoder('utf-8', { fatal: true }).decode(fragment.bytes); return false; }
            catch { return true; }
        })
        .map(fragment => fragment.bytes.filter(byte => byte !== 0));
    const textStream = new Uint8Array(metadataBytes.reduce((size, fragment) => size + fragment.length, 0));
    let textOffset = 0;
    for (const fragment of metadataBytes) { textStream.set(fragment, textOffset); textOffset += fragment.length; }
    const metadataEncoding = detectLegacyMetadataEncoding(textStream, lyricHints);
    for (const fragment of textFragments) {
        if (fragment.event.meta >= 2 && !fragment.event.xfTagged) {
            fragment.event.text = decodeMetadata(fragment.bytes.subarray(0, 256), lyricHints, metadataEncoding);
        }
    }
    for (const name of names) name.title = decodeMetadata(name.bytes, lyricHints, metadataEncoding);
    for (const fragments of lyricByteGroups.values()) {
        // XF lyric events use their declared encoding; re-decoding them
        // from a detected stream would strip that encoding again.
        const decodable = fragments.filter(fragment => !fragment.event.xfTagged);
        // A single syllable is often too short to identify a legacy character set.
        const nonAscii = decodable.filter(fragment => fragment.bytes.some(byte => byte >= 128));
        if (!nonAscii.length) continue;
        const stream = new Uint8Array(nonAscii.reduce((size, fragment) => size + fragment.bytes.length, 0));
        let offset = 0;
        for (const fragment of nonAscii) { stream.set(fragment.bytes, offset); offset += fragment.bytes.length; }
        const encoding = detectLegacyMetadataEncoding(stream, lyricHints) ?? metadataEncoding;
        if (encoding && encoding !== 'utf-8') {
            for (const fragment of decodable) fragment.event.text = decodeLyric(fragment.bytes, lyricHints, encoding);
        }
    }
    allEvents.sort((a, b) => a.tick - b.tick || a.track - b.track || a.order - b.order);
    if (isXf) {
        // A file-level header is enough when there is only one inline lyric track.
        if (!xfLyricEvents.length && singleInlineLyricTrack !== undefined) xfTracks.add(singleInlineLyricTrack);
        const singers = new Map();
        for (const event of allEvents) {
            if (event.track !== trackCount && !xfTracks.has(event.track)) continue;
            const cue = event.xfCue ? event.text
                : event.type === 'meta' && event.meta === 7 ? event.text : '';
            if (cue !== '') {
                const match = /^&([a-z])/.exec(cue.trim());
                if (match) singers.set(event.track, match[1]);
            } else if (event.type === 'lyric') {
                event.xf = true;
                event.singer = singers.get(event.track) ?? '';
            }
        }
    }
    const tempoMap = [{ tick: 0, seconds: 0, quarter: 0, microsecondsPerQuarter: 500000 }];
    const timeSignatures = [{ tick: 0, seconds: 0, quarter: 0, numerator: 4, denominator: 4 }];
    let originTick = 0, originSeconds = 0, originQuarter = 0, tempo = 500000;
    const events = [], lyricCues = [], sysex = [];
    for (const event of allEvents) {
        event.seconds = secondsPerTick === null
            ? originSeconds + (event.tick - originTick) * tempo / (division * 1000000)
            : event.tick * secondsPerTick;
        event.quarter = secondsPerTick === null ? event.tick / division
            : originQuarter + (event.seconds - originSeconds) * 1000000 / tempo;
        if (event.type === 'tempo') {
            originTick = event.tick; originSeconds = event.seconds; originQuarter = event.quarter; tempo = event.microsecondsPerQuarter;
            tempoMap.push(event);
        } else if (event.type === 'timeSignature') timeSignatures.push(event);
        else if (event.type === 'lyric') lyricCues.push(event);
        else if (event.type === 'midi') events.push(event);
        if (rawSysex.has(event)) sysex.push({ tick: event.tick, track: event.track, order: event.order,
            seconds: event.seconds, data: rawSysex.get(event) });
        if (event.systemReset || event.drumMode) events.push({ tick: event.tick, track: event.track, order: event.order,
            type: 'midi', status: 0, data1: event.drumMode?.channel ?? 0, data2: event.drumMode?.mode ?? 0,
            ...(event.systemReset ? { systemReset: event.systemReset } : { drumMode: event.drumMode }),
            seconds: event.seconds, quarter: event.quarter });
    }
    const duration = secondsPerTick === null
        ? originSeconds + (durationTicks - originTick) * tempo / (division * 1000000)
        : durationTicks * secondsPerTick;
    if (!Number.isFinite(duration) || duration > MAX_SECONDS) fail('midi-too-large', 'This MIDI file is too long to open.');
    // Soft Karaoke stores timed syllables as Text events, rather than Lyric events.
    // Only an explicit KAR file/identifier opts in: ordinary MIDI text is metadata.
    const texts = allEvents.filter(event => event.type === 'meta' && event.meta === 1 && event.text);
    const tune1000 = !texts.some(event => event.text.startsWith('@K')) &&
        texts.some(event => /^@L[A-Z0-9]/.test(event.text)) &&
        texts.some(event => /^@T/.test(event.text));
    const karaoke = /\.kar$/i.test(fileName) || texts.some(event => event.text.startsWith('@KMIDI')) || tune1000;
    const headers = karaoke ? texts.filter(event => event.text.startsWith('@')) : [];
    const karaokeTitle = headers.find(event => event.text.startsWith('@T'))?.text.slice(2).trim();
    const karaokeLanguage = headers.find(event => event.text.startsWith('@L'))?.text.slice(2).trim();
    const karaokeTracks = new Set(texts.filter(event => /^@[LT]|^[\\/]/.test(event.text)).map(event => event.track));
    const karaokeCues = karaoke ? texts.filter(event => !event.text.startsWith('@') && !event.text.startsWith('%') &&
        (!karaokeTracks.size || karaokeTracks.has(event.track))) : [];
    const xfChunkCues = lyricCues.filter(cue => cue.xfChunk);
    const normalLyricCues = lyricCues.filter(cue => !cue.xfChunk);
    const useXfChunk = xfChunkCues.some(cue => /\S/.test(cue.text));
    const useLyric = normalLyricCues.some(cue => /\S/.test(cue.text));
    const cues = useXfChunk ? xfChunkCues : useLyric ? normalLyricCues
        : karaokeCues.some(cue => /\S/.test(cue.text.replace(/^[\\/]/, '')))
            ? karaokeCues.map(cue => ({ ...cue, part: String(cue.track), verse: '1' })) : [];
    const useXf = cues.some(cue => cue.xf);
    if (useXf) {
        const offsetsInSeconds = new Map();
        for (const cue of cues) {
            if (!cue.xf) continue;
            const localOffset = cue.xfChunk ? xfChunkOffsets.get(cue) : xfTrackHeaders.get(cue.track)?.offset;
            const offset = localOffset ?? globalXfLyricsHeader?.offset;
            if (!offset) continue;
            if (!offsetsInSeconds.has(offset)) {
                offsetsInSeconds.set(offset, secondsPerTick === null
                    ? quarterToSeconds({ tempoMap }, offset / division) : offset * secondsPerTick);
            }
            cue.seconds = Math.max(0, cue.seconds - offsetsInSeconds.get(offset));
        }
        if (offsetsInSeconds.size) cues.sort((a, b) => a.seconds - b.seconds);
    }
    const xfDisplayLanguage = (useXfChunk && xfChunkDisplayLanguage) || xfLanguage || xfInlineLanguage;
    const xfLanguageHeader = xf?.languages.find(header => header.language === xfDisplayLanguage) ?? xf?.languages[0] ?? null;
    const xfTagTitle = xfPlainText(xfTagInfo.title);
    const xfTagArtist = xfPlainText(xfTagInfo.artist);
    const xfTitle = xfLanguageHeader?.songName?.replaceAll('/', ' ').trim() || xfTagTitle || null;
    const xfArtist = xfLanguageHeader?.performer || xf?.common?.performer || xfTagArtist || null;
    const xfMetadata = isXf ? {
        date: xf?.common?.date ?? '', country: xf?.common?.country ?? '', category: xf?.common?.category ?? '',
        beat: xf?.common?.beat ?? '', instrument: xf?.common?.instrument ?? '', vocalType: xf?.common?.vocalType ?? '',
        composer: xfLanguageHeader?.composer || xf?.common?.composer || xfPlainText(xfTagInfo.composer) || '',
        lyricist: xfLanguageHeader?.lyricist || xf?.common?.lyricist || xfPlainText(xfTagInfo.lyrics) || '',
        arranger: xfLanguageHeader?.arranger || xf?.common?.arranger || xfPlainText(xfTagInfo.arranger) || '',
        performer: xfArtist || '', programmer: xfLanguageHeader?.programmer || xf?.common?.programmer || '',
        keyword: xf?.common?.keyword ?? '', language: xfDisplayLanguage,
        title: xfTitle || ''
    } : null;
    return { format, division, secondsPerTick, durationTicks, duration,
        title: xfTitle || karaokeTitle || names.find(name => name.track === 0 && name.title)?.title || names.find(name => name.title)?.title || fallbackTitle || fileName.replace(/\.(?:mid|midi|kar)$/i, ''),
        ...(xfArtist ? { artist: xfArtist } : {}),
        events, tempoMap, timeSignatures, displayEvents: allEvents, ...(sysex.length ? { sysex } : {}),
        ...(xfMetadata ? { xf: xfMetadata } : {}),
        ...(cues.length ? { lyrics: { source: useXf ? 'xf' : useLyric ? 'midi' : 'kar',
            ...(tune1000 && !useXf ? { karControls: true } : {}),
            ...(useXf ? (xfDisplayLanguage ? { language: xfDisplayLanguage } : {}) : karaokeLanguage ? { language: karaokeLanguage } : {}),
            cues: cues.map((cue, index) => ({ ...cue, endSeconds: cues[index + 1]?.seconds ?? duration })) } } : {}) };
}

/** Parsing playback files belongs in a short-lived worker, outside the UI/audio threads. */
export async function parseSmfFile(file, { signal, ...options } = {}) {
    if (file.size > SMF_MAX_BYTES) fail('midi-too-large', 'This MIDI file is too large to open.');
    signal?.throwIfAborted();
    const buffer = await file.arrayBuffer();
    signal?.throwIfAborted();
    return parseSmfAsync(buffer, { signal, fileName: file.name, ...options });
}

export async function parseSmfAsync(input, { signal, ...options } = {}) {
    signal?.throwIfAborted();
    const buffer = input instanceof ArrayBuffer ? input : input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
    if (buffer.byteLength > SMF_MAX_BYTES) fail('midi-too-large', 'This MIDI file is too large to open.');
    if (typeof Worker === 'undefined') return parseSmf(buffer, options);
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./smf-worker.js', import.meta.url), { type: 'module' });
        const finish = (error, result) => {
            signal?.removeEventListener('abort', abort);
            worker.terminate();
            if (error) reject(error); else resolve(result);
        };
        const abort = () => finish(signal.reason ?? new DOMException('Canceled', 'AbortError'));
        signal?.addEventListener('abort', abort, { once: true });
        worker.onmessage = ({ data }) => {
            if (data.error) finish(Object.assign(new Error(data.error.message), { code: data.error.code }));
            else finish(null, data.result);
        };
        worker.onerror = () => finish(new Error('The MIDI file could not be read. Try opening it again.'));
        worker.postMessage({ buffer, options }, [buffer]);
    });
}
