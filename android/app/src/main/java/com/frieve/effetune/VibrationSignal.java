package com.frieve.effetune;

import java.util.Arrays;
import java.util.SortedSet;
import org.json.JSONArray;
import org.json.JSONObject;

/** The measurement page supplies the same loop it uses for Web Audio and analysis. */
final class VibrationSignal {
    final int deviceId, channels;
    private final int channel;
    private final double step, fade;
    private final double[] frequencies;
    private volatile float gain;
    private int index, frame;

    VibrationSignal(JSONObject args) {
        deviceId = args.optInt("outputDeviceId", -1);
        channels = args.optInt("channelCount");
        channel = args.optInt("channel", -2);
        if (deviceId < 0 || channels < 2 || channels > 16 || channels % 2 != 0 ||
                channel < -1 || channel >= channels || (channel == -1 && channels != 2))
            throw new IllegalArgumentException("Invalid vibration output");
        setLevel(args.optDouble("levelDb"));
        step = args.optDouble("step");
        fade = args.optDouble("fade");
        JSONArray loop = args.optJSONArray("frequencies");
        if (!(step > 0 && step <= 10 && fade > 0 && fade < step / 2) ||
                loop == null || loop.length() == 0 || loop.length() > 256)
            throw new IllegalArgumentException("Invalid vibration schedule");
        frequencies = new double[loop.length()];
        for (int i = 0; i < frequencies.length; i++) {
            double hz = loop.optDouble(i);
            if (hz != 0 && !(hz >= 20 && hz <= 20000)) throw new IllegalArgumentException("Invalid test frequency");
            frequencies[i] = hz;
        }
    }

    boolean accepts(int actualId, SortedSet<Integer> widths) {
        return (deviceId == 0 || actualId == deviceId) && widths.contains(channels)
                && (channel != -1 || widths.last() == 2);
    }

    void setLevel(double db) {
        if (!(db >= -60 && db <= -6)) throw new IllegalArgumentException("Invalid test level");
        gain = (float) Math.pow(10, db / 20);
    }

    void checkRate(int rate) {
        if (Math.round(step * rate) < 2) throw new IllegalArgumentException("Invalid step length");
        for (double hz : frequencies) if (hz * 2 >= rate) throw new IllegalArgumentException("Test frequency too high");
    }

    void fill(float[] block, int rate) {
        int length = (int) Math.round(step * rate);
        double ramp = fade * rate;
        float level = gain;
        if (channel != -1) Arrays.fill(block, 0);
        for (int offset = 0; offset < block.length; offset += channels) {
            int distance = Math.min(frame, length - 1 - frame);
            double envelope = distance < ramp ? 0.5 - 0.5 * Math.cos(Math.PI * distance / ramp) : 1;
            float sample = (float) (level * envelope * Math.sin(2 * Math.PI * frequencies[index] / rate * frame));
            if (channel == -1) block[offset] = block[offset + 1] = sample;
            else block[offset + channel] = sample;
            if (++frame == length) {
                frame = 0;
                index = (index + 1) % frequencies.length;
            }
        }
    }
}
