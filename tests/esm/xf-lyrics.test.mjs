import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSmf, SMF_MAX_EVENTS } from '../../js/midi/smf-parser.js';
import { getMidiLyricsData } from '../../js/midi/lyrics-timeline.js';
import { xfPlainText } from '../../js/midi/xf.js';
import { createMidiTrackMetadata } from '../../js/library/metadata/midi-metadata.js';
import { lyricsFrame } from '../../js/visualizer/visualizer-lyrics.js';
import { createItem } from '../../js/visualizer/visualizer-model.js';

const vlq = number => {
    const bytes = [number & 127];
    while ((number >>>= 7)) bytes.unshift((number & 127) | 128);
    return bytes;
};
const meta = (delta, type, bytes) => [...vlq(delta), 255, type, ...vlq(bytes.length), ...bytes];
const text = (delta, value) => meta(delta, 1, typeof value === 'string' ? Buffer.from(value) : value);
const lyric = (delta, value) => meta(delta, 5, typeof value === 'string' ? Buffer.from(value) : value);
const cue = (delta, value) => meta(delta, 7, typeof value === 'string' ? Buffer.from(value) : value);
const chunk = (tag, bytes) => {
    const header = Buffer.alloc(8);
    header.write(tag, 0, 'latin1');
    header.writeUInt32BE(bytes.length, 4);
    return Buffer.concat([header, Buffer.from(bytes)]);
};
const shiftJis = bytes => Buffer.from(bytes);

const xfhd = ['XFhd', '2025/03/05', 'JP', 'J.Pop', '8Beat', '23', 'f1', 'Taro', 'Hanako', '', 'Performer', '', 'Keyword'].join(':');
const xfln = Buffer.concat([
    Buffer.from('XFln:JP:'), shiftJis([0x8b, 0xc8, 0x96, 0xbc]), Buffer.from('('), shiftJis([0x82, 0xab, 0x82, 0xe5, 0x82, 0xad, 0x82, 0xdf, 0x82, 0xa2]), Buffer.from('):'),
    shiftJis([0x8d, 0xec, 0x8b, 0xc8, 0x8e, 0xd2]), Buffer.from('('), shiftJis([0x82, 0xb3, 0x82, 0xc1, 0x82, 0xab, 0x82, 0xe5, 0x82, 0xad, 0x82, 0xb5, 0x82, 0xe1]), Buffer.from('):::'),
    shiftJis([0x89, 0xcc, 0x8e, 0xe8]), Buffer.from('('), shiftJis([0x82, 0xa9, 0x82, 0xb5, 0x82, 0xe5]), Buffer.from('):')
]);

function xf({ offset = 0, extraTrack = [] } = {}) {
    const track = [
        0, 255, 81, 3, 7, 161, 32, 0, 144, 60, 100, ...vlq(960), 128, 60, 0,
        ...extraTrack,
        0, 255, 47, 0
    ];
    const messages = [
        ...cue(0, `$Lyrc:1:${offset}:JP`),
        ...cue(0, '&s'),
        ...lyric(0, shiftJis([0x91, 0xd2])), ...lyric(0, '('), ...lyric(0, shiftJis([0x82, 0xdc])), ...lyric(0, ')'),
        ...lyric(480, shiftJis([0x82, 0xc4])),
        ...lyric(480, shiftJis([0x82, 0xc7])),
        ...lyric(0, '/'),
        ...lyric(480, shiftJis([0x91, 0xbc])), ...lyric(0, '['), ...lyric(0, shiftJis([0x82, 0xd0])), ...lyric(0, ']'),
        ...lyric(480, shiftJis([0x90, 0x6c])), ...lyric(0, '['), ...lyric(0, shiftJis([0x82, 0xc6])), ...lyric(0, ']'),
        ...lyric(480, shiftJis([0x82, 0xc9])),
        ...lyric(0, '^'),
        ...lyric(480, shiftJis([0x8c, 0xa9])), ...lyric(0, '('), ...lyric(0, shiftJis([0x82, 0xdd])), ...lyric(0, ')'),
        ...lyric(480, shiftJis([0x82, 0xa6])),
        ...lyric(480, shiftJis([0x82, 0xca])),
        ...lyric(0, '%'),
        ...lyric(480, shiftJis([0x8e, 0x9f])), ...lyric(0, '('), ...lyric(0, shiftJis([0x82, 0xc2, 0x82, 0xac])), ...lyric(0, ')'),
        ...lyric(0, '<'),
        ...lyric(480, shiftJis([0x95, 0xc5])), ...lyric(0, '('), ...lyric(0, shiftJis([0x82, 0xd8, 0x81, 0x5b, 0x82, 0xb6])), ...lyric(0, ')'),
        0, 255, 47, 0
    ];
    const header = Buffer.from('4d546864000000060000000101e0', 'hex');
    return Buffer.concat([
        header,
        chunk('MTrk', track),
        chunk('XFIH', [...text(0, xfhd), ...text(0, xfln), 0, 255, 47, 0]),
        chunk('XFKM', messages)
    ]);
}

