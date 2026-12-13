package com.airferry.app.scan

import org.junit.Assert.*
import org.junit.Test

class DecodePressureTest {
    @Test fun halfFullTriggersBeforeDropAndDrainingRestoresFullSearch() {
        for (capacity in 4..8) {
            val pressure = DecodePressure(capacity)
            assertFalse(pressure.active(0))
            pressure.sample(capacity / 2 + 1, 0)
            assertFalse(pressure.active(1))
            pressure.sample(capacity / 2, 2)
            assertTrue(pressure.active(2))
            pressure.sample(capacity, 3)
            assertTrue(pressure.active(200_000_000))
            assertFalse(pressure.active(250_000_002))
        }
    }

    @Test fun fullQueueExtendsHoldAcrossClockWrap() {
        val pressure = DecodePressure(6)
        pressure.sample(1, Long.MAX_VALUE - 200_000_000)
        pressure.sample(0, Long.MAX_VALUE)
        assertTrue(pressure.active(Long.MIN_VALUE + 100_000_000))
        assertFalse(pressure.active(Long.MIN_VALUE + 250_000_000))
    }
}
