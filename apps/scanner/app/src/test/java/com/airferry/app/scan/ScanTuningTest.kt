package com.airferry.app.scan

import org.junit.Assert.*
import org.junit.Test

class ScanTuningTest {
    @Test fun chooseOnlyReportedAeRangesAndFeasibleStreamSizes() {
        val limits = mapOf((1920 to 1080) to 33_333_334L, (1280 to 720) to 16_666_667L)
        val modes = ScanTuning.cameraModes(
            listOf(RateRange(15, 30), RateRange(30, 60), RateRange(60, 60), RateRange(120, 120)),
            limits
        )
        assertEquals(listOf(
            CameraMode(1280, 720, RateRange(60, 60)),
            CameraMode(1280, 720, RateRange(30, 60)),
            CameraMode(1920, 1080, RateRange(15, 30)),
            CameraMode(1280, 720, RateRange(15, 30)),
            CameraMode(1920, 1080, null),
            CameraMode(0, 0, null)
        ), modes)
        assertEquals(listOf(CameraMode(1920, 1080, null), CameraMode(0, 0, null)),
            ScanTuning.cameraModes(emptyList(), emptyMap()))
        assertEquals(CameraMode(1920, 1080, RateRange(60, 60)),
            ScanTuning.cameraModes(listOf(RateRange(60, 60)), emptyMap()).first())
        assertNull(ScanTuning.bestRange(listOf(RateRange(30, 60)), 30))

        val hrLimits = mapOf(
            (3840 to 2160) to 33_333_334L,
            (2560 to 1440) to 16_666_667L,
            (1920 to 1080) to 16_666_667L
        )
        val hrModes = ScanTuning.cameraModes(
            listOf(RateRange(15, 30), RateRange(60, 60)),
            hrLimits,
            manualShort = true,
            preferHighRes = true
        )
        assertEquals(CameraMode(2560, 1440, RateRange(60, 60)), hrModes.first())
        assertTrue(hrModes.contains(CameraMode(3840, 2160, RateRange(15, 30))))
    }

    @Test fun denseScanPrefersMorePixelsEvenWhenOnlyHdCanRunAt60() {
        val rates = listOf(RateRange(60, 60), RateRange(30, 30))
        val times = mapOf((1280 to 720) to 16_666_667L, (1920 to 1080) to 33_333_334L,
            (2560 to 1440) to 33_333_334L)
        val dense = ScanTuning.cameraModes(rates, times, manualShort = true, preferHighRes = true)
        assertEquals(CameraMode(2560, 1440, RateRange(30, 30)), dense.first())
        assertEquals(1920, dense.first { it.width <= 1920 }.width)
        assertFalse(dense.any { it.width == 3840 })
        assertEquals(1280, ScanTuning.cameraModes(rates, times, manualShort = true).first().width)
    }

    @Test fun forecastAndRealHeatEscalateFastButRecoverWithHysteresis() {
        val p = HeatPolicy()
        assertEquals(HeatLevel.NORMAL, p.update(0, Float.NaN, 0))
        assertEquals(HeatLevel.WARM, p.update(0, 0.90f, 12_000))
        assertEquals(HeatLevel.WARM, p.update(0, 0.80f, 52_000))
        assertEquals(HeatLevel.HOT, p.update(3, 0.1f, 53_000))
        assertEquals(HeatLevel.CRITICAL, p.update(4, Float.NaN, 54_000))
        assertEquals(HeatLevel.CRITICAL, p.update(0, Float.NaN, 55_000))
        assertEquals(HeatLevel.CRITICAL, p.update(4, Float.NaN, 80_000))
        assertEquals(HeatLevel.CRITICAL, p.update(1, Float.NaN, 81_000))
        assertEquals(HeatLevel.NORMAL, p.update(1, Float.NaN, 112_000))
    }

    @Test fun decodeWindowAndLoadFeedback() {
        val t = DecodeTimings()
        for (i in 1..100) t.record(i * 1_000_000L)
        assertEquals(95, t.takeP95())
        assertEquals(0, t.takeP95())
        assertEquals(2, ScanTuning.workers(6, HeatLevel.WARM, 60, 5, 0))
        assertEquals(6, ScanTuning.workers(6, HeatLevel.HOT, 30, 5, 11))
        assertEquals(6, ScanTuning.workers(6, HeatLevel.WARM, 60, 70, 0))
        assertTrue(ScanTuning.advice(HeatLevel.NORMAL, 60, 60, 0, 140, 2, 4).contains("缺块"))
        assertTrue(ScanTuning.advice(HeatLevel.NORMAL, 30, 60, 0, 80, 78, 4).contains("采集"))
        assertTrue(ScanTuning.advice(HeatLevel.NORMAL, 60, 60, 30, 112, 111, 4).contains("解码"))
        assertEquals(30, ScanTuning.manualFps(HeatLevel.NORMAL, ScanTuning.SHORT_EXPOSURE_NS, 33_333_334L))
        assertEquals(60, ScanTuning.manualFps(HeatLevel.NORMAL, ScanTuning.SHORT_EXPOSURE_NS, 16_666_667L))
        assertEquals(60, ScanTuning.manualFps(HeatLevel.NORMAL, ScanTuning.SHORT_EXPOSURE_NS, 0L))
        assertEquals("", ScanTuning.advice(HeatLevel.NORMAL, 30, 30, 0, 80, 78, 4))
    }

    @Test fun senderCadenceDoesNotSkipOrBurstAfterAStall() {
        for (refresh in listOf(60, 90, 120)) for (fps in listOf(30, 45, 60)) {
            val clock = PlaybackClock()
            assertEquals(fps, (0 until refresh).count { clock.ready(it * 1_000_000_000L / refresh, fps) })
            assertTrue(clock.ready(4_000_000_000L, fps))
            assertFalse(clock.ready(4_001_000_000L, fps))
        }
    }
}
