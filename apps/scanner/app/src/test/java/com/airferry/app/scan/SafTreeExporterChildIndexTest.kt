package com.airferry.app.scan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * P2 regression: exporting N distinct files into the same SAF directory must
 * list that directory ONCE, not once per unseen name. The old `findChild`
 * re-ran a full `ContentResolver.query()` for every name missing from the
 * cache — a 4096-member bundle exported into one folder scanned ~8.39M
 * cursor rows (O(N²)).
 *
 * Pure JVM: [SafTreeExporter.ChildIndex] is generic over the parent key and
 * the child value, so the scan-once policy is exercised without
 * android.net.Uri / DocumentsContract / ContentResolver.
 */
class SafTreeExporterChildIndexTest {

    @Test
    fun manyDistinctMissesUnderOneParentTriggerASingleListing() {
        var listings = 0
        val index = SafTreeExporter.ChildIndex<String, String>()
        // What the provider already contains; every requested leaf is new,
        // so every lookup is a cache miss that must NOT re-query.
        val existing = (0 until 4096).associate { "existing-$it.bin" to "uri-$it" }
        repeat(4096) { i ->
            val found = index.getOrScan("parent", "new-$i.bin") {
                listings++
                existing
            }
            assertNull("a brand-new name must not resolve", found)
        }
        assertEquals("4096 misses must list the parent exactly once", 1, listings)
    }

    @Test
    fun checkingAndAddingManyLeavesUnderOneParentStillListsOnce() {
        var listings = 0
        val index = SafTreeExporter.ChildIndex<String, String>()
        val existing = (0 until 4000).associate { "old-$it.bin" to "uri-$it" }
        // Mirrors the copyAll loop: a uniqueLeafName-style existence check
        // per member, then an insert of the freshly created document.
        repeat(4096) { i ->
            val name = "f$i.bin"
            assertNull(index.getOrScan("dir", name) { listings++; existing })
            index.names("dir")[name] = "created-$i"
        }
        assertEquals("one listing total for 4096 check+add rounds", 1, listings)
        // In-run insertions stay visible without any further listing.
        assertEquals("created-0", index.getOrScan("dir", "f0.bin") { listings++; existing })
        assertEquals("created-4095", index.names("dir")["f4095.bin"])
        assertEquals(1, listings)
    }

    @Test
    fun failedListingDoesNotMarkTheParentScanned() {
        var listings = 0
        val index = SafTreeExporter.ChildIndex<String, String>()
        repeat(3) {
            // null models a ContentResolver.query() that returned no cursor:
            // the parent must stay unscanned so the next lookup retries
            // instead of caching a bogus empty directory.
            assertNull(index.getOrScan("p", "x.bin") { listings++; null })
        }
        assertEquals("a refused listing must be retried, not cached as empty", 3, listings)
        val listed = mapOf("x.bin" to "uri-x")
        assertEquals("uri-x", index.getOrScan("p", "x.bin") { listings++; listed })
        // After a successful listing the parent stays scanned for good:
        // 3 refused + 1 successful listing, and the "y.bin" miss adds none.
        assertNull(index.getOrScan("p", "y.bin") { listings++; listed })
        assertEquals(4, listings)
    }

    @Test
    fun eachParentIsListedIndependently() {
        var listings = 0
        val index = SafTreeExporter.ChildIndex<String, String>()
        assertEquals("ua", index.getOrScan("a", "1.bin") { listings++; mapOf("1.bin" to "ua") })
        // Second miss under "a": already scanned — no re-listing.
        assertNull(index.getOrScan("a", "2.bin") { listings++; emptyMap() })
        // A different parent gets its own single listing.
        assertEquals("ub", index.getOrScan("b", "1.bin") { listings++; mapOf("1.bin" to "ub") })
        assertEquals(2, listings)
    }

    @Test
    fun freshlyCreatedEmptyDirectoryIsMarkedScannedWithoutListing() {
        var listings = 0
        val index = SafTreeExporter.ChildIndex<String, String>()
        // findOrCreateDirectory marks a newly created (empty) child directory
        // as scanned; the first leaf lookup beneath it must be a map hit.
        index.markScanned("newDir")
        assertNull(index.getOrScan("newDir", "leaf.bin") { listings++; emptyMap() })
        assertEquals(0, listings)
    }
}