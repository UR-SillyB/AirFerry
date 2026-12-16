package com.airferry.app.scan

import java.nio.ByteBuffer
import org.junit.Assert.*
import org.junit.Test

class ScreenExposureTest {
    @Test fun samplesWhiteModulesWithoutReadingPaddingOrConsumingPlane() {
        val e = ScreenExposure()
        val y = ByteBuffer.allocate(3 + 40 * 32).apply { position(3) }
        for (r in 0 until 32) for (x in 0 until 40) {
            y.put(3 + 40 * r + x, (if (x >= 32) 255 else if (x % 2 == 0) 180 else 20).toByte())
        }
        e.record(y, 32, 32, 40)
        assertEquals(3, y.position())
        assertEquals(180, e.sample())
        y.limit(100)
        e.record(y, 32, 32, 40)
        assertNull(e.sample())
    }

    @Test fun gainIsBoundedAndResetsOnToggle() {
        val e = ScreenExposure()
        repeat(5) { e.adjust(65, true, 0) }
        assertEquals(1600, e.iso)
        assertFalse(e.adjust(175, true, 30))
        repeat(6) { e.adjust(250, true, 0) }
        assertEquals(100, e.iso)
        e.reset()
        assertEquals(400, e.iso)
    }

    @Test fun autoNeedsLongShutterAndBrightStall() {
        val e = ScreenExposure()
        assertFalse(e.adjust(200, false, 0))
        e.shutterNs = 15_000_000L
        assertFalse(e.adjust(200, false, 100))
        assertFalse(e.adjust(70, false, 0))
        assertTrue(e.adjust(200, false, 0))
        assertTrue(e.reduceAe)
        assertFalse(e.adjust(145, false, 12))
        assertTrue(e.adjust(75, false, 0))
        assertFalse(e.reduceAe)
    }

    @Test fun slowCaptureDoesNotImplyDarkness() {
        fun advice(white: Int?) = ScanTuning.advice(HeatLevel.NORMAL, 30, 60, 0, 0, 0, 0, white)
        assertFalse(advice(null).contains("亮度"))
        assertFalse(advice(200).contains("亮度"))
        assertTrue(advice(60).contains("亮度"))
    }
}