function tagged() {
    const title = Buffer.concat([Buffer.from('{#TITLE='), shiftJis([0x8b, 0xc8, 0x96, 0xbc]), Buffer.from('}')]);
    const artist = Buffer.concat([Buffer.from('{#ARTIST='), shiftJis([0x89, 0xcc, 0x8e, 0xe8]), Buffer.from('}')]);
    const track = [
        ...lyric(0, '{@JP}'), ...lyric(0, title), ...lyric(0, artist), ...lyric(0, '{#}'),
        ...lyric(0, shiftJis([0x91, 0xd2])), ...lyric(0, '('), ...lyric(0, shiftJis([0x82, 0xdc])), ...lyric(0, ')'),
        ...lyric(0, '/'), ...lyric(480, shiftJis([0x82, 0xc4])),
        0, 255, 47, 0
    ];
    return Buffer.concat([Buffer.from('4d546864000000060000000101e0', 'hex'), chunk('MTrk', track)]);
}

test('Yamaha XF information headers, lyrics and $Lyrc offset reach the display timeline', () => {
    const song = parseSmf(xf(), { fileName: 'song.mid' });
    const track = createMidiTrackMetadata({ fileName: 'song.mid', ext: 'mid' }, xf());
    assert.equal(track.title, '曲名');
    assert.equal(track.artist, '歌手');
    assert.equal(track.codec, 'MIDI');
    assert.equal(song.title, '曲名');
    assert.equal(song.artist, '歌手');
    assert.equal(song.xf.vocalType, 'f1');
    assert.equal(song.xf.composer, '作曲者');
    assert.equal(song.lyrics.source, 'xf');
    assert.equal(song.lyrics.language, 'JP');
    const data = getMidiLyricsData(song);
    const lines = data.lines.filter(line => line.text);
    assert.deepEqual(lines.map(line => line.text), ['待てど', '他人に 見えぬ', '次', '頁']);
    assert.deepEqual(lines[0].ruby, [{ start: 0, end: 1, text: 'ま' }]);
    assert.deepEqual(lines[1].ruby, [{ start: 0, end: 1, text: 'ひ' }, { start: 1, end: 2, text: 'と' },
        { start: 4, end: 5, text: 'み' }]);
    assert.deepEqual(lines[2].ruby, [{ start: 0, end: 1, text: 'つぎ' }]);
    assert.deepEqual(lines[3].ruby, [{ start: 0, end: 1, text: 'ぺーじ' }]);
    assert.equal(lines[0].singer, 's');

    const shifted = parseSmf(xf({ offset: 240 }), { fileName: 'song.mid' });
    assert.equal(getMidiLyricsData(shifted).lines.find(line => line.text === '他人に 見えぬ')?.time, 1.25);
});

test('unreadable XF information or karaoke chunks fall back to plain MIDI playback', () => {
    const track = [
        0, 255, 81, 3, 7, 161, 32,
        0, 144, 60, 100, ...vlq(960), 128, 60, 0,
        0, 255, 47, 0
    ];
    // Each XF chunk carries a channel event, which is invalid inside an XF stream.
    const badHeader = chunk('XFIH', [0, 0x90, 0x40, 0x64]);
    const badKaraoke = chunk('XFKM', [0, 0x90, 0x40, 0x64]);
    const file = Buffer.concat([
        Buffer.from('4d546864000000060000000101e0', 'hex'),
        chunk('MTrk', track), badHeader, badKaraoke
    ]);
    const song = parseSmf(file, { fileName: 'fallback.mid' });
    assert.equal(song.durationTicks, 960);
    assert.ok(Math.abs(song.duration - 1) < 0.01);
    assert.equal(song.xf, undefined, 'unreadable XF metadata must not surface');
    assert.equal(song.lyrics, undefined, 'unreadable XF lyrics must not surface');
});

