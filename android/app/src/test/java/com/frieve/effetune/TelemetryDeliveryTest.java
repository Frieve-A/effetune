package com.frieve.effetune;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class TelemetryDeliveryTest {
    @Test public void stallsDoNotQueueMoreBatchesAndTheMatchingAckRestartsDelivery() {
        var delivery = new TelemetryDelivery<Object>();
        Object page = new Object();
        assertTrue(delivery.acceptPage(page));
        long first = delivery.begin();
        assertSame(page, delivery.recipient(first));

        for (int tick = 0; tick < 300; tick++) assertEquals(0, delivery.begin());
        assertTrue(delivery.acceptPage(page)); // Ordinary requests do not reset an outstanding delivery.
        delivery.acknowledge(page, first + 1);
        assertEquals(0, delivery.begin());

        delivery.acknowledge(page, first);
        long next = delivery.begin();
        assertNotEquals(first, next);
        assertSame(page, delivery.recipient(next));
        delivery.acknowledge(page, first);
        assertEquals(0, delivery.begin());
    }

    @Test public void navigationInvalidatesOldDeliveriesAndAllowsAReusedProxy() {
        var delivery = new TelemetryDelivery<Object>();
        Object oldPage = new Object(), currentPage = new Object();
        assertEquals(0, delivery.begin());
        assertTrue(delivery.acceptPage(oldPage));
        long old = delivery.begin();
        delivery.closePage();
        assertNull(delivery.recipient(old));
        assertEquals(0, delivery.begin());

        assertTrue(delivery.acceptPage(currentPage));
        long current = delivery.begin();
        delivery.acknowledge(oldPage, current);
        delivery.acknowledge(currentPage, old);
        assertSame(currentPage, delivery.recipient(current));
        assertEquals(0, delivery.begin());

        delivery.closePage();
        assertTrue(delivery.acceptPage(oldPage));
        long restored = delivery.begin();
        delivery.acknowledge(oldPage, old);
        assertSame(oldPage, delivery.recipient(restored));
    }
}
