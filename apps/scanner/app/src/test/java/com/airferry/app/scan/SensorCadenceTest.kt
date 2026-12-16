package com.airferry.app.scan

import org.junit.Assert.*
import org.junit.Test

class SensorCadenceTest {
    @Test fun manualExposureStartsAt60AndRespectsHeatAndShutter() {
        assertEquals(ExposureMode.ADAPTIVE, ScanTuning.DEFAULT_EXPOSURE)
        assertEquals(60, ScanTuning.manualFps(HeatLevel.NORMAL, 2_500_000L))
        assertEquals(60, ScanTuning.manualFps(HeatLevel.WARM, 2_500_000L))
        assertEquals(30, ScanTuning.manualFps(HeatLevel.HOT, 2_500_000L))
        assertEquals(25, ScanTuning.manualFps(HeatLevel.NORMAL, 40_000_000L))
    }

    @Test fun preferFasterYuvOnlyWhenManualTimingCanBenefit() {
        val rates = listOf(RateRange(30, 30))
        val timing = mapOf((1920 to 1080) to 33_333_333L, (1280 to 720) to 16_666_667L)
        assertEquals(720, ScanTuning.cameraModes(rates, timing, true).first().height)
        assertEquals(1080, ScanTuning.cameraModes(rates, timing, false).first().height)
        assertEquals(1080, ScanTuning.cameraModes(rates, emptyMap(), true).first().height)
        assertEquals(1080, ScanTuning.cameraModes(rates, timing.mapValues { 16_666_667L }, true).first().height)
    }

    @Test fun usesSensorTimeAndNeverReplaysStaleFpsAfterPause() {
        val c = SensorCadence()
        assertNull(c.sample())
        for (i in 0..120) c.record(1L + i * 1_000_000_000L / 60)
        assertEquals(60, c.sample())
        assertNull(c.sample())
        for (i in 1..60) c.record(2_000_000_001L + i * 1_000_000_000L / 30)
        assertEquals(30, c.sample())
        c.record(9_000_000_000L)
        c.record(9_000_000_000L)
        c.record(8_000_000_000L)
        assertNull(c.sample())
        for (i in 1..60) c.record(9_000_000_000L + i * 1_000_000_000L / 60)
        assertEquals(60, c.sample())
    }
}
