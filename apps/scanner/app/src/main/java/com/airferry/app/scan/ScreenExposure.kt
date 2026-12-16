package com.airferry.app.scan

import java.nio.ByteBuffer

internal enum class ExposureMode { ADAPTIVE, SHORT, AUTO }

/** Per camera binding. Sample the bright modules, not the room around the screen. */
internal class ScreenExposure {
    @Volatile var shutterNs = 0L
    @Volatile var sensorIso = 0
    var isoLimit = 1600
    private val bins = IntArray(256)
    private var frames = 0
    private var total = 0

    @Synchronized fun record(y: ByteBuffer, width: Int, height: Int, stride: Int) {
        if (width < 32 || height < 32 || stride < width ||
            (height - 1L) * stride + width > y.remaining()) return
        bins.fill(0)
        for (row in 0 until 16) {
            val base = y.position() + ((8 + row) * height / 32) * stride
            for (col in 0 until 16) {
                bins[y.get(base + (8 + col) * width / 32).toInt() and 255]++
            }
        }
        var remaining = 26
        for (v in 255 downTo 0) {
            remaining -= bins[v]
            if (remaining <= 0) {
                total += v
                frames++
                break
            }
        }
    }

    @Synchronized fun sample(): Int? {
        val white = if (frames > 0) total / frames else null
        frames = 0
        total = 0
        return white
    }

    var iso = ScanTuning.SHORT_EXPOSURE_ISO
        private set
    var reduceAe = false
        private set

    var adaptiveShort = false
        private set
    private var gridTrial: Boolean? = null
    private var baseline = 0.0
    private var poorWindows = 0
    private var cooldown = 0

    fun reset() {
        adaptiveShort = false
        gridTrial = null
        baseline = 0.0
        poorWindows = 0
        cooldown = 0
        sample()
        iso = ScanTuning.SHORT_EXPOSURE_ISO
        reduceAe = false
    }

    // Compare decoded symbols per second, including the cost of dropped frames.
    // No change to the camera binding or receiver when switching shutter.
    fun adapt(white: Int, grid: Boolean, tracked: Int, codes: Long, frames: Long,
              elapsedMs: Long, manualAvailable: Boolean): Boolean {
        val rate = codes * 1000.0 / elapsedMs.coerceAtLeast(1)
        if (adaptiveShort) {
            if (codes > 0 && gridTrial != null && gridTrial != grid) {
                reset()
                return true
            }
            if (codes > 0 && gridTrial == null) {
                gridTrial = grid
                baseline = rate
            }
            val poor = codes == 0L || rate < baseline * 0.8
            poorWindows = if (poor) poorWindows + 1 else 0
            if (!manualAvailable || (white < 70 && codes == 0L) || poorWindows >= 2) {
                reset()
                cooldown = 5
                return true
            }
            return adjust(white, true, codes)
        }
        // Avoid changing a successful fast AE exposure. QR only needs a trial
        // when detected tiles are frequently missed. Allow blind acquisition
        // after a long-shutter AE compensation attempt failed.
        val missed = codes < frames * tracked.coerceAtLeast(1) * 0.85
        val candidate = if (codes > 0) grid || missed else reduceAe
        if (cooldown > 0) cooldown--
        else if (manualAvailable && candidate && shutterNs >= 5_000_000L && white >= 105) {
            val gain = sensorIso * (shutterNs.toDouble() / ScanTuning.SHORT_EXPOSURE_NS)
            // Estimate the white level at the maximum usable gain. Ignore the
            // limited-range Y pedestal when scaling the signal.
            if (gain > isoLimit && 16 + (white - 16) * isoLimit / gain < 70) {
                return adjust(white, false, codes)
            }
            if (sensorIso > 0) iso = gain.toInt().coerceIn(100, isoLimit)
            gridTrial = if (codes > 0) grid else null
            baseline = rate
            adaptiveShort = true
            return true
        }
        return adjust(white, false, codes)
    }

    // Called every two seconds. Keep the short shutter fixed and bound gain noise.
    fun adjust(white: Int, manual: Boolean, codes: Long): Boolean {
        if (manual) {
            val next = when {
                white < 105 -> minOf(iso * 2, isoLimit)
                white >= 242 -> maxOf(iso / 2, 100)
                else -> iso
            }
            if (next == iso) return false
            iso = next
        } else {
            val next = when {
                white < 105 -> false
                codes == 0L && white >= 165 && shutterNs >= 8_000_000L -> true
                else -> reduceAe
            }
            if (next == reduceAe) return false
            reduceAe = next
        }
        return true
    }
}
