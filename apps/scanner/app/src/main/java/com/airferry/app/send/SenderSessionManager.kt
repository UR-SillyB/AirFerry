package com.airferry.app.send

import android.content.ContentResolver
import com.airferry.app.nativelib.NativeBridge
import kotlinx.coroutines.CancellationException
import org.json.JSONObject
import java.io.FileInputStream
import java.nio.channels.FileChannel
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * High-level sender session manager (AF2 protocol) — the Android counterpart
 * of the web sender's `compress.worker.ts` (prep) + `chunk-stager.ts`
 * (play-time staging). No wire-format logic lives here (SPEC §9): planning,
 * hashing, encoding and playlist scheduling all run inside the Rust core;
 * this class only streams file bytes across the JNI boundary.
 *
 * ## Threading / locking
 * The native handle is NOT thread-safe; every native call happens under
 * [lock]. The render loop calls [nextQr] on its own coroutine, prefetch runs
 * on an IO coroutine, and [prepare]/[build] run once before playback.
 *
 * ## Memory
 * Bounded by one chunk (8 MiB): prep streams files in 1 MiB slices, and play
 * time materializes one chunk at a time for encode + stage.
 */
class SenderSessionManager(private val resolver: ContentResolver) {

    /** Everything the native build needs, computed by [prepare]. */
    class Prepared(
        val kinds: ByteArray,
        val paths: Array<String>,
        val sizes: LongArray,
        val contentHashes: ByteArray,
        val chunkHashes: ByteArray,
        val plan: ChunkPlan
    )

    private val lock = ReentrantLock()

    @Volatile
    private var destroyed = false

    /**
     * Cooperative abort for the synchronous prepare pass. It is separate from
     * [destroyed] because leaving PREPARE retires the session asynchronously:
     * setting the flag makes the read/hash loop exit at the next slice, while
     * the JNI call that is already executing is still allowed to finish before
     * [destroy] closes its handles/channels.
     */
    @Volatile
    private var aborted = false

    @Volatile
    var handle: Long = 0
        private set

    var items: List<SendItem> = emptyList()
        private set

    var plan: ChunkPlan? = null
        private set

    /** fps × symbolSize × qrCount — the encode-time compression budget. */
    private var channelBps: Long = 0

    /** Prep-pass file sources, keyed by item index (segments of one item are
     *  consecutive, so one open per item). Closed at the end of [prepare]. */
    private val prepChannels = HashMap<Int, OpenedItem>()
    private val prepChannelsLock = Any()

    /** An open SAF file: random-access channel + the fd wrapper to release. */
    private class OpenedItem(val channel: FileChannel, val pfd: android.os.ParcelFileDescriptor) :
        java.io.Closeable {
        override fun close() {
            runCatching { channel.close() }
            runCatching { pfd.close() }
        }
    }

    /**
     * Plan + hash pass: read every item exactly once in canonical (chunk plan)
     * order, producing per-item content hashes and per-chunk hashes. Never
     * holds more than one 1 MiB slice. `onProgress(doneBytes, totalBytes)` is
     * invoked per slice — throttle in the caller.
     */
    fun prepare(
        items: List<SendItem>,
        checkCancellation: () -> Unit = {},
        onProgress: (done: Long, total: Long) -> Unit = { _, _ -> }
    ): Prepared {
        val checkActive = { throwIfAborted(); checkCancellation() }
        checkActive()
        val total = validateSendItems(items)
        val kinds = ByteArray(items.size) { items[it].kind.toByte() }
        val paths = Array(items.size) { items[it].displayName }
        val sizes = LongArray(items.size) { items[it].size }
        val planJson = NativeBridge.senderPlanChunks(kinds, paths, sizes, CHUNK_RAW_SIZE)
        val plan = ChunkPlan.parse(planJson)

        checkActive()
        val itemHashers = LongArray(items.size)
        val chunkHashes = ByteArray(plan.chunkCount * HASH_BYTES)
        val slice = ByteArray(SLICE_BYTES)
        var done = 0L
        var liveChunkHasher = 0L
        try {
            for (i in items.indices) {
                checkActive()
                itemHashers[i] = NativeBridge.blake3Create()
            }
            plan.chunks.forEachIndexed { ci, segs ->
                checkActive()
                val chunkHasher = NativeBridge.blake3Create()
                liveChunkHasher = chunkHasher
                for (seg in segs) {
                    streamSlice(items, seg, slice, checkActive) { buf, n ->
                        checkActive()
                        val bytes = view(buf, n)
                        NativeBridge.blake3Update(chunkHasher, bytes)
                        checkActive()
                        NativeBridge.blake3Update(itemHashers[seg.item], bytes)
                        checkActive()
                        done += n
                        onProgress(done, total)
                    }
                }
                // digest finalizes AND destroys the native handle
                checkActive()
                liveChunkHasher = 0
                val digest = NativeBridge.blake3Digest(chunkHasher)
                System.arraycopy(digest, 0, chunkHashes, ci * HASH_BYTES, HASH_BYTES)
            }
            val contentHashes = ByteArray(items.size * HASH_BYTES)
            for (i in items.indices) {
                checkActive()
                val digestHandle = itemHashers[i]
                itemHashers[i] = 0
                val digest = NativeBridge.blake3Digest(digestHandle)
                System.arraycopy(digest, 0, contentHashes, i * HASH_BYTES, HASH_BYTES)
            }
            return Prepared(kinds, paths, sizes, contentHashes, chunkHashes, plan)
        } finally {
            // Hasher handles are only released by digesting them; on abort
            // (IO error / coroutine cancel) drain whichever are still alive.
            if (liveChunkHasher != 0L) runCatching { NativeBridge.blake3Digest(liveChunkHasher) }
            for (h in itemHashers) if (h != 0L) runCatching { NativeBridge.blake3Digest(h) }
            closePrepChannels()
        }
    }