test('playback duration follows the MTrk tracks, not a trailing XF karaoke end marker', () => {
    const track = [
        0, 255, 81, 3, 7, 161, 32,
        0, 144, 60, 100, ...vlq(960), 128, 60, 0,
        0, 255, 47, 0
    ];
    const messages = [
        ...lyric(0, 'A'),
        ...meta(50000, 0x2f, [])
    ];
    const file = Buffer.concat([
        Buffer.from('4d546864000000060000000101e0', 'hex'),
        chunk('MTrk', track), chunk('XFKM', messages)
    ]);
    const song = parseSmf(file, { fileName: 'late.mid' });
    assert.equal(song.durationTicks, 960, 'a late XF end marker must not extend playback');
    assert.ok(Math.abs(song.duration - 1) < 0.01);
    assert.equal(song.lyrics?.source, 'xf', 'the XF lyric is still available');
});

test('an XF chunk over its event budget does not prevent playback of a later MTrk', () => {
    const track = [...meta(0, 0x51, [7, 161, 32]), ...meta(960, 0x2f, [])];
    const header = Buffer.from('4d546864000000060000000101e0', 'hex');
    const extra = Buffer.alloc((SMF_MAX_EVENTS + 1) * 4, Buffer.from(meta(0, 1, [])));
    const song = parseSmf(Buffer.concat([header, chunk('XFIH', extra), chunk('MTrk', track)]));
    assert.equal(song.durationTicks, 960);
    assert.equal(song.xf, undefined);
});

test('a length-delimited ancillary chunk before the XF lyrics does not hide them', () => {
    const header = Buffer.from('4d546864000000060000000101e0', 'hex');
    const track = meta(960, 0x2f, []);
    const song = parseSmf(Buffer.concat([header, chunk('MTrk', track), chunk('JUNK', [0, 0]),
        chunk('XFKM', [...lyric(0, 'Lyric'), ...meta(0, 0x2f, [])])]));
    assert.equal(song.lyrics?.source, 'xf');
    assert.equal(song.lyrics?.cues[0].text, 'Lyric');
});

test('inline XF controls, character encoding and offset are scoped to the XF lyric track', () => {
    const header = Buffer.from('4d546864000000060001000201e0', 'hex');
    const xfTrack = [...cue(0, '$Lyrc:1:480:JP'), ...cue(0, '&s'), ...lyric(0, '{@JP}'),
        ...lyric(480, 'First/Second'), ...meta(480, 0x2f, [])];
    const plainTrack = [...lyric(480, 'Café/Chorus'), ...meta(480, 0x2f, [])];
    const song = parseSmf(Buffer.concat([header, chunk('MTrk', xfTrack), chunk('MTrk', plainTrack)]));
    const visibleLines = part => getMidiLyricsData(song, { part }).lines.filter(line => line.text)
        .map(({ text, time }) => ({ text, time }));
    assert.deepEqual(visibleLines('0'), [{ text: 'First', time: 0 }, { text: 'Second', time: 0 }]);
    assert.deepEqual(visibleLines('1'), [{ text: 'Café/Chorus', time: 0.5 }]);
});

test('inline XF information headers identify their own lyric track', () => {
    const header = Buffer.from('4d546864000000060001000201e0', 'hex');
    const plainTrack = [...lyric(480, 'Plain/Chorus'), ...meta(480, 0x2f, [])];
    for (const information of [xfhd, xfln]) {
        const xfTrack = [...text(0, information), ...lyric(480, 'First/Second'), ...meta(480, 0x2f, [])];
        const song = parseSmf(Buffer.concat([header, chunk('MTrk', xfTrack), chunk('MTrk', plainTrack)]));
        const visibleText = part => getMidiLyricsData(song, { part }).lines.filter(line => line.text).map(line => line.text);
        assert.deepEqual(visibleText('0'), ['First', 'Second']);
        assert.deepEqual(visibleText('1'), ['Plain/Chorus']);
    }
});

