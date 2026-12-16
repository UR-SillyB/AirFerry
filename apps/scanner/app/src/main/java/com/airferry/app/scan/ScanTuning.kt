package com.airferry.app.scan

import kotlin.math.ceil

/** Android thermal severity and the forecast are independent observations.
 * Never treat a missing or NaN forecast as evidence that the device is cool. */
internal enum class HeatLevel { NORMAL, WARM, HOT, CRITICAL }

internal class HeatPolicy {
    var level = HeatLevel.NORMAL
        private set
    private var coolingSince = -1L

    fun update(status: Int, forecast: Float, nowMs: Long): HeatLevel {
        val target = when {
            status >= 4 -> HeatLevel.CRITICAL
            status >= 3 -> HeatLevel.HOT
            status >= 2 || (forecast.isFinite() && (forecast >= 0.85f || (level != HeatLevel.NORMAL && forecast > 0.72f))) -> HeatLevel.WARM
            else -> HeatLevel.NORMAL
        }
        if (target >= level) {
            coolingSince = -1L
            level = target
        } else {
            if (coolingSince < 0) coolingSince = nowMs
            if (nowMs - coolingSince >= 30_000) {
                level = target
                coolingSince = -1L
            }
        }
        return level
    }
}

internal data class RateRange(val low: Int, val high: Int)
internal data class CameraMode(val width: Int, val height: Int, val range: RateRange?)

/** The stream's minimum frame time is a second constraint in addition to
 * advertised AE ranges. Never force a high-speed recording-only mode. */
internal object ScanTuning {
    val DEFAULT_EXPOSURE = ExposureMode.ADAPTIVE
    // 1/400 s (2.5 ms) at ISO 400 sharply reduces rolling-shutter cross-frame smear
    // on bright 60 Hz monitors without overexposing white modules.
    const val SHORT_EXPOSURE_NS = 2_500_000L
    const val SHORT_EXPOSURE_ISO = 400

    // An AE range describes automatic exposure. With AE disabled, request the
    // frame duration directly, capped by the stream's reported minimum duration
    // so 30 Hz 1080p sensors do not report a bogus 60 fps target.
    fun manualFps(heat: HeatLevel, exposureNs: Long, minDurationNs: Long = 0L): Int {
        val target = if (heat >= HeatLevel.HOT) 30 else 60
        val byExp = (1_000_000_000L / exposureNs.coerceAtLeast(1)).toInt().coerceAtLeast(1)
        val byStream = if (minDurationNs > 0L) {
            ((1_000_000_000L + minDurationNs / 2) / minDurationNs).toInt().coerceAtLeast(1)
        } else target
        return minOf(target, byExp, byStream)
    }

    fun bestRange(ranges: List<RateRange>, fps: Int): RateRange? =
        ranges.filter { it.high == fps && it.low in 1..fps }.maxByOrNull { it.low }

    fun cameraModes(
        ranges: List<RateRange>,
        minDurationNs: Map<Pair<Int, Int>, Long>,
        manualShort: Boolean = false,
        preferHighRes: Boolean = false,
    ): List<CameraMode> = buildList {
        // Some sensors report only 30 Hz AE ranges but can actually run
        // 720p YUV at 60 with manual exposure. Prefer it only when the
        // reported timings show a real advantage over 1080p.
        val hd = 1280 to 720
        val fullHd = 1920 to 1080
        val qhd = 2560 to 1440
        val uhd = 3840 to 2160
        val limit = 1_010_000_000L / 60
        val preferHd = !preferHighRes && manualShort && (minDurationNs[fullHd] ?: 0L) > limit &&
            (minDurationNs[hd] ?: 0L) in 1..limit
        fun addModes(sizes: List<Pair<Int, Int>>) {
            for (fps in listOf(60, 45, 30, 24)) {
                val options = ranges.filter { it.high == fps && it.low in 1..fps }
                    .distinct().sortedByDescending { it.low }
                for (size in sizes) {
                    val ns = minDurationNs[size] ?: if (minDurationNs.isEmpty()) 0L else continue
                    if (ns in 0..(1_010_000_000L / fps)) {
                        for (range in options) add(CameraMode(size.first, size.second, range))
                    }
                }
            }
        }
        // Dense grids need enough pixels per module before extra frames help.
        // Try the entire high-resolution tier before any 720p/1080p mode.
        if (preferHighRes) {
            addModes(listOf(qhd, uhd))
            if (qhd in minDurationNs || minDurationNs.isEmpty()) add(CameraMode(2560, 1440, null))
            if (uhd in minDurationNs) add(CameraMode(3840, 2160, null))
            addModes(listOf(fullHd))
            addModes(listOf(hd))
        } else {
            addModes(if (preferHd) listOf(hd, fullHd) else listOf(fullHd, hd))
        }
        // Keep the original 1080p preference if HAL metadata is incomplete.
        // A bare ImageAnalysis builder may otherwise select only 640×480.
        if (preferHd) add(CameraMode(1280, 720, null))
        add(CameraMode(1920, 1080, null))
        add(CameraMode(0, 0, null))
    }

