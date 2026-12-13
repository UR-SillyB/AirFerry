package com.airferry.app.scan

import org.junit.Assert.*
import org.junit.Test

/** Android adapter tests. The actual shared C++ policy runs in the FAST WASM suite. */
class QrTrackingPolicyTest {
    @Test fun stateIsBoundedAndPublishedHintsRemainImmutableAcrossParallelWorkers() {
        val ops = mutableListOf<Int>()
        val tracker = QrTrackingPolicy { state, op, n ->
            assertEquals(150, state.size)
            ops.add(op)
            if (op == 0) {
                if (state[0] == 0) 1 else 0
            } else {
                state[0] = n
                state.copyInto(state, 6, 78, 78 + 4 * n)
                n
            }
        }
        assertNull(tracker.plan())
        val one = ZxingDecoder.MultiResult(byteArrayOf(), intArrayOf(1, 2, 3, 4))
        tracker.observe(listOf(one), full = true)
        val inflight = tracker.plan()
        tracker.observe(List(20) { one.copy(bbox = intArrayOf(20, 21, 22, 23)) }, full = false)
        assertEquals(72, tracker.plan()?.size)
        assertArrayEquals(one.bbox, inflight)
        assertEquals(listOf(0, 2, 0, 1, 0), ops)
    }
}
