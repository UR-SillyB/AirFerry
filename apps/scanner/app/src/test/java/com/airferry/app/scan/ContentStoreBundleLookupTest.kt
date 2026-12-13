package com.airferry.app.scan

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * P2 regression companion: ReceiveBundleActivity resolves its members by
 * `BUNDLE_ID` from the ContentStore index instead of receiving up to 4096
 * members as Intent string-array extras (Binder TransactionTooLargeException).
 *
 * [ContentStore.membersOfBundle] is the pure half of that lookup: it must
 * return every member of the bundle in index (commit) order and stay linear
 * at large member counts. Pure JVM — no Context, no filesystem.
 */
class ContentStoreBundleLookupTest {

    private fun entry(
        id: String,
        name: String,
        bundleId: String?,
        size: Long = 7L,
    ) = ContentStore.Entry(
        id = id,
        name = name,
        hash = "ab".repeat(32),
        size = size,
        crcHex = "unknown",
        crcUnknown = true,
        kind = "file",
        createdAt = 0L,
        bundleId = bundleId,
        bundleTitle = bundleId?.let { "发送_0101_000000" },
    )

    @Test
    fun lookupByBundleIdReturnsAllMembersInIndexOrder() {
        // Index order interleaves bundles and top-level files, exactly like
        // loadIndex() yields after several commits.
        val index = listOf(
            entry("t1", "top1.txt", null),
            entry("b1-0", "dir/a.txt", "bundle-1"),
            entry("t2", "top2.txt", null),
            entry("b1-1", "dir/b.txt", "bundle-1"),
            entry("b2-0", "c.txt", "bundle-2"),
            entry("b1-2", "dir/sub/c.txt", "bundle-1"),
        )
        val members = ContentStore.membersOfBundle(index, "bundle-1")
        assertEquals(
            "bundle order is the index (commit) order",
            listOf("dir/a.txt", "dir/b.txt", "dir/sub/c.txt"),
            members.map { it.name },
        )
        assertEquals(listOf("b1-0", "b1-1", "b1-2"), members.map { it.id })
        assertTrue(members.all { it.bundleId == "bundle-1" })
    }

    @Test
    fun largeBundleLookupReturnsEveryMemberInOrder() {
        // 4096 members — the max bundle size that used to blow up the Binder
        // transaction when shipped as parallel Intent string arrays.
        val count = 4096
        val index = ArrayList<ContentStore.Entry>(count + 2)
        index.add(entry("top", "top.txt", null))
        repeat(count) { i -> index.add(entry("e-$i", "member-$i.bin", "big-bundle")) }
        index.add(entry("other", "other.txt", "other-bundle"))

        val members = ContentStore.membersOfBundle(index, "big-bundle")
        assertEquals(count, members.size)
        assertEquals(
            "all 4096 members must come back in commit order",
            (0 until count).map { "member-$it.bin" },
            members.map { it.name },
        )
        assertTrue(members.all { it.bundleId == "big-bundle" })
        // Top-level entries and foreign bundles never leak into the result.
        assertTrue(members.none { it.id == "top" || it.id == "other" })
    }

    @Test
    fun unknownOrBlankBundleIdYieldsEmptyList() {
        val index = listOf(entry("e", "a.txt", "b1"))
        assertEquals(emptyList<ContentStore.Entry>(), ContentStore.membersOfBundle(index, "nope"))
        assertEquals(emptyList<ContentStore.Entry>(), ContentStore.membersOfBundle(index, ""))
        // Top-level (bundleId == null) entries must never match a bundle id.
        val topLevel = listOf(entry("t", "t.txt", null))
        assertEquals(emptyList<ContentStore.Entry>(), ContentStore.membersOfBundle(topLevel, "null"))
    }
}