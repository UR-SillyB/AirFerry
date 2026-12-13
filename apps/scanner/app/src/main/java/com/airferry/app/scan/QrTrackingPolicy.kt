package com.airferry.app.scan

/** FAST ABI 2 workspace per camera. Hold this lock for tracking decisions
 * only. Each worker decodes against an immutable snapshot outside the lock. */
internal class QrTrackingPolicy(
    private val step: (IntArray, Int, Int) -> Int = { state, op, n -> ZxingDecoder.track(state, op, n) },
) {
    private companion object {
        const val HEADER = 6
        const val LIMIT = 18
        const val INPUT = HEADER + LIMIT * 4
    }
    private val state = IntArray(INPUT + LIMIT * 4)
    @Volatile var boxes: IntArray? = null
        private set

    @Synchronized fun plan(): IntArray? = if (step(state, 0, 0) == 0) boxes else null

    @Synchronized fun observe(results: List<ZxingDecoder.MultiResult>, full: Boolean) {
        val n = minOf(results.size, LIMIT)
        for (i in 0 until n) results[i].bbox.copyInto(state, INPUT + 4 * i, 0, 4)
        val count = step(state, if (full) 2 else 1, n)
        boxes = if (count in 1..LIMIT) state.copyOfRange(HEADER, HEADER + 4 * count) else null
    }
}
