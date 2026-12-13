package com.airferry.app.scan

import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.*
import org.junit.Test

class PackedCodesTest {
    @Test fun coordinatesRoundTripAcrossAll1080pPixelPositions() {
        val b = ByteBuffer.allocate(25).order(ByteOrder.LITTLE_ENDIAN)
        b.putInt(1).putInt(1).put(42)
        for (x in 0..1920) {
            b.position(9)
            b.putInt(x).putInt(960).putInt(1919).putInt(1080)
            val item = PackedCodes.parse(b.array()).single()
            assertArrayEquals(intArrayOf(x, 960, 1919, 1080), item.bbox)
            assertArrayEquals(byteArrayOf(42), item.payload)
        }
    }

    @Test fun fourAndSixCodeFramesReachTrackerWithoutCoordinateLoss() {
        for (count in listOf(4, 6)) {
            val b = ByteBuffer.allocate(4 + count * 50).order(ByteOrder.LITTLE_ENDIAN)
            b.putInt(count)
            val expected = IntArray(count * 4)
            repeat(count) { i ->
                val x = 192 + 400 * (i % (count / 2))
                val y = 153 + 387 * (i / (count / 2))
                b.putInt(30).put(ByteArray(30))
                val box = intArrayOf(x, y, x + 375, y + 375)
                box.forEach { b.putInt(it) }
                box.copyInto(expected, i * 4)
            }
            val tracker = QrTrackingPolicy { state, op, n ->
                if (op != 0) state.copyInto(state, 6, 70, 70 + 4 * n)
                n
            }
            tracker.observe(PackedCodes.parse(b.array()), full = true)
            assertArrayEquals(expected, tracker.plan())
        }
    }

    @Test fun truncatedAndOversizeLengthsAreIgnored() {
        val b = ByteBuffer.allocate(24).order(ByteOrder.LITTLE_ENDIAN)
        for (len in listOf(1, -1, Int.MAX_VALUE)) {
            b.clear()
            b.putInt(1).putInt(len)
            assertTrue(PackedCodes.parse(b.array()).isEmpty())
        }
    }
}
