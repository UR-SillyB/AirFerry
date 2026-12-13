package com.airferry.app.scan

import org.junit.Assert.*
import org.junit.Test

class CameraRateProbeTest {
    private val probe = CameraRateProbe()
    private fun poll(w: Int = 1920, fps: Int = 30, rate: Double = 80.0,
                     drop: Int = 0, heat: HeatLevel = HeatLevel.NORMAL, supported: Boolean = true) =
        probe.sample(w, 60, fps, drop, rate, heat, supported)

    private fun startTrial() {
        assertNull(poll())
        assertNull(poll())
        assertEquals(CameraRateProbe.Change.TRY_HD, poll())
        assertTrue(probe.testingHd)
        assertNull(poll(1280, 8))
    }

    @Test fun successfulTrialRequiresHigherRateAndGoodDecoding() {
        startTrial()
        assertNull(poll(1280, 60, 120.0))
        assertNull(poll(1280, 58, 140.0))
        assertTrue(probe.testingHd)
        repeat(4) { assertNull(poll()) }
    }

    @Test fun sameCameraRateRestoresFullResolutionOnlyOnce() {
        startTrial()
        assertNull(poll(1280))
        assertEquals(CameraRateProbe.Change.RESTORE, poll(1280))
        assertFalse(probe.testingHd)
        repeat(5) { assertNull(poll()) }
    }

    @Test fun higherRateWithFewerReadableCodesDoesNotWin() {
        startTrial()
        assertNull(poll(1280, 60, 25.0))
        assertEquals(CameraRateProbe.Change.RESTORE, poll(1280, 60, 30.0))
    }

    @Test fun noProbeOnTransientSlowdownHeatOrDecodeBackpressure() {
        repeat(4) {
            assertNull(poll())
            assertNull(poll(fps = 60))
            assertNull(poll(drop = 25))
            assertNull(poll(heat = HeatLevel.HOT))
            assertNull(poll(supported = false))
        }
    }
}
