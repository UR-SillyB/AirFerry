package com.airferry.app.scan

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class TransferMaintenanceTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test
    fun activeReceiverPreventsCleanupUntilClosed() {
        val spill = File(tmp.root, "af2-active.partial").apply { writeText("retained") }
        val lease = TransferMaintenance.acquire { false }!!
        try {
            assertFalse(TransferMaintenance.whenIdle { Af2LedgerStore.discardAllPending(tmp.root) })
            assertTrue(spill.exists())
        } finally {
            lease.close()
        }
        assertTrue(TransferMaintenance.whenIdle { Af2LedgerStore.discardAllPending(tmp.root) })
        assertFalse(spill.exists())
    }

    @Test
    fun successorWaitsForCloseAndStaleOwnerCannotReleaseIt() {
        val first = TransferMaintenance.acquire { false }!!
        val executor = Executors.newSingleThreadExecutor()
        val waiting = CountDownLatch(1)
        var second: TransferMaintenance.Lease? = null
        try {
            val future = executor.submit<TransferMaintenance.Lease?> {
                waiting.countDown()
                TransferMaintenance.acquire { false }
            }
            assertTrue(waiting.await(2, TimeUnit.SECONDS))
            assertFalse(future.isDone)
            first.close()
            second = future.get(2, TimeUnit.SECONDS)
            assertNotNull(second)
            first.close()
            assertFalse(TransferMaintenance.whenIdle { fail("new owner still active") })
        } finally {
            first.close()
            second?.close()
            executor.shutdownNow()
        }
        assertTrue(TransferMaintenance.whenIdle {})
    }

    @Test
    fun cancelledWaitingReceiverCannotBlockTeardown() {
        val first = TransferMaintenance.acquire { false }!!
        val executor = Executors.newSingleThreadExecutor()
        val closing = java.util.concurrent.atomic.AtomicBoolean(false)
        val entered = CountDownLatch(1)
        try {
            val future = executor.submit<TransferMaintenance.Lease?> {
                TransferMaintenance.acquire {
                    entered.countDown()
                    closing.get()
                }
            }
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            closing.set(true)
            assertNull(future.get(2, TimeUnit.SECONDS))
            assertFalse(TransferMaintenance.whenIdle {})
        } finally {
            closing.set(true)
            first.close()
            executor.shutdownNow()
        }
    }

    @Test
    fun cancelledReceiverDoesNotAcquireOwnership() {
        val first = TransferMaintenance.acquire { false }!!
        try {
            assertNull(TransferMaintenance.acquire { true })
            assertFalse(TransferMaintenance.whenIdle {})
        } finally {
            first.close()
        }
    }

    @Test
    fun closedSpillCannotUnlinkOrWriteSuccessorsFile() {
        val old = ChunkSpillStore(tmp.root, "handoff")
        old.write(0, 4, byteArrayOf(1, 2, 3, 4))
        old.close()
        val path = File(tmp.root, "af2-handoff.partial")
        assertTrue(path.exists())
        val current = ChunkSpillStore(tmp.root, "handoff")
        try {
            assertArrayEquals(byteArrayOf(1, 2, 3, 4), current.readRange(0, 4))
            current.write(0, 4, byteArrayOf(5, 6, 7, 8))
            old.discard()
            assertTrue(path.exists())
            assertArrayEquals(byteArrayOf(5, 6, 7, 8), current.readRange(0, 4))
            assertThrows(IllegalStateException::class.java) { old.write(0, 4, byteArrayOf(0)) }
            assertThrows(IllegalStateException::class.java) { old.readRange(0, 1) }
        } finally {
            current.close()
        }
        assertTrue(path.exists())
    }

    @Test
    fun startupTaskGivesUpAfterBoundedLeaseWait() {
        val first = TransferMaintenance.acquire { false }!!
        val executor = Executors.newSingleThreadExecutor()
        val ran = java.util.concurrent.atomic.AtomicBoolean(false)
        try {
            val task = TransferMaintenance.startupTask(leaseWaitMs = 200) { ran.set(true) }
            val future = executor.submit(task)
            // The bounded wait must finish (and skip the action) even though
            // the scanner lease never closes — a long-lived scan session must
            // not starve startup maintenance forever.
            future.get(5, TimeUnit.SECONDS)
            assertFalse("action must not run while the lease is held", ran.get())
            // The startup barrier must be released even after the skip, so a
            // stale startupPending can never block later lease acquisition.
            first.close()
            val second = TransferMaintenance.acquire { false }
            assertNotNull(second)
            second!!.close()
        } finally {
            first.close()
            executor.shutdownNow()
        }
        // With no lease held, a fresh startup task runs promptly.
        val ranFresh = java.util.concurrent.atomic.AtomicBoolean(false)
        TransferMaintenance.startupTask(leaseWaitMs = 2_000) { ranFresh.set(true) }.run()
        assertTrue(ranFresh.get())
    }

    @Test
    fun startupTaskRunsWhenLeaseReleasedWithinWait() {
        val first = TransferMaintenance.acquire { false }!!
        val executor = Executors.newSingleThreadExecutor()
        val ran = java.util.concurrent.atomic.AtomicBoolean(false)
        try {
            val task = TransferMaintenance.startupTask(leaseWaitMs = 10_000) { ran.set(true) }
            val future = executor.submit(task)
            Thread.sleep(150) // let the task reach lock.wait()
            first.close()     // notifyAll wakes it; the action must now run
            future.get(5, TimeUnit.SECONDS)
            assertTrue(ran.get())
        } finally {
            first.close()
            executor.shutdownNow()
        }
    }
}
