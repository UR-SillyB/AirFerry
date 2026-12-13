package com.airferry.app.send

import android.content.ContentResolver
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * P0-2 regression: an async staging failure must be latched and reported via
 * [QrPull.Failed] — the render loop can never fall back into the old
 * NOT_STAGED → PendingStaging → retry cycle that spun at the 8 ms poll
 * interval forever (deleted file / IO error / hash check / OOM), and a
 * deliberate retirement must never surface as a failure.
 *
 * Pure JVM: the stub ContentResolver is never touched on the failure path
 * (the staging pass dies on its first guard) and no JNI is involved —
 * `NativeBridge` is only loaded by code paths these tests never reach.
 */
class SenderStagingFailureTest {

    /** Never used on the failure path; the mockable android.jar turns the
     *  framework stub constructor into a no-op. */
    private fun stubResolver(): ContentResolver = object : ContentResolver(null) {}

    @Test
    fun stagingFailureSurfacesAsQrPullFailedAndRetriesStop() {
        val manager = SenderSessionManager(stubResolver())
        try {
            // No plan/handle was ever built: the staging task fails
            // immediately — a real error P0-2 requires to be latched.
            manager.requestStaging(0)

            val failed = awaitFailed(manager)
            assertNotNull("a staging failure must surface as QrPull.Failed", failed)
            assertTrue(
                "Failed must carry the formatted failure message",
                failed!!.message.isNotEmpty()
            )

            // Once latched, EVERY later pull keeps reporting the failure:
            // the render loop can never spin on PendingStaging again.
            repeat(5) {
                assertTrue("latched failure must be stable", manager.nextQr() is QrPull.Failed)
            }

            // Retries are stopped: re-arming a failed chunk is a no-op and
            // cannot clear or replace the latched error.
            manager.requestStaging(0)
            manager.requestStaging(1)
            assertTrue(manager.nextQr() is QrPull.Failed)
        } finally {
            manager.destroy()
        }
    }

    @Test
    fun retiredSenderNeverReportsStagingFailure() {
        val manager = SenderSessionManager(stubResolver())
        try {
            // A retired sender must not stage or report anything: the pull
            // keeps failing the "sender not built" check instead of ever
            // surfacing a QrPull.Failed (a deliberate stop is not a failure).
            manager.requestAbort()
            manager.requestStaging(0)
            repeat(20) {
                try {
                    val pull = manager.nextQr()
                    assertFalse("retirement must not latch QrPull.Failed", pull is QrPull.Failed)
                } catch (_: IllegalStateException) {
                    // "sender not built" — expected: nothing was latched.
                }
                Thread.sleep(2)
            }
        } finally {
            manager.destroy()
        }
    }

    /** Poll [SenderSessionManager.nextQr] until it reports a failure. While
     *  the staging task is still in flight the pull throws
     *  IllegalStateException("sender not built") — that is not a failure. */
    private fun awaitFailed(
        manager: SenderSessionManager,
        timeoutMs: Long = 5_000
    ): QrPull.Failed? {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            try {
                val pull = manager.nextQr()
                if (pull is QrPull.Failed) return pull
            } catch (_: IllegalStateException) {
                // staging task still in flight.
            }
            Thread.sleep(5)
        }
        return null
    }
}