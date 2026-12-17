package com.frieve.effetune;

import org.json.JSONObject;
import org.junit.Test;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;

import static org.junit.Assert.*;

public class SpectrumBatchTest {
    private static void header(ByteBuffer data, double rate, boolean compare, boolean hq, int samples) {
        for (double value : new double[] {7, 8, 9, 10, 11, rate, 47000, 48000, 12,
                compare ? 1 : 0, hq ? 1 : 0, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24})
            data.putDouble(value);
        data.putInt(samples);
    }

    @Test public void skipsInvalidRateAndKeepsPayloadAndAnalysisOffsets() throws Exception {
        ByteBuffer data = ByteBuffer.allocate(3 * 192).order(ByteOrder.LITTLE_ENDIAN);
        header(data, 48000, false, false, 1);
        data.putFloat(1);
        header(data, 0, false, false, 1);
        data.putFloat(2);
        header(data, 48000, true, true, 1);
        data.putFloat(3);
        var frames = new ArrayList<JSONObject>();
        SpectrumBatch.read(data.array(), (message, offset, bytes) -> {
            assertEquals(4, bytes);
            assertEquals(frames.isEmpty() ? 1 : 3, data.getFloat(offset), 0);
            frames.add(message);
        });
        assertEquals(2, frames.size());
        JSONObject normal = frames.get(0), hq = frames.get(1);
        assertEquals("after", normal.getString("mode"));
        assertEquals(10, normal.getInt("bufferPosition"));
        assertEquals(2048, normal.getJSONObject("timing").getInt("windowAgeFrames"));
        assertEquals("compare", hq.getString("mode"));
        assertFalse(hq.has("bufferPosition"));
        assertEquals(8192, hq.getJSONObject("timing").getInt("windowAgeFrames"));
        assertEquals(2096, hq.getJSONObject("timing").getInt("completionFrames"));
        assertEquals(18, hq.getJSONObject("inputSpectrum").getInt("captureEndSample"));
        assertEquals(24, hq.getJSONObject("outputSpectrum").getInt("captureEndSample"));
    }

    @Test public void stopsAtTruncatedHeaderOrOversizedUnsignedPayload() throws Exception {
        for (int count : new int[] {1, -1}) {
            ByteBuffer data = ByteBuffer.allocate(376).order(ByteOrder.LITTLE_ENDIAN);
            header(data, 48000, false, false, 0);
            header(data, 48000, false, false, count);
            var frames = new ArrayList<JSONObject>();
            SpectrumBatch.read(data.array(), (message, offset, bytes) -> frames.add(message));
            assertEquals(1, frames.size());
        }
        SpectrumBatch.read(new byte[187], (message, offset, bytes) -> fail());
    }
}