test('inline XF lyric tracks use their own offsets, including zero', () => {
    const header = Buffer.from('4d546864000000060001000401e0', 'hex');
    const lyricTrack = (offset, line) => chunk('MTrk', [...cue(0, `$Lyrc:1:${offset}:L1`),
        ...lyric(960, line), ...meta(480, 0x2f, [])]);
    const noOffset = chunk('MTrk', [...text(0, xfhd), ...lyric(960, 'Fourth'), ...meta(480, 0x2f, [])]);
    const song = parseSmf(Buffer.concat([header, lyricTrack(240, 'First'), lyricTrack(0, 'Second'),
        lyricTrack(480, 'Third'), noOffset]));
    const time = part => getMidiLyricsData(song, { part }).lines[0].time;
    assert.deepEqual(['0', '1', '2', '3'].map(time), [0.75, 1, 0.5, 1]);
});

test('an MTrk $Lyrc encoding applies before an inline language override', () => {
    const header = chunk('MThd', [0, 0, 0, 1, 1, 224]);
    const cyrillic = Buffer.of(0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4);
    const track = chunk('MTrk', [
        ...lyric(0, cyrillic), ...cue(0, '$Lyrc:1:0:CY'),
        ...lyric(480, Buffer.concat([Buffer.from('{@L1}'), Buffer.of(0xe9)])),
        ...lyric(480, Buffer.of(0xe0)), ...meta(0, 0x2f, [])
    ]);
    const song = parseSmf(Buffer.concat([header, track]), { languageHints: 'en' });
    assert.equal(song.lyrics.language, 'CY');
    assert.deepEqual(song.lyrics.cues.map(cue => cue.text), ['Привет', 'é', 'à']);
});

test('a file-level $Lyrc offset still applies to a single lyric stream', () => {
    const header = Buffer.from('4d546864000000060001000201e0', 'hex');
    const offsetHeader = [...cue(0, '$Lyrc:1:480:L1'), ...meta(0, 0x2f, [])];
    const information = chunk('MTrk', offsetHeader);
    const track = chunk('MTrk', [...lyric(960, 'Inline'), ...meta(480, 0x2f, [])]);
    const karaoke = chunk('XFKM', [...lyric(960, 'Karaoke'), ...meta(0, 0x2f, [])]);
    const inlineSong = parseSmf(Buffer.concat([header, information, track]));
    const karaokeSong = parseSmf(Buffer.concat([header, information, track, karaoke]));
    const inlineWithXfHeader = parseSmf(Buffer.concat([Buffer.from('4d546864000000060000000101e0', 'hex'),
        track, chunk('XFKM', offsetHeader)]));
    assert.equal(getMidiLyricsData(inlineSong).lines[0].time, 0.5);
    assert.equal(getMidiLyricsData(karaokeSong).lines[0].time, 0.5);
    assert.equal(getMidiLyricsData(inlineWithXfHeader).lines[0].time, 0.5);
});

test('a headerless XFKM uses the sole inline lyric offset when no conductor offset exists', () => {
    const header = Buffer.from('4d546864000000060001000201e0', 'hex');
    const conductor = chunk('MTrk', [...meta(0, 0x51, [7, 161, 32]), ...meta(0, 0x2f, [])]);
    const track = chunk('MTrk', [...cue(0, '$Lyrc:1:480:L1'), ...lyric(960, 'Inline'), ...meta(480, 0x2f, [])]);
    const karaoke = chunk('XFKM', [...lyric(960, 'Karaoke'), ...meta(0, 0x2f, [])]);
    const song = parseSmf(Buffer.concat([header, conductor, track, karaoke]));
    const line = getMidiLyricsData(song).lines[0];
    assert.equal(line.text, 'Karaoke');
    assert.equal(line.time, 0.5);

    const formatZeroSong = parseSmf(Buffer.concat([Buffer.from('4d546864000000060000000101e0', 'hex'), track, karaoke]));
    assert.equal(getMidiLyricsData(formatZeroSong).lines[0].time, 0.5);

    const conductorWithOffset = chunk('MTrk', [...cue(0, '$Lyrc:1:240:L1'), ...meta(0, 0x2f, [])]);
    const conductorSong = parseSmf(Buffer.concat([header, conductorWithOffset, track, karaoke]));
    assert.equal(getMidiLyricsData(conductorSong).lines[0].time, 0.75);

    const competingTrack = chunk('MTrk', [...cue(0, '$Lyrc:1:240:L1'), ...lyric(960, 'Other'), ...meta(480, 0x2f, [])]);
    const competingSong = parseSmf(Buffer.concat([header, track, competingTrack, karaoke]));
    assert.equal(getMidiLyricsData(competingSong).lines[0].time, 1);
});