    /**
     * Build the native streamed sender. Call once after [prepare].
     * [qrCount] is the number of QR tiles played per frame tick; the channel-rate
     * estimate below mirrors the web sender (`options.tsx`: symbolSize × fps ×
     * max(1, multiQr)) and gates the balanced encoder's p6 escalation.
     */
    fun build(prepared: Prepared, items: List<SendItem>, symbolSize: Int, fps: Int, qrCount: Int, redundancyPct: Int) {
        throwIfAborted()
        val h = NativeBridge.senderBuildStreamed(
            prepared.kinds, prepared.paths, prepared.sizes,
            prepared.contentHashes, prepared.chunkHashes,
            symbolSize, CHUNK_RAW_SIZE, redundancyPct
        )
        check(h != 0L) { "native sender build returned a null handle" }
        lock.withLock {
            if (destroyed || aborted) {
                NativeBridge.senderDestroy(h)
                throw CancellationException("sender retired during build")
            }
            if (handle != 0L) NativeBridge.senderDestroy(handle)
            handle = h
            this.items = items
            this.plan = prepared.plan
            this.channelBps = fps.toLong() * symbolSize * qrCount.coerceAtLeast(1)
        }
    }

    /**
     * Pull the next QR tile batch for rendering. Transparently stages the
     * chunk named by an `AF2_CHUNK_NOT_STAGED:<i>` rejection and retries —
     * the failed native call has no side effects, so at most one retry per
     * chunk boundary is ever needed.
     */
    fun nextQr(count: Int = 1): QrBatch {
        lock.withLock {
            check(handle != 0L) { "sender not built" }
            var stagedRetries = 0
            while (true) {
                try {
                    return parseQrBatch(NativeBridge.senderNextQr(handle, count))
                } catch (e: IllegalStateException) {
                    val idx = parseNotStagedIndex(e.message) ?: throw e
                    check(++stagedRetries <= 2) { "chunk $idx still not staged after retry" }
                    stageChunkLocked(idx)
                }
            }
        }
    }

    /**
     * Prefetch hook (call from an IO coroutine every ~100 ms during play):
     * stage only the next window, wrapping to chunk 0 after the last chunk.
     * For a single-chunk transfer this re-arms the current chunk for its next
     * epoch; multi-chunk transfers must not retain already-played chunks.
     */
    fun prefetchNextChunk() {
        lock.withLock {
            val p = plan ?: return
            if (handle == 0L) return
            val current = NativeBridge.senderCurrentChunkIndex(handle)
            val next = nextPrefetchChunk(current, p.chunkCount) ?: return
            if (!NativeBridge.senderIsStaged(handle, next)) {
                stageChunkLocked(next)
            }
        }
    }

    /** Stage chunk [index]: assemble raw bytes, hash, balanced-encode, hand over. */
    private fun stageChunkLocked(index: Int) {
        val p = checkNotNull(plan) { "sender not built" }
        if (NativeBridge.senderIsStaged(handle, index)) return
        val raw = assembleChunk(p, index)
        var rawHasher = NativeBridge.blake3Create()
        val rawHash = try {
            NativeBridge.blake3Update(rawHasher, raw)
            val digestHandle = rawHasher
            rawHasher = 0
            NativeBridge.blake3Digest(digestHandle)
        } finally {
            if (rawHasher != 0L) runCatching { NativeBridge.blake3Digest(rawHasher) }
        }
        val packed = NativeBridge.encodeChunkBalanced(raw, channelBps, p.chunkCount == 1)
        check(packed.isNotEmpty()) { "native chunk encoder returned an empty payload" }
        val codecId = packed[0].toInt() and 0xFF
        val data = packed.copyOfRange(1, packed.size)
        check(NativeBridge.senderStageChunk(handle, index, codecId, data, rawHash)) {
            "native chunk staging failed without an exception"
        }
    }

    /** Assemble one chunk's raw canonical bytes from its segments. */
    private fun assembleChunk(p: ChunkPlan, index: Int): ByteArray {
        val raw = ByteArray(p.rawSizeOf(index).toInt())
        var off = 0
        for (seg in p.chunks[index]) {
            off += readInto(items[seg.item], seg.start, raw, off, seg.len.toInt())
        }
        return raw
    }

