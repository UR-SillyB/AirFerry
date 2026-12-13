package com.airferry.app.scan

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class CacheCleanupTest {
    @get:Rule
    val tmp = TemporaryFolder()

    @Test
    fun startupPurgeKeepsCommitFailureCopiesAndDeletesInterruptedAttempts() {
        val root = tmp.newFolder("af2-entry-stage")
        val interrupted = java.io.File(root, "interrupted").apply { mkdirs() }
        java.io.File(interrupted, "member.partial").writeBytes(byteArrayOf(1))
        val preserved = java.io.File(root, "preserved").apply { mkdirs() }
        val recovered = java.io.File(preserved, "member.partial").apply {
            writeBytes(byteArrayOf(2, 3))
        }
        PendingRecoveryStore.persist(
            preserved,
            listOf(ContentStore.PutFileRequest(
                "member.bin", recovered, expectedSize = 2, stableEntryId = "retry-0",
            )),
        )
        val legacyFlatTemp = java.io.File(root, "legacy.partial").apply {
            writeBytes(byteArrayOf(4))
        }
        val committedShell = java.io.File(root, "committed-shell").apply { mkdirs() }
        val consumed = java.io.File(committedShell, "member.partial").apply {
            writeBytes(byteArrayOf(5))
        }
        PendingRecoveryStore.persist(
            committedShell,
            listOf(ContentStore.PutFileRequest(
                "done.bin", consumed, expectedSize = 1, stableEntryId = "done-0",
            )),
        )
        consumed.delete()

        assertEquals(3, CacheCleanup.purgeInterruptedEntryStages(root))
        assertFalse(interrupted.exists())
        assertFalse(legacyFlatTemp.exists())
        assertFalse(committedShell.exists())
        assertTrue(recovered.isFile)
        assertTrue(root.isDirectory)
    }

    @Test
    fun pendingManifestRoundTripsLogicalPublicationMetadata() {
        val stage = tmp.newFolder("stage")
        val first = java.io.File(stage, "000000.partial").apply { writeBytes(byteArrayOf(1, 2)) }
        val second = java.io.File(stage, "000001.partial").apply { writeBytes(byteArrayOf(3)) }
        PendingRecoveryStore.persist(stage, listOf(
            ContentStore.PutFileRequest(
                "dir/a.bin", first, kind = "file", bundleId = "bundle-a",
                bundleTitle = "Bundle A", expectedSize = 2, stableEntryId = "attempt-0",
            ),
            ContentStore.PutFileRequest(
                "dir/b.txt", second, kind = "text", bundleId = "bundle-a",
                bundleTitle = "Bundle A", expectedSize = 1, stableEntryId = "attempt-1",
            ),
        ))

        val restored = PendingRecoveryStore.readRequests(stage)!!

        assertEquals(listOf("attempt-0", "attempt-1"), restored.map { it.stableEntryId })
        assertEquals(listOf("dir/a.bin", "dir/b.txt"), restored.map { it.displayName })
        assertEquals(listOf(2L, 1L), restored.map { it.expectedSize })
        assertTrue(restored.all { it.bundleId == "bundle-a" })
    }

    @Test
    fun legacyAf2TransfersMigrateToDurableRootAndOrphansAreSwept() {
        val cache = tmp.newFolder("cache")
        val durable = java.io.File(tmp.root, "files/af2-transfers")
        // Referenced pair → migrated to the durable root.
        java.io.File(cache, "af2-tid1.ledger.jsonl").writeText("{}\n")
        java.io.File(cache, "af2-tid1.partial").writeBytes(byteArrayOf(1, 2, 3))
        // Orphan partial (no ledger sibling) → swept.
        java.io.File(cache, "af2-orphan.partial").writeBytes(byteArrayOf(9))
        // Stray atomic-header temp → swept.
        java.io.File(cache, "af2-tid1.ledger.jsonl.abc.tmp").writeText("x")
        // Unrelated legacy file → untouched by the migration.
        java.io.File(cache, "recovered_old").mkdir()

        val moved = CacheCleanup.migrateLegacyAf2Transfers(cache, durable)

        assertEquals(1, moved)
        assertTrue(java.io.File(durable, "af2-tid1.ledger.jsonl").isFile)
        assertArrayEquals(byteArrayOf(1, 2, 3), java.io.File(durable, "af2-tid1.partial").readBytes())
        assertFalse(java.io.File(cache, "af2-tid1.ledger.jsonl").exists())
        assertFalse(java.io.File(cache, "af2-orphan.partial").exists())
        assertFalse(java.io.File(cache, "af2-tid1.ledger.jsonl.abc.tmp").exists())
        assertTrue(java.io.File(cache, "recovered_old").isDirectory)
    }

    @Test
    fun legacyLedgerAlreadyOwnedByDurableRootIsDropped() {
        val cache = tmp.newFolder("cache")
        val durable = java.io.File(tmp.root, "durable").apply { mkdirs() }
        java.io.File(cache, "af2-tid2.ledger.jsonl").writeText("legacy\n")
        java.io.File(durable, "af2-tid2.ledger.jsonl").writeText("durable\n")

        val moved = CacheCleanup.migrateLegacyAf2Transfers(cache, durable)

        assertEquals(0, moved)
        assertEquals("durable\n", java.io.File(durable, "af2-tid2.ledger.jsonl").readText())
        // The duplicate legacy copy is swept, never merged.
        assertFalse(java.io.File(cache, "af2-tid2.ledger.jsonl").exists())
    }
}
