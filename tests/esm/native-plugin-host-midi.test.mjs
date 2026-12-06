import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeDspPipelineDescriptor } from '../../js/audio/dsp-pipeline-descriptor.js';
import { packInstrumentMessage } from '../../js/native/instrument-transport.js';
import { appleAuClasses, auRun, findBuiltFixture } from '../helpers/native-plugin-fixtures.mjs';
import {
  builtExecutableDirectory, executableNames, protocolVersion, requireExecutableEnv, withAudioEngine,
} from '../../tools/audio-engine-session.mjs';

// Live MIDI and SMF playback reach a hosted VST 3 instrument through the engine protocol
// (plan 2.2, 2.3). The test instrument sounds each note as DC on the left channel at its
// velocity and reports the block's transport on the right channel while a voice exists
// (native/audio-engine/plugin-host/vst3/tests/instrument.cpp).
const instrument = auRun?.classes.instrument ?? 'EFFE7E03000000000000000000000001';
const [kTempo, kPpq, kPlaying] = [0, 1, 2];
const frames = 128;
const engine = join(builtExecutableDirectory(), executableNames(process.platform, process.arch).baseline);

const vst3Fixture = findBuiltFixture('vst3-test-plugins/effetune-test-instrument.vst3');

function available(context, shared = false) {
  if (auRun && !shared) { context.skip('Uses the VST 3 test instrument signal contract.'); return false; }
  if (existsSync(engine) && (auRun || vst3Fixture)) return true;
  assert.notEqual(process.env[requireExecutableEnv], '1', 'Build the native audio engine and its tests first');
  context.skip('Build the native audio engine and its tests first.');
  return false;
}

// A 2 ch session with the instrument as node 1; render() returns the left and right channels.
async function withInstrument(action, cid = instrument) {
  await withAudioEngine(engine, ['--backend', 'null'], async session => {
    const messages = [];
    const next = async (type, predicate = () => true) => {
      for (;;) {
        const frame = await session.readFrame();
        assert.ok(frame, `The audio engine exited before sending ${type}`);
        if (frame.message?.type) messages.push(frame.message);
        if (frame.message?.type === type && predicate(frame.message)) return frame;
      }
    };
    let head = 0;
    const render = async () => {
      await session.send({ type: 'renderNull', frames }, Buffer.alloc(2 * frames * 4));
      head += frames;
      const { attachment } = await next('nullOutput');
      const samples = Array.from({ length: 2 * frames }, (_, i) => attachment.readFloatLE(i * 4));
      assert.ok(samples.every(Number.isFinite), 'All output must be finite');
      return { left: samples.slice(0, frames), right: samples.slice(frames) };
    };
    const renderUntil = async (predicate, what) => {
      for (let block = 0; block < 2000; ++block) {
        const output = await render();
        if (predicate(output)) return output;
      }
      assert.fail(what);
    };
    await next('hello');
    await session.send({ type: 'hello', version: protocolVersion });
    await session.send({ type: 'openSession', sampleRate: 48000, outputChannels: 2, inputChannels: 0, periodFrames: frames });
    await next('sessionState', m => m.state === 'open');
    const plugin = auRun ? { cid, format: 'au' } : { cid, format: 'vst3', path: vst3Fixture };
    await session.send({ type: 'pluginHostModules', modules: [plugin] });
    const descriptor = encodeDspPipelineDescriptor([{ instanceId: 1, enabled: true, inputBus: 0, outputBus: 0,
      channel: 'A', sectionGate: true }], 2);
    const configure = async (midiChannelMask = 0) => {
      await session.send({ type: 'configurePipeline', descriptorOffset: 0, descriptorBytes: descriptor.length,
        plugins: [{ id: 1, type: auRun ? 'AuPlugin' : 'Vst3Plugin', cid, kind: 'inst', layoutHash: 0x56535433,
          paramsOffset: 0, paramsCount: 0, channelCount: 2, midiChannelMask }] }, Buffer.from(descriptor));
      await next('pipelineApplied');
    };
    await configure();
    // Null rendering follows the audio frame count, while the host starts in its own process.
    const startDeadline = performance.now() + 8000;
    let state;
    do {
      await render();
      state = messages.findLast(message => message.type === 'pluginHostState' && message.id === 1);
      if (state?.state === 'ready') break;
      await delay(5);
    } while (performance.now() < startDeadline);
    assert.equal(state?.state, 'ready', `The instrument host did not become ready: ${JSON.stringify(state)}`);
    await action({ session, render, renderUntil, messages, configure, head: () => head });
    const result = await session.finish();
    assert.equal(result.code, 0, result.diagnostics);
  });
}

