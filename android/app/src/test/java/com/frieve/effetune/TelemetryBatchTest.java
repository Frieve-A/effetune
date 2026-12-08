package com.frieve.effetune;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.List;
import org.junit.Test;

public final class TelemetryBatchTest {
    @Test public void keepsTheLatestFramePerTapTypeAndStageWithItsOriginalClock() {
        var pending = new TelemetryBatch();
        for (int tick = 0; tick < 300; tick++) {
            pending.retain(List.of(packet(tick, 0, 3, sample(1, 10, tick)),
                    packet(tick * 2, 2, 3, sample(1, 10, tick * 2))), tap -> true);
        }
        pending.retain(List.of(packet(600, 0, 3, sample(2, 10, 42)),
                packet(601, 0, 3, sample(1, 11, 71))), tap -> true);

        List<TelemetryBatch.Packet> delivered = pending.drain();
        assertEquals(4, delivered.size());
        assertEquals(299, delivered.get(0).timing().endFrame());
        assertEquals(299, wrap(delivered.get(0).data()).getInt(16));
        assertEquals(2, delivered.get(1).timing().stage());
        assertEquals(598, delivered.get(1).timing().endFrame());
        assertEquals(598, wrap(delivered.get(1).data()).getInt(16));
        assertEquals(42, wrap(delivered.get(2).data()).getInt(16));
        assertEquals(71, wrap(delivered.get(3).data()).getInt(16));
        assertTrue(pending.isEmpty());
    }

    @Test public void retainsBoundedScriptDiagnosticsAndAccumulatesMixerShortages() {
        var pending = new TelemetryBatch();
        for (int tick = 0; tick < 10; tick++) {
            ByteBuffer script = frame(33, 1, 7, 8);
            script.putInt(8, tick).putInt(16, 2);
            ByteBuffer mixer = frame(35, 3, 8, 588);
            mixer.putShort(20, (short) 10000).putShort(22, (short) 1).put(600, (byte) tick);
            pending.retain(List.of(packet(tick, 0, 3, script), packet(tick, 0, 3, mixer)), tap -> true);
        }
        List<TelemetryBatch.Packet> delivered = pending.drain();
        assertEquals(9, delivered.size());
        for (int index = 0; index < 8; index++)
            assertEquals(index, wrap(delivered.get(index).data()).getInt(8));
        assertEquals(8, wrap(delivered.get(7).data()).getInt(16)); // Two omitted entries, each reporting two more.
        ByteBuffer mixer = wrap(delivered.get(8).data());
        assertEquals(0xffff, Short.toUnsignedInt(mixer.getShort(20)));
        assertEquals(10, mixer.getShort(22));
        assertEquals(9, mixer.get(600));
    }

    @Test public void rejectsTruncatedAndUnregisteredPacketsAndClearsPreviousRoutes() {
        ByteBuffer effect = sample(1, 10, 40);
        ByteBuffer nativeRead = wrap(new byte[40 + effect.capacity()]);
        nativeRead.putLong(0, 99).putLong(8, 95).putLong(16, 2).putInt(24, effect.capacity()).putInt(28, 4).putInt(32, 1);
        nativeRead.position(40);
        nativeRead.put(effect.array());
        assertTrue(TelemetryBatch.read(nativeRead.array(), tap -> false).isEmpty());
        nativeRead.putInt(24, effect.capacity() + 1);
        assertTrue(TelemetryBatch.read(nativeRead.array(), tap -> true).isEmpty());
        nativeRead.putInt(24, effect.capacity());
        List<TelemetryBatch.Packet> valid = TelemetryBatch.read(nativeRead.array(), tap -> tap == 10);
        assertEquals(new TelemetryBatch.Timing(99, 95, 2, 1), valid.get(0).timing());
        assertEquals(4, valid.get(0).dropped());

        var pending = new TelemetryBatch();
        pending.retain(valid, tap -> true);
        pending.retain(List.of(packet(100, 1, 3, sample(1, 11, 12))), tap -> true);
        List<TelemetryBatch.Packet> delivered = pending.drain();
        assertEquals(1, delivered.size());
        assertEquals(3, delivered.get(0).timing().routeRevision());
        assertEquals(12, wrap(delivered.get(0).data()).getInt(16));
    }

    private static TelemetryBatch.Packet packet(long timing, int stage, long route, ByteBuffer payload) {
        return new TelemetryBatch.Packet(new TelemetryBatch.Timing(timing, timing, route, stage), payload.array(), 0);
    }

    private static ByteBuffer sample(int type, int tap, int value) { return frame(type, 1, tap, 4).putInt(16, value); }

    private static ByteBuffer frame(int type, int version, int tap, int payload) {
        return wrap(new byte[(16 + payload + 3) & ~3]).putShort(0, (short) type).putShort(2, (short) version)
                .putInt(4, tap).putShort(12, (short) payload);
    }

    private static ByteBuffer wrap(byte[] bytes) { return ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN); }
}
