package com.frieve.effetune;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public final class VibrationSignalTest {
    private static JSONObject settings(int device, int width, int channel) {
        return new JSONObject(Map.of("outputDeviceId", device, "channelCount", width, "channel", channel,
                "levelDb", -20, "step", 1.5, "fade", 0.05,
                "frequencies", new JSONArray().put(395).put(20).put(0)));
    }

    @Test public void playsTheRequestedFrequenciesFadesSilenceAndLoopAcrossBlockBoundaries() {
        var signal = new VibrationSignal(settings(0, 2, -1));
        int rate = 48000, length = 72000;
        signal.checkRate(rate);
        float[] block = new float[1024 * 2];
        for (int start = 0; start < length * 3 + 4800; start += 1024) {
            signal.fill(block, rate);
            for (int i = 0; i < 1024; i++) {
                int step = (start + i) / length % 3;
                int frame = (start + i) % length;
                int hz = step == 0 ? 395 : step == 1 ? 20 : 0;
                int distance = Math.min(frame, length - 1 - frame);
                double fade = Math.sin(Math.PI / 2 * Math.min(distance / 2400.0, 1));
                double sample = 0.1 * fade * fade * Math.sin(2 * Math.PI * hz * frame / rate);
                assertEquals(sample, block[2 * i], 1e-8);
                assertEquals(block[2 * i], block[2 * i + 1], 0);
            }
        }
    }

    @Test public void onlyTheSelectedOutputCarriesTheToneAndRespondsToLevelChanges() {
        var signal = new VibrationSignal(settings(17, 6, 4));
        var widths = new TreeSet<>(List.of(2, 6));
        assertTrue(signal.accepts(17, widths));
        assertFalse(signal.accepts(18, widths));
        assertFalse(signal.accepts(17, new TreeSet<>(List.of(2))));
        float[] block = new float[4410 * 6];
        for (int n = 0; n < 2; n++) {
            if (n == 1) signal.setLevel(-40);
            signal.fill(block, 44100);
            double peak = 0;
            for (int i = 0; i < block.length; i++) {
                if (i % 6 == 4) peak = Math.max(peak, Math.abs(block[i]));
                else assertEquals(0, block[i], 0);
            }
            assertEquals(n == 0 ? 0.1 : 0.01, peak, 1e-6);
        }
        var stereo = new VibrationSignal(settings(0, 2, -1));
        assertTrue(stereo.accepts(17, new TreeSet<>(List.of(2))));
        assertFalse(stereo.accepts(17, widths));
        assertThrows(IllegalArgumentException.class, () -> new VibrationSignal(settings(17, 6, -1)));
        assertThrows(IllegalArgumentException.class, () -> signal.setLevel(0));
    }

    @Test public void wideOutputsCannotBeMistakenForStereo() {
        var both = new VibrationSignal(settings(0, 2, -1));
        var single = new VibrationSignal(settings(17, 2, 1));
        for (int[] reported : List.of(new int[]{2, 18}, new int[]{18})) {
            var widths = AudioService.outputChannelCounts(reported, true);
            assertFalse(both.accepts(17, widths));
            assertEquals(reported[0] == 2, single.accepts(17, widths));
            assertEquals(new TreeSet<>(List.of(2)), AudioService.outputChannelCounts(reported, false));
        }
    }
}