const sounding = level => ({ left }) => left.some(v => Math.abs(v - level) < 1e-6);
const silent = ({ left, right }) => left.every(v => v === 0) && right.every(v => v === 0);

if (auRun) {
  test('Audio Unit instruments process a MIDI note scheduled within an engine block', async context => {
    if (!available(context, true)) return;
    for (const cid of [instrument, appleAuClasses.instrument]) {
      await withInstrument(async ({ session, render, renderUntil, messages, head }) => {
        const offset = 31;
        await session.send({ type: 'midiInputConfigure', generation: 1, enabled: true });
        await session.send({ type: 'midiInputState', generation: 1, pluginId: 1, token: 0, events: [] });
        await session.send({ type: 'midiInputEvents', generation: 1, requestId: 1,
          events: [{ frame: head() + offset, status: 0x90, data1: 60, data2: 127, targets: [{ id: 1, token: 0 }] }] });
        if (auRun.external && cid === instrument) {
          // A fresh Mixwright instrument has no SoundFont loaded. Its default render is silent.
          assert.ok(silent(await render()));
          assert.equal(messages.findLast(message => message.type === 'pluginHostState')?.state, 'ready');
          return;
        }
        const playing = await renderUntil(block => !silent(block), 'The Audio Unit note did not sound');
        if (!auRun.external && cid === instrument) {
          assert.ok(playing.left.slice(0, offset).every(sample => sample === 0));
          assert.ok(playing.left.slice(offset).every(sample => sample === 1));
        }
      }, cid);
    }
  });
}

test('live MIDI input plays a hosted VST 3 instrument', async context => {
  if (!available(context)) return;
  await withInstrument(async ({ session, renderUntil }) => {
    const target = [{ id: 1, token: 0 }];
    await session.send({ type: 'midiInputConfigure', generation: 1, enabled: true });
    await session.send({ type: 'midiInputState', generation: 1, pluginId: 1, token: 0, events: [] });
    await session.send({ type: 'midiInputEvents', generation: 1, requestId: 1,
      events: [{ frame: 0, status: 0x90, data1: 60, data2: 127, targets: target }] });
    const playing = await renderUntil(sounding(1), 'The live note did not sound');
    assert.equal(playing.right[kTempo], -1, 'Live input has no tempo');
    await session.send({ type: 'midiInputEvents', generation: 1, requestId: 2,
      events: [{ frame: 0, status: 0x80, data1: 60, data2: 0, targets: target }] });
    await renderUntil(silent, 'The live note did not end');
  });
});

test('live MIDI input keeps notes whose frames arrive out of order', async context => {
  if (!available(context)) return;
  await withInstrument(async ({ session, renderUntil, head }) => {
    const target = [{ id: 1, token: 0 }];
    await session.send({ type: 'midiInputConfigure', generation: 1, enabled: true });
    await session.send({ type: 'midiInputState', generation: 1, pluginId: 1, token: 0, events: [] });
    // Renderer clock jitter can stamp a later batch before an earlier one within a block.
    await session.send({ type: 'midiInputEvents', generation: 1, requestId: 1,
      events: [{ frame: head() + 100, status: 0x90, data1: 60, data2: 127, targets: target }] });
    await session.send({ type: 'midiInputEvents', generation: 1, requestId: 2,
      events: [{ frame: head() + 10, status: 0x90, data1: 62, data2: 127, targets: target }] });
    await renderUntil(sounding(2), 'Both live notes did not sound');
  });
});

