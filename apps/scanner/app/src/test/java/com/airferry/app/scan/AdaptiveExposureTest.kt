package com.airferry.app.scan

import org.junit.Assert.*
import org.junit.Test

class AdaptiveExposureTest {
    private val e = ScreenExposure().apply {
        shutterNs = 10_000_000
        sensorIso = 200
    }

    private fun sample(grid: Boolean = true, codes: Long = 400, white: Int = 185, available: Boolean = true) =
        e.adapt(white, grid, 4, codes, 120, 2000, available)

    @Test fun startsWithAeAndUsesMeasuredGain() {
        assertFalse(e.adaptiveShort)
        assertTrue(sample())
        assertTrue(e.adaptiveShort)
        assertEquals(800, e.iso)
        assertFalse(sample(codes = 450))
        e.reset()
        assertFalse(e.adaptiveShort)
    }

    @Test fun qrWithGoodCoverageAndFastGridStayAutomatic() {
        assertFalse(sample(false, 450))
        e.shutterNs = 2_500_000
        assertFalse(sample())
        e.shutterNs = 10_000_000
        assertTrue(sample(false, 200))
        assertTrue(e.adaptiveShort)
    }

    @Test fun changedCarrierRemeasuresExposure() {
        sample()
        assertTrue(sample(grid = false))
        assertFalse(e.adaptiveShort)
        assertFalse(sample(grid = false, codes = 460))
    }

    @Test fun noManualSensorOrInsufficientGain() {
        assertFalse(sample(available = false))
        e.sensorIso = 1600
        assertFalse(sample(white = 140))
        assertFalse(e.adaptiveShort)
        e.sensorIso = 400
        e.isoLimit = 800
        assertTrue(sample())
        assertEquals(800, e.iso)
    }

    @Test fun severeDarknessRevertsImmediatelyAndWaits() {
        sample()
        assertTrue(sample(codes = 0, white = 47))
        assertFalse(e.adaptiveShort)
        repeat(5) { assertFalse(sample()) }
        assertTrue(sample())
    }

    @Test fun sustainedRegressionRevertsButOneMissDoesNot() {
        sample()
        assertFalse(sample(codes = 150))
        assertFalse(sample(codes = 430))
        assertFalse(sample(codes = 200))
        assertTrue(sample(codes = 200))
        assertFalse(e.adaptiveShort)
    }

    @Test fun unknownCarrierTriesAeCompensationBeforeManual() {
        assertTrue(sample(codes = 0))
        assertTrue(e.reduceAe)
        assertFalse(e.adaptiveShort)
        assertTrue(sample(codes = 0))
        assertTrue(e.adaptiveShort)
        sample(codes = 0)
        sample(codes = 0)
        assertFalse(e.adaptiveShort)
    }
}
