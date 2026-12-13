package com.airferry.app.scan

/** The camera producer samples occupancy before copying the next Y plane.
 * Keep the cheaper path briefly across bursts of simultaneous worker polls. */
internal class DecodePressure(private val capacity: Int) {
    @Volatile private var until = Long.MIN_VALUE

    fun sample(freeSlots: Int, now: Long = System.nanoTime()) {
        if (freeSlots <= capacity / 2) until = now + 250_000_000L
    }

    fun active(now: Long = System.nanoTime()): Boolean {
        val deadline = until
        return deadline != Long.MIN_VALUE && deadline - now > 0
    }
}
