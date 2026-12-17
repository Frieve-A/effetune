package com.frieve.effetune;

import static com.frieve.effetune.AudioService.object;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/** Decodes packSpectrumFrame in native_engine.cpp without copying the sample payload. */
final class SpectrumBatch {
    private static final int INPUT = 11, ANALYSIS_FIELDS = 6;
    private static final int OUTPUT = INPUT + ANALYSIS_FIELDS;
    private static final int FIELD_COUNT = OUTPUT + ANALYSIS_FIELDS;
    private static final int HEADER_BYTES = FIELD_COUNT * Double.BYTES + Integer.BYTES;

    interface Receiver {
        void receive(JSONObject message, int offset, int bytes) throws JSONException;
    }

    static void read(byte[] data, Receiver receiver) throws JSONException {
        ByteBuffer buffer = ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN);
        double[] f = new double[FIELD_COUNT];
        while (buffer.remaining() >= HEADER_BYTES) {
            for (int i = 0; i < f.length; i++) f[i] = buffer.getDouble();
            long bytes = Integer.toUnsignedLong(buffer.getInt()) * Float.BYTES;
            if (bytes > buffer.remaining()) return;
            int offset = buffer.position();
            buffer.position(offset + (int) bytes);
            boolean compare = f[9] != 0, hq = f[10] != 0;
            double rate = f[5];
            if (!(rate > 0)) continue;
            JSONObject timing = object("version", 1, "generation", f[1], "frameIndex", f[2], "captureEndFrame", f[6],
                    "windowAgeFrames", hq ? 8192 : 2048,
                    "completionFrames", hq ? 48 + Math.max(2048L, ((long) rate + 29) / 30) / 16 * 16 : 0L,
                    "tapDelayFrames", f[4]);
            JSONObject message = object("type", "spectrumOverlay", "branch", 0, "mode", compare ? "compare" : "after",
                    "quality", hq ? "hq" : "normal", "spectrumPluginId", f[0], "endFrame", f[7], "routeRevision", f[8],
                    "sampleRate", rate, "time", f[7] / rate, "timing", timing);
            if (!hq) message.put("bufferPosition", f[3]);
            else {
                message.put("outputSpectrum", spectrumAnalysis(f, OUTPUT, rate));
                if (compare) message.put("inputSpectrum", spectrumAnalysis(f, INPUT, rate));
            }
            receiver.receive(message, offset, (int) bytes);
        }
    }

    private static JSONObject spectrumAnalysis(double[] f, int base, double rate) {
        return object("highQuality", true, "sampleRate", rate, "points", 12, "hopSamples", f[base + 2],
                "generation", f[base], "captureEndSample", f[base + 5], "frameIndex", f[base + 1],
                "firstValidIndex", f[base + 3], "validCellCount", f[base + 4], "minFrequency", 20, "maxFrequency", 40000,
                "binCount", 2048, "cellCount", 2048, "flags", 0, "timeSeconds", f[base + 5] / rate);
    }
}