test('a live note-off stamped before its note-on in a later block still ends the note', async context => {
  if (!available(context)) return;
  await withInstrument(async ({ session, render, head }) => {
    const target = [{ id: 1, token: 0 }];
    await session.send({ type: 'midiInputConfigure', generation: 1, enabled: true });
    await session.send({ type: 'midiInputState', generation: 1, pluginId: 1, token: 0, events: [] });
    // A context resume can stamp one batch far ahead and the next back near the head.
    await session.send({ type: 'midiInputEvents', generation: 1, requestId: 1,
      events: [{ frame: head() + 3 * frames, status: 0x90, data1: 60, data2: 127, targets: target }] });
    await session.send({ type: 'midiInputEvents', generation: 1, requestId: 2,
      events: [{ frame: head() + 10, status: 0x80, data1: 60, data2: 0, targets: target }] });
    let output;
    for (let block = 0; block < 30; ++block) output = await render();
    assert.ok(silent(output), 'The note-off must not overtake its note-on');
  });
});

test('live MIDI input continues after a MIDI channel change', async context => {
  if (!available(context)) return;
  await withInstrument(async ({ session, renderUntil, configure }) => {
    const target = [{ id: 1, token: 0 }];
    await session.send({ type: 'midiInputConfigure', generation: 1, enabled: true });
    await session.send({ type: 'midiInputState', generation: 1, pluginId: 1, token: 0, events: [] });
    await configure(0xfffe);
    await session.send({ type: 'midiInputEvents', generation: 1, requestId: 1,
      events: [{ frame: 0, status: 0x90, data1: 60, data2: 127, targets: target }] });
    await renderUntil(sounding(1), 'The live note did not sound after the channel change');
  });
});

test('the MIDI Channel setting keeps a turned-off channel from the instrument', async context => {
  if (!available(context)) return;
  await withInstrument(async ({ session, renderUntil, messages, configure }) => {
    // Bit 1 turns channel 2 off. Each note sounds at level 1, so a delivered channel 2 note
    // would raise the level to 2.
    await configure(0x0002);
    const notes = [{ status: 0x90, data1: 60, data2: 127 }, { status: 0x91, data1: 62, data2: 127 }];
    const target = [{ id: 1, token: 0 }];
    await session.send({ type: 'midiInputConfigure', generation: 1, enabled: true });
    await session.send({ type: 'midiInputState', generation: 1, pluginId: 1, token: 0, events: [] });
    await session.send({ type: 'midiInputEvents', generation: 1, requestId: 1,
      events: notes.map(note => ({ frame: 0, ...note, targets: target })) });
    const live = await renderUntil(({ left }) => left.some(v => v !== 0), 'The live note did not sound');
    assert.ok(sounding(1)(live) && !sounding(2)(live), 'Only the channel 1 live note sounds');
    await session.send({ type: 'midiTransport', generation: 2, position: 0, preparing: true, timeline: {
      duration: 4, events: notes.map(note => ({ seconds: 0, ...note })),
      tempoMap: [{ seconds: 0, quarter: 0, microsecondsPerQuarter: 500000 }],
      timeSignatures: [{ seconds: 0, quarter: 0, numerator: 4, denominator: 4 }] } });
    await renderUntil(() => messages.some(m => m.type === 'midiPrepared' && m.generation === 2),
      'The SMF timeline did not prepare');
    await session.send({ type: 'midiStart', generation: 2, delayFrames: 0 });
    const song = await renderUntil(({ left }) => left.some(v => v !== 0), 'The SMF note did not sound');
    assert.ok(sounding(1)(song) && !sounding(2)(song), 'Only the channel 1 SMF note sounds');
  });
});

