import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSmf } from '../../js/midi/smf-parser.js';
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