test('XFKM lyric streams use their own offsets before a file-level offset', () => {
    const header = Buffer.from('4d546864000000060000000101e0', 'hex');
    const track = chunk('MTrk', [...cue(0, '$Lyrc:1:480:L1'), ...meta(1920, 0x2f, [])]);
    const karaoke = (offset, tick, line) => chunk('XFKM', [...cue(0, `$Lyrc:1:${offset}:L1`),
        ...lyric(tick, line), ...meta(0, 0x2f, [])]);
    const song = parseSmf(Buffer.concat([header, track, karaoke(0, 480, 'First/'), karaoke(240, 960, 'Second')]));
    assert.deepEqual(song.lyrics.cues.map(({ text, seconds }) => [text, seconds]), [['First/', 0.5], ['Second', 0.75]]);
});

test('XFKM encoding declarations and inline switches stay with their lyric stream', () => {
    const header = Buffer.from('4d546864000000060000000101e0', 'hex');
    const track = chunk('MTrk', [...cue(0, '$Lyrc:1:480:L1'), ...meta(1920, 0x2f, [])]);
    const first = chunk('XFKM', [...cue(0, '$Lyrc:1:0:JP'),
        ...lyric(480, shiftJis([0x91, 0xd2])),
        ...lyric(240, Buffer.concat([Buffer.from('{@L1}'), Buffer.of(0xe9)])),
        ...lyric(0, Buffer.of(0xe0)), ...meta(0, 0x2f, [])]);
    const second = chunk('XFKM', [...cue(0, '$Lyrc:1:240:JP'),
        ...lyric(960, shiftJis([0x82, 0xc4])), ...meta(0, 0x2f, [])]);
    const undeclared = chunk('XFKM', [...lyric(1440, Buffer.of(0xe9)), ...meta(0, 0x2f, [])]);
    const song = parseSmf(Buffer.concat([header, track, first, second, undeclared]));

    assert.deepEqual(song.lyrics.cues.map(({ text, seconds }) => [text, seconds]),
        [['待', 0.5], ['é', 0.75], ['à', 0.75], ['て', 0.75], ['é', 1]]);
    assert.equal(song.lyrics.language, 'JP');
    assert.equal(song.xf.language, 'JP');
});

test('inline XF lyric tags select the encoding, supply song information and stay out of the text', () => {
    const song = parseSmf(tagged(), { fileName: 'tagged.mid' });
    assert.equal(song.title, '曲名');
    assert.equal(song.artist, '歌手');
    assert.equal(song.xf.composer, '');
    assert.equal(song.xf.language, 'JP');
    assert.equal(song.lyrics.source, 'xf');
    assert.equal(song.lyrics.language, 'JP');
    const data = getMidiLyricsData(song);
    assert.deepEqual(data.lines.filter(line => line.text).map(line => line.text), ['待', 'て']);
    assert.deepEqual(data.lines.find(line => line.text).ruby, [{ start: 0, end: 1, text: 'ま' }]);
    assert.ok(data.lines.every(line => !/[{}]/.test(line.text)));
});

test('XF backslash shorthands and spoken parts keep their display semantics', () => {
    const messages = [
        ...cue(0, '$Lyrc:1:0:JP'), ...cue(0, '&s'),
        ...lyric(0, 'A\\tB'), ...lyric(0, 'C\\rD'), ...lyric(0, 'E\\nF'), ...lyric(0, '/'),
        ...lyric(0, 'H\tI'), ...lyric(0, '/'),
        ...cue(0, '&w'), ...lyric(0, '(spoken)\\tG'), ...lyric(0, '/'),
        ...cue(0, '&s'), ...lyric(0, 'A(reading)'),
        0, 255, 47, 0
    ];
    const track = [0, 255, 81, 3, 7, 161, 32, 0, 255, 47, 0];
    const song = parseSmf(Buffer.concat([Buffer.from('4d546864000000060000000101e0', 'hex'),
        chunk('MTrk', track), chunk('XFKM', messages)]), { fileName: 'esc.mid' });
    const data = getMidiLyricsData(song);
    assert.deepEqual(data.lines.filter(line => line.text).map(line => line.text),
        ['A BC', 'DE', 'F', 'H I', '(spoken) G', 'A']);
    assert.deepEqual(data.lines.find(line => line.text === 'A').ruby,
        [{ start: 0, end: 1, text: 'reading' }]);
});

