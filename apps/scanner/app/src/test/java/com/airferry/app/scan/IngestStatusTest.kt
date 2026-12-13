package com.airferry.app.scan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class IngestStatusTest {
    @Test
    fun unpacksNativeStatusBits() {
        val word = (1234L shl 32) or (17L shl 8) or 0b11L
        val status = requireNotNull(ReceiverSessionManager.IngestStatus.unpack(word))

        assertTrue(status.complete)
        assertTrue(status.accepted)
        assertEquals(17, status.mismatchStreak)
        assertEquals(1234, status.receivedSymbols)
    }

    @Test
    fun rejectsNativeErrorSentinel() {
        assertNull(ReceiverSessionManager.IngestStatus.unpack(-1L shl 32))
        val status = requireNotNull(ReceiverSessionManager.IngestStatus.unpack(0L))
        assertFalse(status.complete)
        assertFalse(status.accepted)
    }

    @Test
    fun acceptedRootRefreshesFrozenManifestWithoutDiscardingDuplicateFrames() {
        var reads = 0
        var accepted = true
        var symbolSize = 1400
        val manager = ReceiverSessionManager(
            createReceiver = { 1L },
            ingestReceiver = { _, _ -> if (accepted) 2L else 0L },
            readSnapshot = {
                reads++
                """{"meta_confirmed":true,"symbol_size":$symbolSize,"entries":[{"path":"test.bin"}]}"""
            }
        )
        val root = byteArrayOf(0x41, 0x46, 2, 1)
        manager.ingest(root)
        assertEquals("test.bin", manager.fileName())
        assertEquals(1400, manager.symbolSizeBytes())
        accepted = false
        manager.ingest(root)
        manager.snapshot()
        assertEquals(1, reads)
        accepted = true
        manager.ingest(byteArrayOf(0x41, 0x46, 2, 3))
        manager.snapshot()
        assertEquals(1, reads)
        symbolSize = 1432
        manager.ingest(root)
        assertEquals("test.bin", manager.fileName())
        assertEquals(1432, manager.symbolSizeBytes())
        assertEquals(2, reads)
    }

    @Test
    fun destroyedManagerCannotBeResumed() {
        val manager = ReceiverSessionManager()
        manager.destroy()

        // This must return before touching NativeBridge: the unit-test process
        // deliberately has no Android JNI library loaded.
        assertFalse(manager.resume(byteArrayOf(1), intArrayOf()))
        assertFalse(manager.isInitialized)
    }
}