    /** Leave capacity for bursts. Under load, expand immediately, and
     * only park workers when the measured 95th percentile permits it. */
    fun workers(max: Int, heat: HeatLevel, fps: Int, p95Ms: Int, dropPct: Int): Int {
        if (heat == HeatLevel.NORMAL || dropPct >= 5 || p95Ms <= 0) return max
        val scale = if (heat == HeatLevel.WARM) 1.55 else 1.25
        return (ceil(fps.coerceAtLeast(24) * p95Ms / 1000.0 * scale).toInt() + 1)
            .coerceIn(minOf(2, max), max)
    }

    fun advice(heat: HeatLevel, fps: Int, target: Int, dropPct: Int, decoded: Long, novel: Long, tracked: Int, white: Int? = null): String =
        when {
            heat == HeatLevel.CRITICAL -> "温度过高，已暂停相机。降温后会自动继续。"
            heat == HeatLevel.HOT -> "设备过热，已柔和降档帧率以保稳。建议发送端同步降至 30 fps。"
            dropPct >= 15 -> "解码跟不上采集，已跳过部分画面。若持续出现，请减少同屏码数。"
            decoded < 4 && white != null && white < 90 -> "画面偏暗，请调高发送屏亮度或切回自动曝光。"
            fps > 0 && target > 0 && fps < target * 0.7 -> "采集帧率偏低，可将发送端调至 $fps fps。"
            decoded > 25 && novel * 12 < decoded -> "多数码已收过，可引导发送端从首个缺块补播。"
            fps >= 20 && (decoded < 4 || tracked == 0) -> "请点击画面对焦、减少反光，并让所有码完整入镜。"
            heat == HeatLevel.WARM -> "温度略升，正在温和调节线程与刷新节流。"
            else -> ""
        }
}

/** Fixed-cost writes from parallel workers. A single UI poll every two
 * seconds sorts the bounded sample instead of allocating on every frame. */
internal class DecodeTimings {
    private val times = IntArray(128)
    private var next = 0
    private var used = 0
    @Synchronized fun record(ns: Long) {
        times[next] = ((ns.coerceIn(0, 10_000_000_000L) + 999_999L) / 1_000_000L).toInt()
        next = (next + 1) % times.size
        used = (used + 1).coerceAtMost(times.size)
    }
    @Synchronized fun takeP95(): Int {
        if (used == 0) return 0
        val sample = times.copyOf(used)
        next = 0
        used = 0
        sample.sort()
        return sample[(sample.size * 95 + 99) / 100 - 1]
    }
}

/** Presentation deadlines in display-vsync time. Keep the fractional cadence
 * on a 60/90/120 Hz panel. A long stall never creates a catch-up burst. */
internal class PlaybackClock {
    private var due = 0L
    fun ready(frameNs: Long, fps: Int): Boolean {
        if (frameNs + 500_000 < due) return false
        val period = 1_000_000_000L / fps
        due = if (due == 0L || frameNs - due >= period) frameNs + period else due + period
        return true
    }
}

/** Use completed capture timestamps, independent of PreviewView redraws and
 * CameraX analysis backpressure. Each camera binding has its own counter. */
internal class SensorCadence {
    private var start = 0L
    private var last = 0L
    private var intervals = 0

    @Synchronized fun record(timestampNs: Long) {
        if (timestampNs <= last) return
        if (last == 0L || timestampNs - last > 500_000_000L) {
            start = timestampNs
            intervals = 0
        } else {
            intervals++
        }
        last = timestampNs
    }

    @Synchronized fun sample(): Int? {
        if (intervals == 0) return null
        val duration = last - start
        val fps = ((intervals * 1_000_000_000L + duration / 2) / duration).toInt()
        start = last
        intervals = 0
        return fps
    }
}

/** One bounded stream comparison per foreground session. A successful
 * bind alone cannot tell us whether the device really delivers 60 Hz. */
internal class CameraRateProbe {
    enum class Change { TRY_HD, RESTORE }
    var testingHd = false
        private set
    private var finished = false
    private var slow = 0
    private var warmup = true
    private var baseline = 0.0
    private var trialCodes = 0.0
    private var trialFrames = 0
    private var samples = 0

    fun sample(
        width: Int, target: Int, fps: Int, dropPct: Int, codesPerSecond: Double,
        heat: HeatLevel, canTryHd: Boolean
    ): Change? {
        if (finished) return null
        if (warmup) {
            warmup = false
            return null
        }
        if (testingHd) {
            trialFrames += fps
            trialCodes += codesPerSecond
            if (++samples < 2) return null
            finished = true
            // Prefer optical throughput over camera rate when codes are visible.
            if (width == 1280 && trialFrames >= 2 * 45 &&
                (baseline == 0.0 || trialCodes >= baseline * 0.95)) return null
            testingHd = false
            return Change.RESTORE
        }
        if (target < 55 || heat >= HeatLevel.HOT || width < 1920 ||
            fps !in 20..36 || dropPct >= 5 || !canTryHd) {
            slow = 0
            baseline = 0.0
            return null
        }
        baseline += codesPerSecond
        if (++slow < 2) return null
        testingHd = true
        warmup = true
        return Change.TRY_HD
    }
}