test('SMF playback plays a hosted VST 3 instrument with its tempo and position', async context => {
  if (!available(context)) return;
  await withInstrument(async ({ session, render, renderUntil, messages }) => {
    await session.send({ type: 'midiTransport', generation: 1, position: 0, preparing: true, timeline: {
      duration: 4, events: [{ seconds: 0, status: 0x90, data1: 60, data2: 127 }],
      tempoMap: [{ seconds: 0, quarter: 0, microsecondsPerQuarter: 500000 }],
      timeSignatures: [{ seconds: 0, quarter: 0, numerator: 4, denominator: 4 }] } });
    await renderUntil(() => messages.some(m => m.type === 'midiPrepared' && m.generation === 1),
      'The SMF timeline did not prepare');
    await session.send({ type: 'midiStart', generation: 1, delayFrames: 0 });
    const playing = await renderUntil(sounding(1), 'The SMF note did not sound');
    assert.ok(Math.abs(playing.right[kTempo] - 0.12) < 1e-6, 'The tempo map gives 120 BPM');
    assert.equal(playing.right[kPlaying], 1, 'The block that starts playback plays');
    const position = playing.right[kPpq];
    const later = await render();
    assert.ok(later.right[kPpq] > position, 'The musical position advances');
    await session.send({ type: 'midiPause', generation: 2, delayFrames: 0 });
    await renderUntil(silent, 'Pausing did not end the note');
  });
});

test('a VST 3 instrument releases a held note at the final MIDI sample and keeps its tail', async context => {
  if (!available(context)) return;
  await withInstrument(async ({ session, render, renderUntil, messages }) => {
    const offset = 31;
    await session.send({ type: 'midiTransport', generation: 1, position: 0, preparing: true, timeline: {
      duration: (frames + offset) / 48000, events: [{ seconds: 0, status: 0x90, data1: 60, data2: 127 }],
      tempoMap: [{ seconds: 0, quarter: 0, microsecondsPerQuarter: 500000 }],
      timeSignatures: [{ seconds: 0, quarter: 0, numerator: 4, denominator: 4 }] } });
    await renderUntil(() => messages.some(m => m.type === 'midiPrepared' && m.generation === 1),
      'The SMF timeline did not prepare');
    await session.send({ type: 'midiStart', generation: 1, delayFrames: 0 });
    const held = await renderUntil(sounding(1), 'The held note did not sound');
    assert.ok(held.left.every(value => value === 1));
    const released = await render();
    assert.ok(released.left.slice(0, offset + 1).every(value => value === 1));
    assert.ok(released.left[offset + 1] > 0 && released.left[offset + 1] < 1);
    await renderUntil(silent, 'The note did not finish its release tail');
  });
});

test('masked MIDI events are visited in bounded batches without dropping a later note', async context => {
  if (!available(context)) return;
  await withInstrument(async ({ session, render, renderUntil, messages, configure }) => {
    await configure(2);
    const events = Array.from({ length: 4096 }, () => ({ seconds: 0, status: 0xb1, data1: 7, data2: 100 }));
    events.push({ seconds: 0, status: 0x90, data1: 60, data2: 127 });
    const { attachment, ...transport } = packInstrumentMessage({ type: 'midiTransport', generation: 1,
      position: 0, preparing: true, timeline: {
      duration: frames / 48000 / 2, events,
      tempoMap: [{ seconds: 0, quarter: 0, microsecondsPerQuarter: 500000 }],
      timeSignatures: [{ seconds: 0, quarter: 0, numerator: 4, denominator: 4 }] } });
    await session.send(transport, Buffer.from(attachment));
    await renderUntil(() => messages.some(m => m.type === 'midiPrepared' && m.generation === 1),
      'The SMF timeline did not prepare');
    await session.send({ type: 'midiStart', generation: 1, delayFrames: 0 });
    assert.ok(silent(await render()), 'One callback must stop before walking all masked events');
    const replayed = await render();
    assert.equal(replayed.left[0], 1);
    assert.ok(replayed.left[1] < 1, 'The end marker follows the last queued note');
    await renderUntil(silent, 'The last note did not finish its release tail');
  });
});
