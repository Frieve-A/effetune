package com.frieve.effetune;

import java.util.ArrayList;
import java.util.List;

/** One recording. All callbacks and reads run on the Activity thread. */
final class MotionSamples {
    static final int LIMIT = 2048;
    private long firstNanos = -1;
    private List<double[]> pending = new ArrayList<>();

    boolean add(long nanos, float x, float y, float z) {
        if (pending.size() == LIMIT) return false;
        if (firstNanos < 0) firstNanos = nanos;
        pending.add(new double[] {(nanos - firstNanos) * 1e-9, x, y, z});
        return true;
    }

    List<double[]> drain() {
        List<double[]> batch = pending;
        pending = new ArrayList<>();
        return batch;
    }
}