test('XF display controls are consumed and XFKM lyrics take priority over track lyrics', () => {
    const song = parseSmf(xf({ extraTrack: [0, 255, 5, 4, 70, 97, 108, 108] }), { fileName: 'song.mid' });
    const data = getMidiLyricsData(song);
    assert.ok(data.lines.every(line => !line.text.includes('Fall')));
    assert.ok(data.lines.every(line => !/[<>^%/]/.test(line.text)));
    const item = createItem('lyrics', 'xf');
    const frame = lyricsFrame(item, { data, time: 0, duration: song.duration, isStopped: false }, false);
    assert.equal(frame.rows[frame.current].text, '待てど');
    assert.equal(frame.rows[frame.current].ruby[0].text, 'ま');
});

test('escaped characters inside XF ruby spans stay in the reading and out of plain text', () => {
    assert.equal(xfPlainText('A[x\\]y]B(p\\)q)'), 'AB');
    assert.equal(xfPlainText('Title(a\\\\b)'), 'Title');

    const messages = [
        ...cue(0, '$Lyrc:1:0:JP'), ...cue(0, '&s'),
        ...lyric(0, 'A[x\\]y]B(p\\\\q)'),
        0, 255, 47, 0
    ];
    const track = [0, 255, 81, 3, 7, 161, 32, 0, 255, 47, 0];
    const song = parseSmf(Buffer.concat([Buffer.from('4d546864000000060000000101e0', 'hex'),
        chunk('MTrk', track), chunk('XFKM', messages)]), { fileName: 'ruby-esc.mid' });
    const data = getMidiLyricsData(song);
    const lines = data.lines.filter(line => line.text);
    assert.deepEqual(lines.map(line => line.text), ['AB']);
    assert.deepEqual(lines[0].ruby, [
        { start: 0, end: 1, text: 'x]y' },
        { start: 1, end: 2, text: 'p\\q' }
    ]);
});

test('XF readings follow Yamaha character rules while parenthetical phrases stay literal text', () => {
    const messages = [
        ...cue(0, '$Lyrc:1:0:ZZ'), ...cue(0, '&s'),
        ...lyric(0, '今[いま]'), ...lyric(0, 'す'), ...lyric(0, 'ぐ'), ...lyric(0, '(どこでもドア～)'),
        ...lyric(0, '/'),
        ...lyric(0, '今'), ...lyric(0, '日(きょ'), ...lyric(0, 'う)'),
        ...lyric(0, '/'),
        ...lyric(0, 'えがいてる(えがいてる)'),
        ...lyric(0, '/'),
        ...lyric(0, '白[しろ]か黒[くろ]かで決[き]めた(オセロ!)'),
        ...lyric(0, '/'),
        ...lyric(0, '0か100しかないの?(極[きょく]論[ろん]!)'),
        ...lyric(0, '/'),
        ...lyric(0, '（四次元[よじげん]ポケット～）'),
        ...lyric(0, '/'),
        ...lyric(0, '見[み](つけたら)'),
        ...lyric(0, '/'),
        ...lyric(0, '身体中[か'), ...lyric(0, 'ら'), ...lyric(0, 'だ'), ...lyric(0, 'じゅ'), ...lyric(0, 'う]'),
        0, 255, 47, 0
    ];
    const track = [0, 255, 81, 3, 7, 161, 32, 0, 255, 47, 0];
    const song = parseSmf(Buffer.concat([Buffer.from('4d546864000000060000000101e0', 'hex'),
        chunk('MTrk', track), chunk('XFKM', messages)]), { fileName: 'rules.mid' });
    const lines = getMidiLyricsData(song).lines.filter(line => line.text);
    assert.deepEqual(lines.map(line => line.text), [
        '今すぐ(どこでもドア～)', '今日', 'えがいてる(えがいてる)', '白か黒かで決めた(オセロ!)',
        '0か100しかないの?(極論!)', '（四次元ポケット～）', '見(つけたら)', '身体中'
    ]);
    assert.deepEqual(lines[0].ruby, [{ start: 0, end: 1, text: 'いま' }]);
    assert.deepEqual(lines[1].ruby, [{ start: 0, end: 2, text: 'きょう' }]);
    assert.equal(lines[2].ruby, undefined);
    assert.deepEqual(lines[3].ruby, [
        { start: 0, end: 1, text: 'しろ' }, { start: 2, end: 3, text: 'くろ' }, { start: 5, end: 6, text: 'き' }
    ]);
    assert.deepEqual(lines[4].ruby, [
        { start: 12, end: 13, text: 'きょく' }, { start: 13, end: 14, text: 'ろん' }
    ]);
    assert.deepEqual(lines[5].ruby, [{ start: 1, end: 4, text: 'よじげん' }]);
    assert.deepEqual(lines[6].ruby, [{ start: 0, end: 1, text: 'み' }]);
    assert.deepEqual(lines[7].ruby, [{ start: 0, end: 3, text: 'からだじゅう' }]);
});

