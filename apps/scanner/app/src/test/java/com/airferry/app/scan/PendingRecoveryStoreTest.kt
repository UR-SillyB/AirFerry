package com.airferry.app.scan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * Eviction policy for staging attempts that survive [PendingRecoveryStore.retryAll]:
 * age cap + total-capacity cap, so permanently-failed recoveries cannot grow
 * the disk without limit.
 */
class PendingRecoveryStoreTest {
    @get:Rule
    val tmp = TemporaryFolder()

    /** Create one staging attempt holding [bytes] bytes, aged [ageMs] into
     *  the past (relative to the stage root under the temp folder). */
    private fun stage(name: String, bytes: Int, ageMs: Long): File {
        val root = File(tmp.root, PendingRecoveryStore.STAGE_ROOT).apply { mkdirs() }
        val dir = File(root, name).apply { mkdirs() }
        File(dir, "member.partial").writeBytes(ByteArray(bytes))
        dir.setLastModified(System.currentTimeMillis() - ageMs)
        return dir
    }

    private fun stageRoot(): File = File(tmp.root, PendingRecoveryStore.STAGE_ROOT)

    @Test
    fun ageCapEvictsStaleAttemptsOnly() {
        val fresh = stage("fresh", 100, ageMs = 0)
        val stale = stage("stale", 200, ageMs = PendingRecoveryStore.MAX_STAGE_AGE_MS + 60_000)

        val reclaimed = PendingRecoveryStore.evictStaleStages(
            stageRoot(),
            maxAgeMs = PendingRecoveryStore.MAX_STAGE_AGE_MS,
            maxRootBytes = Long.MAX_VALUE,
        )

        assertEquals(200L, reclaimed)
        assertFalse(stale.exists())
        assertTrue(fresh.exists())
    }

    @Test
    fun capacityCapEvictsOldestFirst() {
        val old = stage("old", 300, ageMs = 30_000)
        stage("mid", 300, ageMs = 20_000)
        val fresh = stage("fresh", 300, ageMs = 10_000)

        // Total 900 > 400 budget: oldest-first removals must bring it within.
        val reclaimed = PendingRecoveryStore.evictStaleStages(
            stageRoot(), maxAgeMs = 0, maxRootBytes = 400
        )

        assertEquals(600L, reclaimed) // old + mid evicted; 300 remaining fits
        assertFalse(old.exists())
        assertTrue(fresh.exists())
    }

    @Test
    fun unknownTimestampsAreNeverEvictedByAge() {
        val root = stageRoot().apply { mkdirs() }
        val dir = File(root, "unknown-age").apply { mkdirs() }
        File(dir, "member.partial").writeBytes(ByteArray(50))
        dir.setLastModified(0) // unknown timestamp — treat as fresh

        val reclaimed = PendingRecoveryStore.evictStaleStages(
            root, maxAgeMs = 1_000, maxRootBytes = Long.MAX_VALUE
        )

        assertEquals(0L, reclaimed)
        assertTrue(dir.exists())
    }

    @Test
    fun missingOrEmptyRootIsANoOp() {
        assertEquals(0L, PendingRecoveryStore.evictStaleStages(File(tmp.root, "nope")))
        assertEquals(0L, PendingRecoveryStore.evictStaleStages(stageRoot()))
        assertFalse(stageRoot().exists())
    }
}