    data class Stats(val fps: Double, val throughputBps: Double, val bytes: Double, val epoch: Int)

    /** Call off the UI thread: the native-call lock also covers disk + encode. */
    fun stats(): Stats? {
        val (json, epoch) = lock.withLock {
            if (handle == 0L) return null
            NativeBridge.senderStatsJson(handle) to NativeBridge.senderEpoch(handle)
        }
        return try {
            val s = JSONObject(json)
            Stats(s.optDouble("fps"), s.optDouble("throughput_bps"), s.optDouble("bytes"), epoch)
        } catch (_: Exception) { null }
    }

    fun transferIdHex(): String? = lock.withLock {
        if (handle == 0L) null else NativeBridge.senderTransferIdHex(handle)
    }

    /**
     * Ask synchronous preparation to stop promptly without touching native
     * handles from another thread. Actual retirement remains [destroy]'s job.
     */
    fun requestAbort() {
        aborted = true
    }

    fun destroy() {
        requestAbort()
        lock.withLock {
            destroyed = true
            if (handle != 0L) {
                NativeBridge.senderDestroy(handle)
                handle = 0
            }
            plan = null
            items = emptyList()
        }
        closePrepChannels()
    }

    private fun throwIfAborted() {
        if (aborted || destroyed) throw CancellationException("sender retired")
    }

    // ===== byte streaming =====

    /**
     * Stream `[seg.start, seg.start + seg.len)` of an item through [slice]-sized
     * callbacks. Text items read from memory; file items via a cached
     * random-access channel (prep) or a fresh one (staging).
     */
    private fun streamSlice(
        items: List<SendItem>,
        seg: ChunkSegment,
        slice: ByteArray,
        checkActive: () -> Unit,
        cb: (buf: ByteArray, n: Int) -> Unit
    ) {
        val item = items[seg.item]
        val text = item.text
        if (text != null) {
            var pos = seg.start.toInt()
            val end = (seg.start + seg.len).toInt()
            while (pos < end) {
                checkActive()
                val n = minOf(slice.size, end - pos)
                System.arraycopy(text, pos, slice, 0, n)
                cb(slice, n)
                pos += n
            }
            return
        }
        checkActive()
        val opened = prepChannel(seg.item, item)
        checkActive()
        val channel = opened.channel
        channel.position(seg.start)
        val buffer = java.nio.ByteBuffer.wrap(slice)
        readChannelSlices(item.displayName, channel, buffer, seg.len, checkActive) { n ->
            cb(slice, n)
            buffer.clear()
        }
    }

    /** Copy [len] bytes of [item] starting at [start] into [dst] at [dstOff]. */
    private fun readInto(item: SendItem, start: Long, dst: ByteArray, dstOff: Int, len: Int): Int {
        throwIfAborted()
        val text = item.text
        if (text != null) {
            System.arraycopy(text, start.toInt(), dst, dstOff, len)
            return len
        }
        openItem(item).use { opened ->
            val channel = opened.channel
            channel.position(start)
            val buffer = java.nio.ByteBuffer.wrap(dst, dstOff, len)
            readChannelSlices(item.displayName, channel, buffer, len.toLong(), ::throwIfAborted) { _ -> }
            return len
        }
    }

    private fun openItem(item: SendItem): OpenedItem {
        val uri = item.uri ?: throw java.io.IOException("item ${item.displayName} has no source")
        val pfd = resolver.openFileDescriptor(uri, "r")
            ?: throw java.io.IOException("cannot open ${item.displayName}")
        // The channel closes its FileInputStream; OpenedItem.close adds the pfd.
        return OpenedItem(FileInputStream(pfd.fileDescriptor).channel, pfd)
    }

    /**
     * Register a prep channel without racing [destroy]. Opening a content URI
     * can block, so do it outside the monitor; a destroy that wins meanwhile
     * makes the newly opened descriptor close immediately instead of leaking
     * it back into an already-drained map.
     */
    private fun prepChannel(index: Int, item: SendItem): OpenedItem {
        synchronized(prepChannelsLock) {
            throwIfAborted()
            prepChannels[index]?.let { return it }
        }
        val opened = openItem(item)
        synchronized(prepChannelsLock) {
            if (destroyed || aborted) {
                opened.close()
                throw CancellationException("sender retired while opening ${item.displayName}")
            }
            prepChannels[index]?.let { existing ->
                opened.close()
                return existing
            }
            prepChannels[index] = opened
            return opened
        }
    }

    private fun closePrepChannels() {
        val opened = synchronized(prepChannelsLock) {
            prepChannels.values.toList().also { prepChannels.clear() }
        }
        for (channel in opened) channel.close()
    }

    companion object {
        /** Canonical chunk size — MUST match the receiver-side default (8 MiB). */
        const val CHUNK_RAW_SIZE = 8 * 1024 * 1024
        private const val HASH_BYTES = 32
        private const val SLICE_BYTES = 1024 * 1024

        /** Avoid copying when a callback consumed a full slice. */
        private fun view(buf: ByteArray, n: Int): ByteArray =
            if (n == buf.size) buf else buf.copyOf(n)
    }
}