test('unclosed XF readings and parenthetical phrases across events stay visible text', () => {
    const messages = [
        ...cue(0, '$Lyrc:1:0:ZZ'), ...cue(0, '&s'),
        ...lyric(0, '(バ'), ...lyric(0, 'イ'), ...lyric(0, 'バイ alright!'), ...lyric(0, '/'),
        ...lyric(0, '未[み'), ...lyric(0, '完'), ...lyric(0, '/'),
        ...lyric(0, '終(お'), ...lyric(0, '/'), ...lyric(0, 'わり)'), ...lyric(0, '/'),
        ...lyric(0, '漢(か'),
        0, 255, 47, 0
    ];
    const track = [0, 255, 81, 3, 7, 161, 32, 0, 255, 47, 0];
    const song = parseSmf(Buffer.concat([Buffer.from('4d546864000000060000000101e0', 'hex'),
        chunk('MTrk', track), chunk('XFKM', messages)]), { fileName: 'unclosed.mid' });
    const lines = getMidiLyricsData(song).lines.filter(line => line.text);
    assert.deepEqual(lines.map(line => line.text), ['(バイバイ alright!', '未[み完', '終(お', 'わり)', '漢(か']);
    assert.ok(lines.every(line => !line.ruby?.length));
});

test('explicit XF ruby keeps its word, event boundary and literal contents', () => {
    const cases = [
        [['世界', '中[じゅう]'], '世界中', [2, 3, 'じゅう']],
        [['身', '体', '[からだ]'], '身体', [0, 2, 'からだ']],
        [['前', '/世界中[せかいじゅう]'], '世界中', [0, 3, 'せかいじゅう']],
        [['行く[いく]'], '行く', [0, 2, 'いく']],
        [['夢(行く[いく])'], '夢(行く)', [2, 4, 'いく']],
        [['Café[カフェ]'], 'Café', [0, 4, 'カフェ']],
        [['一ヶ月[いっかげつ]'], '一ヶ月', [0, 3, 'いっかげつ']],
        [['本気[マジ！]'], '本気', [0, 2, 'マジ！']],
        [['学校[ｶﾞｯｺｳ]'], '学校', [0, 2, 'ｶﾞｯｺｳ']],
        [['頁(ﾍﾟｰｼﾞ)'], '頁', [0, 1, 'ﾍﾟｰｼﾞ']]
    ];
    for (const [events, text, [start, end, reading]] of cases) {
        const cues = events.map((value, seconds) => ({ text: value, seconds, part: '0', verse: '1', xf: true }));
        const line = getMidiLyricsData({ duration: 9, lyrics: { source: 'xf', cues } }).lines.findLast(item => item.text);
        assert.equal(line.text, text);
        assert.deepEqual(line.ruby, [{ start, end, text: reading }], events.join('|'));
    }
});

test('XF phrases in brackets keep their event times, ruby boundaries and escaped line breaks', () => {
    const lines = events => getMidiLyricsData({ duration: 9, lyrics: { source: 'xf',
        cues: events.map((text, seconds) => ({ text, seconds, part: '0', verse: '1', xf: true })) } }).lines.filter(line => line.text);
    assert.deepEqual(lines(['君', '(Love', ' me', ' do!)', 'ね'])[0].words.map(word => [word.time, word.text]),
        [[0, '君'], [1, '(Love'], [2, ' me'], [3, ' do!)'], [4, 'ね']]);
    assert.deepEqual(lines(['君(世界', '中[じゅう]!)'])[0].ruby, [{ start: 4, end: 5, text: 'じゅう' }]);
    assert.deepEqual(lines(['漢(か\\r次の行', 'です']).map(line => line.text), ['漢(か', '次の行です']);
    assert.deepEqual(lines(['漢[か\\n次の行', 'です']).map(line => [line.text, line.paragraph]), [['漢[か', 0], ['次の行です', 1]]);
});
