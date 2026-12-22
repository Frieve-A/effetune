import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { instantiateDsp } from '../../js/audio/dsp-wasm-loader.js';
import { parseTelemetryPacket, TelemetryFrameType } from '../../js/audio/telemetry-hub.js';

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const BLOCK_SIZE = 128;
const TELEMETRY_BYTES = 256 * 1024;
const TAP_ID = 211;
const CHORD_SEMITONES = [-21, -9, -5, 0, 3, 7];

function analyzeChord(binding, { a4Hz, rf, seconds }) {
  assert.notEqual(binding.createEngine(), 0);
  assert.equal(binding.prepare(SAMPLE_RATE, CHANNELS, BLOCK_SIZE, TELEMETRY_BYTES), 0);
  assert.equal(binding.setTelemetryRate(60), 0);
  const instanceId = binding.createInstance('TuningMeterPlugin');
  assert.notEqual(instanceId, 0);
  assert.equal(binding.instanceSetTap(instanceId, TAP_ID), 0);
  const packer = DSP_PARAM_PACKERS.get('TuningMeterPlugin');
  assert.equal(binding.instanceSetParams(instanceId, packer.pack({ rf, av: 10 }), packer.hash), 0);

  const arena = binding.getArenaViews();
  const packet = new ArrayBuffer(TELEMETRY_BYTES);
  const frames = [];
  const totalBlocks = Math.ceil(seconds * SAMPLE_RATE / BLOCK_SIZE);
  const steps = CHORD_SEMITONES.map(semitone => 2 * Math.PI * a4Hz * 2 ** (semitone / 12) / SAMPLE_RATE);
  for (let block = 0; block < totalBlocks; block++) {
    const start = block * BLOCK_SIZE;
    for (let frame = 0; frame < BLOCK_SIZE; frame++) {
      let sample = 0;
      for (let voice = 0; voice < steps.length; voice++) {
        sample += 0.08 * Math.sin(steps[voice] * (start + frame) + voice);
      }
      arena.combined[frame] = sample;
      arena.combined[BLOCK_SIZE + frame] = sample;
    }
    const input = new Float32Array(arena.combined.subarray(0, BLOCK_SIZE * CHANNELS));
    assert.equal(binding.instanceProcess(
      instanceId, arena.offsets.combined, CHANNELS, BLOCK_SIZE, start / SAMPLE_RATE), 0);
    for (let index = 0; index < input.length; index++) {
      if (Math.abs(arena.combined[index] - input[index]) > 1e-7) {
        assert.fail(`audio changed at block ${block}, sample ${index}`);
      }
    }
    if (block % 100 === 99 || block === totalBlocks - 1) {
      const bytes = binding.telemetryRead(packet);
      assert.equal(binding.lastTelemetryDroppedFrames, 0);
      // The packet buffer is reused, so each payload is copied out.
      assert.equal(parseTelemetryPacket(packet, bytes, frame => frames.push({
        frameType: frame.frameType, formatVersion: frame.formatVersion, tapId: frame.tapId,
        payload: new DataView(frame.payload.buffer.slice(
          frame.payload.byteOffset, frame.payload.byteOffset + frame.payload.byteLength))
      })).ok, true);
    }
  }
  return frames;
}

for (const artifact of ['effetune-dsp.wasm', 'effetune-dsp.simd.wasm']) {
  for (const { a4Hz, rf } of [{ a4Hz: 442, rf: 440 }, { a4Hz: 440, rf: 440 }, { a4Hz: 415, rf: 415 }]) {
    test(`Tuning Meter in ${artifact} reads a chord tuned to ${a4Hz} Hz`, async () => {
      const bytes = fs.readFileSync(new URL(`../../plugins/dsp/${artifact}`, import.meta.url));
      const binding = await instantiateDsp(bytes);
      try {
        const frames = analyzeChord(binding, { a4Hz, rf, seconds: 3 });
        assert.ok(frames.length > 10);
        let previousIndex;
        for (const { frameType, formatVersion, tapId, payload } of frames) {
          assert.equal(frameType, TelemetryFrameType.TAP_TUNING_METER);
          assert.equal(formatVersion, 1);
          assert.equal(tapId, TAP_ID);
          assert.equal(payload.byteLength, 436);
          assert.equal(payload.getFloat32(0, true), SAMPLE_RATE);
          assert.notEqual(payload.getUint32(16, true), 0);
          assert.equal(payload.getUint16(34, true), 100);
          const frameIndex = payload.getUint32(12, true);
          if (previousIndex !== undefined) assert.ok(frameIndex > previousIndex);
          previousIndex = frameIndex;
        }
        const last = frames.at(-1).payload;
        assert.equal(last.getUint16(32, true), 1);
        const reading = last.getFloat32(20, true);
        assert.ok(Math.abs(reading - a4Hz) < 0.3, `read ${reading} Hz`);
        assert.ok(Math.abs(last.getFloat32(24, true) - 1200 * Math.log2(a4Hz / rf)) < 1.2);
        assert.ok(last.getFloat32(28, true) > 0.5);
      } finally {
        binding.close();
      }
    });
  }
}
