package com.frieve.effetune;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class MotionSamplesTest {
    @Test public void drainsOnlyNewSamplesAndKeepsTheOriginalNanosecondReference() {
        var samples = new MotionSamples();
        long start = (1L << 54) + 1;
        samples.add(start, 1, 2, 3);
        samples.add(start + 1_000_001, -1, 0, 9);
        var first = samples.drain();
        assertTrue(samples.drain().isEmpty());
        samples.add(start + 2_000_002, 0, 0, -9);
        var second = samples.drain();
        assertEquals(2, first.size());
        assertEquals(1, second.size());
        assertArrayEquals(new double[] {0, 1, 2, 3}, first.get(0), 0);
        assertArrayEquals(new double[] {0.001000001, -1, 0, 9}, first.get(1), 1e-15);
        assertArrayEquals(new double[] {0.002000002, 0, 0, -9}, second.get(0), 1e-15);
    }

    @Test public void reportsOverflowWithoutOverwritingUnreadSamples() {
        var samples = new MotionSamples();
        for (int i = 0; i < MotionSamples.LIMIT; i++) assertTrue(samples.add(i, i, 0, 0));
        assertFalse(samples.add(MotionSamples.LIMIT, -1, 0, 0));
        var batch = samples.drain();
        assertEquals(MotionSamples.LIMIT, batch.size());
        for (int i = 0; i < batch.size(); i++) assertEquals(i, batch.get(i)[1], 0);
        assertTrue(samples.add(MotionSamples.LIMIT + 1, 0, 0, 0));
    }
}
