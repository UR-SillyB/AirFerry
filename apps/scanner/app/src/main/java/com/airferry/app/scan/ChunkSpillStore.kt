package com.airferry.app.scan

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile

/**
 * Sparse on-disk staging for completed AF2 chunks — the receiver-side half of
 * the bounded-memory ledger (plan E2).
 *
 * Completed chunks are RAW (post-decode, post-decompress) and fixed-size
 * except the last, so the spill file's layout IS the canonical content
 * stream: chunk `i` lives at byte offset `i * chunkRawSize`. Manifest entries
 * are then sliced straight from the file by offset/size — the full stream
 * never has to exist in memory, and native chunks are evicted as soon as
 * they are spilled ([ReceiverSessionManager.drainLastChunk]).
 *
 * Only ever touched from the ingest thread (the decode pool serializes
 * ingest) and the recovery path that runs under the same lock, so a single
 * [RandomAccessFile] needs no extra synchronization.
 */
class ChunkSpillStore(
    dir: File, transferIdHex: String,
    fresh: Boolean = false,
    private val freeBytes: (File) -> Long = { it.usableSpace },
) {

    private companion object {
        const val MAX_CHUNK_COUNT = 131_072

        /** Pure budget policy, independently testable without filling a disk.
         * Negative/unknown `usableSpace` values fail closed. */
        fun hasWriteBudget(usableSpace: Long, writeBytes: Long): Boolean =
            writeBytes >= 0 && usableSpace >= writeBytes
    }

    private val path: File

    init {
        // The id reaches this path straight from the native snapshot JSON and
        // is written to BEFORE Af2LedgerStore.create applies the same check —
        // so containment must not rest on the core's hex encoding alone.
        // Reject here, where no bytes have been written yet.
        require(transferIdHex.isEmpty() ||
            transferIdHex.matches(Af2LedgerStore.SAFE_TRANSFER_ID)) {
            "invalid AF2 transfer id"
        }
        path = File(dir, "af2-${transferIdHex.ifEmpty { "session" }}.partial")
        // Only AFTER a replacement ledger header is durable. Old ranges must
        // not survive a same-TID geometry correction as apparent crash-gap data.
        if (fresh) RandomAccessFile(path, "rw").use {
            it.setLength(0)
            it.fd.sync()
        }
    }

    private var raf: RandomAccessFile? = null
    private var closed = false

    private fun requireOpen() {
        check(!closed) { "AF2 spill owner is closed" }
    }
    /** Sparse-file length cannot prove which ranges are real (holes read as
     * zeroes), so track chunks known durable this session / from §12 resume. */
    private val knownChunks = mutableSetOf<Int>()

    /** pwrite one completed chunk at its canonical-stream offset + fsync. */
    fun write(index: Int, chunkRawSize: Int, bytes: ByteArray) {
        requireOpen()
        require(index in 0 until MAX_CHUNK_COUNT && chunkRawSize > 0 && bytes.isNotEmpty() &&
            bytes.size <= chunkRawSize) {
            "invalid spill chunk"
        }
        // Free-space preflight only budgets the bytes in THIS write. Using the
        // canonical end offset treated sparse holes as already allocated and
        // refused every write whose preceding ranges had not consumed disk yet;
        // overwriting an existing durable range also does not need the whole
        // transfer's cumulative length again.
        val needed = bytes.size.toLong()
        val dir = path.parentFile
        val available = dir?.let(freeBytes) ?: 0L
        if (!hasWriteBudget(available, needed)) {
            throw IOException(
                "insufficient space for AF2 spill ($available free, $needed needed)"
            )
        }
        // A rewrite can partially damage a previously-good range before an
        // I/O/fsync failure is reported. Withdraw the durable bit up front and
        // restore it only after the complete replacement reaches stable storage.
        knownChunks.remove(index)
        val f = raf ?: RandomAccessFile(path, "rw").also { raf = it }
        f.seek(index.toLong() * chunkRawSize.toLong())
        f.write(bytes)
        // §12 durability invariant: the caller may journal + forget the native
        // chunk only after this returns. Never swallow sync failures here.
        f.fd.sync()
        knownChunks.add(index)
    }

    fun hasChunk(index: Int): Boolean = index in knownChunks

    /** Stop trusting one sparse range while leaving its bytes available as a
     * hash-gated last resort. A re-supplied native chunk can then overwrite it. */
    fun invalidate(index: Int) {
        knownChunks.remove(index)
    }

    fun markResumed(indices: IntArray) {
        requireOpen()
        for (index in indices) knownChunks.add(index)
    }

    /** Current spill size in bytes (0 when nothing was spilled yet). */
    fun length(): Long = raf?.length() ?: if (path.isFile) path.length() else 0L

    /**
     * Read a canonical-stream range. Returns null when the spill is shorter
     * than the requested range end (incomplete spill) — callers then fall
     * back to the in-memory assemble path.
     */
    fun readRange(offset: Long, size: Long): ByteArray? {
        requireOpen()
        if (offset < 0 || size < 0 || size > Int.MAX_VALUE) return null
        if (!path.isFile && raf == null) return null
        // Open read-write even for reads: the cached handle is shared with
        // [write], and a read-only handle cached first would poison every
        // later chunk spill after a resume re-verify.
        val f = raf ?: try {
            RandomAccessFile(path, "rw").also { raf = it }
        } catch (_: Exception) {
            return null
        }
        val fileLength = f.length()
        // Subtraction form is overflow-safe. `offset + size` could wrap and
        // otherwise allow a hostile range to allocate before the read fails.
        if (offset > fileLength || size > fileLength - offset) return null
        val out = ByteArray(size.toInt())
        f.seek(offset)
        var done = 0
        while (done < out.size) {
            val n = f.read(out, done, out.size - done)
            if (n < 0) return null
            done += n
        }
        return out
    }

    /**
     * Copy one canonical-stream range to a file with bounded memory. The
     * destination is replaced atomically from the caller's perspective only
     * after this method returns true; on failure the partial destination is
     * removed.
     */
    fun copyRangeToFile(
        offset: Long,
        size: Long,
        destination: File,
        bufferSize: Int = 1024 * 1024,
        onSha256Hex: ((String) -> Unit)? = null,
    ): Boolean {
        requireOpen()
        if (offset < 0 || size < 0 || bufferSize <= 0) return false
        if (size == 0L) {
            destination.parentFile?.mkdirs()
            if (!destination.createNewFile()) return false
            onSha256Hex?.invoke("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
            return true
        }
        if (!path.isFile && raf == null) return false
        val f = raf ?: try {
            RandomAccessFile(path, "rw").also { raf = it }
        } catch (_: Exception) {
            return false
        }
        if (offset > f.length() || size > f.length() - offset) return false
        destination.parentFile?.mkdirs()
        var createdDestination = false
        return try {
            if (!destination.createNewFile()) return false
            createdDestination = true
            f.seek(offset)
            val digest = if (onSha256Hex != null) {
                java.security.MessageDigest.getInstance("SHA-256")
            } else null
            FileOutputStream(destination, false).use { out ->
                val buffer = ByteArray(
                    minOf(bufferSize.toLong(), size.coerceAtLeast(1L)).toInt()
                )
                var remaining = size
                while (remaining > 0) {
                    val want = minOf(buffer.size.toLong(), remaining).toInt()
                    val n = f.read(buffer, 0, want)
                    if (n <= 0) throw java.io.EOFException("spill range truncated")
                    out.write(buffer, 0, n)
                    digest?.update(buffer, 0, n)
                    remaining -= n.toLong()
                }
                out.fd.sync()
            }
            if (!destination.isFile || destination.length() != size) return false
            if (digest != null) {
                onSha256Hex?.invoke(digest.digest().joinToString("") { "%02x".format(it) })
            }
            true
        } catch (e: Exception) {
            android.util.Log.w("ChunkSpillStore", "copyRangeToFile failed", e)
            if (createdDestination) destination.delete()
            false
        }
    }

    /** Terminal handle-only close. Persistent bytes belong to the next owner. */
    fun close() {
        if (closed) return
        closed = true
        try {
            raf?.close()
        } finally {
            raf = null
            knownChunks.clear()
        }
    }

    /** Explicit reset / successful publication only, while owning the lease. */
    fun discard() {
        if (closed) return // a stale owner must never unlink a successor's file
        close()
        path.delete()
    }
}
