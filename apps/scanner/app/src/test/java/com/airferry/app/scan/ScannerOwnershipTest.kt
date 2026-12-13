package com.airferry.app.scan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScannerOwnershipTest {
    @Test
    fun staleGenerationCannotAcquireOrEnable() {
        val ownership = ScannerOwnership()
        val first = ownership.start()
        ownership.stop()
        assertFalse(ownership.isCurrent(first))
        val second = ownership.start()
        assertNotEquals(first, second)
        assertTrue(ownership.isCurrent(second))
    }

    @Test
    fun publicationLifecycleSeparatesQueuedFromPublished() {
        val publication = ReceivePublication<String>()
        assertFalse(publication.blocksIngest())
        val ticket = publication.enqueue()!!
        assertTrue(publication.blocksIngest())
        assertNull(publication.takeForDisplay())

        publication.finish(ticket, "result")
        assertEquals("result", publication.takeForDisplay())
        // Showing is not idle: nothing new may enqueue until the result returns.
        assertNull(publication.enqueue())
        assertTrue(publication.returnedFromResult())
        assertFalse(publication.blocksIngest())
    }

    @Test
    fun lateFailureCannotTouchNewerTicket() {
        val publication = ReceivePublication<String>()
        val old = publication.enqueue()!!
        publication.fail(old) // Failed blocks a fresh receive until reopened.
        assertTrue(publication.blocksIngest())
        publication.reopen()
        assertFalse(publication.blocksIngest())

        val next = publication.enqueue()!!
        publication.fail(old) // stale ticket: must be ignored
        assertTrue(publication.blocksIngest())
        publication.finish(next, "ok")
        assertEquals("ok", publication.takeForDisplay())
    }

    @Test
    fun failedPublicationCanBeRetriedWithoutLosingTheQueuedState() {
        val publication = ReceivePublication<String>()
        val ticket = publication.enqueue()!!
        publication.fail(ticket, retry = true) // transient: back to Idle
        assertFalse(publication.blocksIngest())
        val retry = publication.enqueue()!!
        publication.fail(retry) // durable failure: retained until reopen
        assertTrue(publication.blocksIngest())
        assertNull(publication.enqueue())
    }

    @Test
    fun failReportsOwnershipAndSettlesOnlyTheMatchingQueuedTicket() {
        val publication = ReceivePublication<String>()
        val ticket = publication.enqueue()!!
        assertTrue(publication.isOwned(ticket))
        assertTrue(publication.fail(ticket)) // matched Queued -> transitioned
        assertFalse(publication.fail(ticket)) // already settled: not a fresh owner
        assertFalse(publication.isOwned(ticket))

        publication.reopen()
        val next = publication.enqueue()!!
        assertNotEquals(ticket, next)
        assertTrue(publication.fail(next, retry = true)) // Queued -> Idle
        assertEquals(ReceivePublication.State.Idle, publication.state)
        assertFalse(publication.fail(next)) // no longer Queued
    }

    @Test
    fun staleFailAfterResetIsRejectedAndLeavesTheFreshSessionAlone() {
        val publication = ReceivePublication<String>()
        val ticket = publication.enqueue()!!
        // 重扫 while the recovery ticket is still in flight: reset invalidates
        // the ticket without settling it.
        publication.reset()
        assertFalse(publication.isOwned(ticket))
        // The stale recovery task's fail must report "not mine" …
        assertFalse(publication.fail(ticket))
        // … and must not disturb the fresh Idle state (ingest stays open).
        assertEquals(ReceivePublication.State.Idle, publication.state)
        assertFalse(publication.blocksIngest())
        // A newer completion still owns the publication and settles normally.
        val next = publication.enqueue()!!
        assertNotEquals(ticket, next)
        assertTrue(publication.isOwned(next))
        assertTrue(publication.fail(next))
        assertEquals(ReceivePublication.State.Failed, publication.state)
    }
}
