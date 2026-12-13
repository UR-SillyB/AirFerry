package com.airferry.app.send

import android.content.ContentResolver
import com.airferry.app.nativelib.NativeBridge
import kotlinx.coroutines.CancellationException
import org.json.JSONObject
import java.io.FileInputStream
import java.nio.channels.FileChannel
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Outcome of [SenderSessionManager.nextQr] — the render loop's per-tick pull.
 */
sealed interface QrPull {
    /** A batch of QR tiles is ready to render. */
    data class Ready(val batch: QrBatch) : QrPull

    /**
     * The playlist reached an unstaged chunk; async staging is now in flight
     * on the sender's staging thread. Keep the previous frame on screen and
     * pull again on a later tick — the failed native call had no side effects,
     * so the exact frame sequence resumes once the chunk is staged.
     */
    data class PendingStaging(val chunkIndex: Int) : QrPull

    /**
     * P0-2: async staging hit a REAL, unrecoverable failure (file deleted /
     * IO error / hash check / OOM ...). Retrying this chunk can never
     * succeed, so the render loop must stop playback and surface [message]
     * instead of falling back to [PendingStaging] — the old behavior spun
     * the loop at the poll interval forever with no user feedback.
     */
    data class Failed(val message: String) : QrPull
}

/**
 * High-level sender session manager (AF2 protocol) — the Android counterpart
 * of the web sender's `compress.worker.ts` (prep) + `chunk-stager.ts`
 * (play-time staging). No wire-format logic lives here (SPEC §9): planning,
 * hashing, encoding and playlist scheduling all run inside the Rust core;
 * this class only streams file bytes across the JNI boundary.
 *
 * ## Threading / locking
 * The native session handle is NOT thread-safe; every native call that
 * touches the handle happens under [lock] — and only for the short hand-over
 * windows. The heavy play-time staging pass (SAF segment reads + BLAKE3 +
 * `encodeChunkBalanced`, ~8 MiB of work per chunk) runs entirely OUTSIDE the
 * lock on a dedicated single staging thread, so neither the render loop nor
 * the prefetch loop can ever block behind an encode. [lock] still serializes
 * the handle-touching calls ([nextQr], [prefetchNextChunk], [stats], …).
 *
 * A chunk is staged at most once concurrently: [stagingInFlight] dedupes per
 * chunk index across the render loop's NOT_STAGED recovery and the prefetch
 * hook. Encode failures free the slot so the next retry can re-run.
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
        val plan: ChunkPlan,
        val chunkRawSize: Int = CHUNK_RAW_SIZE,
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

    /**
     * P0-2: latched REAL staging failure (file deleted / IO error / hash
     * check / OOM ...). Once set it is final: [nextQr] reports
     * [QrPull.Failed] instead of [QrPull.PendingStaging], and [requestStaging]
     * stops re-arming chunks — the failed chunk can never stage itself on
     * retry, so the render loop must not spin on it. A cooperative abort
     * (sender retired) never latches.
     */
    @Volatile
    private var stagingError: Throwable? = null

    @Volatile
    var handle: Long = 0
        private set

    /** Read by the staging thread outside [lock] — publish atomically. */
    @Volatile
    var items: List<SendItem> = emptyList()
        private set

    /** Read by the staging thread outside [lock] — publish atomically. */
    @Volatile
    var plan: ChunkPlan? = null
        private set

    /** fps × symbolSize × qrCount — the encode-time compression budget.
     *  Read by the staging thread outside [lock]. */
    @Volatile
    private var channelBps: Long = 0

    /** Item file sources, keyed by item index (segments of one item are
     *  consecutive, so one open per item). Opened lazily by the prep pass and
     *  REUSED by the play-time staging pass (one SAF fd per item for the whole
     *  session); closed by [destroy] or on abort. */
    private val itemChannels = HashMap<Int, OpenedItem>()
    private val itemChannelsLock = Any()

    /** An open SAF file: random-access channel + the SOLE owner of the raw fd.
     *  The stream/channel never owns the fd — a `FileInputStream` built from a
     *  `FileDescriptor` is not an fd owner (AOSP ojluni: `isFdOwner=false` on
     *  every supported API level) — so [pfd] is the single closer of the raw
     *  fd. See [openItem] for why the descriptor is detached+adopted. */
    private class OpenedItem(val channel: FileChannel, val pfd: android.os.ParcelFileDescriptor) :
        java.io.Closeable {
        override fun close() {
            runCatching { channel.close() }
            runCatching { pfd.close() }
        }
    }

    /**
     * Dedicated staging worker. Daemon + single-threaded: the heavy encode
     * pass is CPU/IO bound and must never run on the render or prefetch
     * threads; one thread also serializes random-access reads through the
     * per-item cached channels.
     */
    private val stagingExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "airferry-sender-stage").apply { isDaemon = true }
    }

    /** Chunk indices with a staging task queued/running (per-index dedupe). */
    private val stagingInFlight = ConcurrentHashMap.newKeySet<Int>()

    /** Bounded cross-epoch encoding LRU cache (mirrors web sender) so multi-epoch
     *  replays skip redundant SAF reads, BLAKE3 passes, and re-compression. */
    private class CachedEncoding(val codecId: Int, val data: ByteArray, val rawHash: ByteArray)
    private val encodingCache = LinkedHashMap<Int, CachedEncoding>(16, 0.75f, true)
    private val encodingCacheLock = Any()
    private var encodingCacheBytes = 0L
    private var rawCacheBytes = 0L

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
        val chunkRawSize = try {
            NativeBridge.recommendedChunkRawSize(total).coerceIn(1 shl 20, CHUNK_RAW_SIZE)
        } catch (_: UnsatisfiedLinkError) {
            CHUNK_RAW_SIZE
        }
        val kinds = ByteArray(items.size) { items[it].kind.toByte() }
        val paths = Array(items.size) { items[it].displayName }
        val sizes = LongArray(items.size) { items[it].size }
        val planJson = NativeBridge.senderPlanChunks(kinds, paths, sizes, chunkRawSize)
        // Bind segment item indices to the real array size before any byte is
        // hashed — a corrupt plan must fail here, not mid-play.
        val plan = ChunkPlan.parse(planJson, items.size)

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
                        try {
                            NativeBridge.blake3UpdatePair(chunkHasher, itemHashers[seg.item], bytes)
                        } catch (_: UnsatisfiedLinkError) {
                            NativeBridge.blake3Update(chunkHasher, bytes)
                            checkActive()
                            NativeBridge.blake3Update(itemHashers[seg.item], bytes)
                        }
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
            return Prepared(kinds, paths, sizes, contentHashes, chunkHashes, plan, chunkRawSize)
        } finally {
            // Hasher handles are only released by digesting them; on abort
            // (IO error / coroutine cancel) drain whichever are still alive.
            if (liveChunkHasher != 0L) runCatching { NativeBridge.blake3Digest(liveChunkHasher) }
            for (h in itemHashers) if (h != 0L) runCatching { NativeBridge.blake3Digest(h) }
            // On success the item channels stay OPEN: the play-time staging
            // pass reuses them (one SAF fd per item instead of one per chunk
            // segment). Abort/destroy paths release them immediately.
            if (aborted || destroyed) closeItemChannels()
        }
    }

    /**
     * Build the native streamed sender. Call once after [prepare].
     * [qrCount] is the number of QR tiles played per frame tick; the channel-rate
     * estimate below mirrors the web sender (`options.tsx`: symbolSize × fps ×
     * max(1, multiQr)) and gates the balanced encoder's p6 escalation.
     */
    fun build(
        prepared: Prepared,
        items: List<SendItem>,
        symbolSize: Int,
        fps: Int,
        qrCount: Int,
        redundancyPct: Int,
        codeMode: Int = 0
    ) {
        throwIfAborted()
        val h = NativeBridge.senderBuildStreamed(
            prepared.kinds, prepared.paths, prepared.sizes,
            prepared.contentHashes, prepared.chunkHashes,
            symbolSize, prepared.chunkRawSize, redundancyPct
        )
        check(h != 0L) { "native sender build returned a null handle" }
        try {
            NativeBridge.senderSetCodeMode(h, codeMode)
        } catch (error: UnsatisfiedLinkError) {
            if (codeMode != 0) {
                NativeBridge.senderDestroy(h)
                throw IllegalStateException("当前原生库不支持 AFgrid，请选择标准二维码或更新应用", error)
            }
        }
        lock.withLock {
            if (destroyed || aborted) {
                NativeBridge.senderDestroy(h)
                throw CancellationException("sender retired during build")
            }
            if (handle != 0L) NativeBridge.senderDestroy(handle)
            handle = h
            this.items = items
            this.plan = prepared.plan
            this.chunkRawSize = prepared.chunkRawSize
            this.channelBps = fps.toLong() * symbolSize * qrCount.coerceAtLeast(1)
        }
    }

    @Volatile
    private var chunkRawSize: Int = CHUNK_RAW_SIZE

    fun setStartChunk(index: Int): Boolean = lock.withLock {
        if (handle == 0L || destroyed) return false
        try {
            NativeBridge.senderSetStartChunk(handle, index)
        } catch (_: UnsatisfiedLinkError) {
            false
        }
    }

    fun chunkCount(): Int = plan?.chunkCount ?: 0

    /**
     * Pull the next QR tile batch for rendering ([count] = 1..4 tiles, the
     * same packed layout the web sender's multi-QR scratch buffer produces).
     *
     * When the playlist reaches an unstaged chunk the native call rejects with
     * `AF2_CHUNK_NOT_STAGED:<i>` and has NO side effects: instead of staging
     * synchronously inside [lock] (an 8 MiB read+hash+encode would stall the
     * render loop), this kicks off async staging and returns
     * [QrPull.PendingStaging] — the caller keeps the previous frame on screen
     * and pulls again on a later tick.
     */
    fun nextQr(count: Int = 1): QrPull {
        // P0-2: a latched staging failure is final — report it instead of
        // re-entering the NOT_STAGED → PendingStaging retry cycle (which
        // used to spin the render loop forever when staging kept failing).
        stagingError?.let { err ->
            return QrPull.Failed(formatSendFailure(err.message ?: err.toString()))
        }
        var notStaged = -1
        val batch = lock.withLock {
            check(handle != 0L) { "sender not built" }
            try {
                parseQrBatch(NativeBridge.senderNextQr(handle, count))
            } catch (e: IllegalStateException) {
                notStaged = parseNotStagedIndex(e.message) ?: throw e
                null
            }
        }
        if (batch != null) return QrPull.Ready(batch)
        requestStaging(notStaged)
        return QrPull.PendingStaging(notStaged)
    }

    /**
     * Prefetch hook (call from an IO coroutine every ~100 ms during play):
     * ask the playlist which window comes next during recovery passes.
     * For a single-chunk transfer this re-arms the current chunk for its next
     * epoch; multi-chunk transfers must not retain already-played chunks.
     * Staging itself is async — this never blocks behind an encode.
     */
    fun prefetchNextChunk() {
        val p = plan ?: return
        val next = lock.withLock {
            if (handle == 0L || destroyed) return
            val index = try {
                NativeBridge.senderNextChunkIndex(handle)
            } catch (_: UnsatisfiedLinkError) {
                // Older ABI-compatible builds use only full traversals.
                nextPrefetchChunk(NativeBridge.senderCurrentChunkIndex(handle), p.chunkCount) ?: return
            }
            if (index !in 0 until p.chunkCount || NativeBridge.senderIsStaged(handle, index)) return
            index
        }
        requestStaging(next)
    }

    /**
     * Kick off async staging for [index] unless one is already queued/running
     * (per-chunk in-flight dedupe: the render loop's NOT_STAGED recovery and
     * the prefetch hook can race for the same index). Never blocks.
     */
    fun requestStaging(index: Int) {
        if (destroyed || aborted) return
        // P0-2: after a real failure the chunk can never stage on retry —
        // stop re-arming it; nextQr reports QrPull.Failed until the session
        // is retired.
        if (stagingError != null) return
        if (!stagingInFlight.add(index)) return
        try {
            stagingExecutor.execute {
                try {
                    stageChunk(index)
                } catch (t: Throwable) {
                    // P0-2: catch Error too — an escaping OOM would take the
                    // whole process down (Android's default handler crashes
                    // the app on ANY uncaught throwable). A real staging
                    // failure (file deleted / IO error / hash check / OOM)
                    // is latched so nextQr surfaces QrPull.Failed instead of
                    // the render loop retrying forever. A cooperative abort
                    // (sender retired) is a normal shutdown signal and never
                    // latches.
                    if (!aborted && !destroyed && stagingError == null) stagingError = t
                } finally {
                    stagingInFlight.remove(index)
                }
            }
        } catch (_: RejectedExecutionException) {
            stagingInFlight.remove(index)
        }
    }

    /**
     * Heavy staging pass, runs on [stagingExecutor] ONLY: assemble the chunk's
     * raw bytes from SAF, BLAKE3-hash them and balanced-encode — all outside
     * [lock]. Only the two short native hand-over windows (staged-check and
     * stage-commit) take the lock, so the render/prefetch threads are never
     * blocked behind disk or encode work.
     */
    private fun stageChunk(index: Int) {
        throwIfAborted()
        val p = plan ?: throw CancellationException("sender retired")
        val its = items
        val bps = channelBps
        val alreadyStaged = lock.withLock {
            if (handle == 0L || destroyed) return
            NativeBridge.senderIsStaged(handle, index)
        }
        if (alreadyStaged) return
        val cached = synchronized(encodingCacheLock) { encodingCache[index] }
        val codecId: Int
        val data: ByteArray
        val rawHash: ByteArray
        if (cached != null) {
            codecId = cached.codecId
            data = cached.data
            rawHash = cached.rawHash
        } else {
            val raw = assembleChunk(p, index, its)
            var rawHasher = NativeBridge.blake3Create()
            rawHash = try {
                NativeBridge.blake3Update(rawHasher, raw)
                val digestHandle = rawHasher
                rawHasher = 0
                NativeBridge.blake3Digest(digestHandle)
            } finally {
                if (rawHasher != 0L) runCatching { NativeBridge.blake3Digest(rawHasher) }
            }
            throwIfAborted()
            val packed = NativeBridge.encodeChunkBalanced(raw, bps, p.chunkCount == 1)
            check(packed.isNotEmpty()) { "native chunk encoder returned an empty payload" }
            codecId = packed[0].toInt() and 0xFF
            data = packed.copyOfRange(1, packed.size)
            cacheEncoding(index, codecId, data, rawHash)
        }
        // Short lock: hand the encoded bytes to the native session.
        lock.withLock {
            if (handle == 0L || destroyed) return
            check(NativeBridge.senderStageChunk(handle, index, codecId, data, rawHash)) {
                "native chunk staging failed without an exception"
            }
        }
    }

    private fun cacheEncoding(index: Int, codecId: Int, data: ByteArray, rawHash: ByteArray) {
        val size = data.size.toLong()
        if (size > ENCODING_CACHE_CAP || (codecId == 0 && size > RAW_ENCODING_CACHE_CAP)) return
        synchronized(encodingCacheLock) {
            encodingCache.remove(index)?.let { prev ->
                encodingCacheBytes -= prev.data.size
                if (prev.codecId == 0) rawCacheBytes -= prev.data.size
            }
            val iter = encodingCache.entries.iterator()
            while (iter.hasNext() && (
                encodingCacheBytes + size > ENCODING_CACHE_CAP ||
                (codecId == 0 && rawCacheBytes + size > RAW_ENCODING_CACHE_CAP)
            )) {
                val evicted = iter.next().value
                iter.remove()
                encodingCacheBytes -= evicted.data.size
                if (evicted.codecId == 0) rawCacheBytes -= evicted.data.size
            }
            if (encodingCacheBytes + size <= ENCODING_CACHE_CAP &&
                (codecId != 0 || rawCacheBytes + size <= RAW_ENCODING_CACHE_CAP)
            ) {
                encodingCache[index] = CachedEncoding(codecId, data, rawHash)
                encodingCacheBytes += size
                if (codecId == 0) rawCacheBytes += size
            }
        }
    }

    /**
     * Assemble one chunk's raw canonical bytes from its segments, reading
     * through the per-item cached channels (opened once per item, reused for
     * the whole play session).
     */
    private fun assembleChunk(p: ChunkPlan, index: Int, its: List<SendItem>): ByteArray {
        val rawSize = p.rawSizeOf(index)
        // The chunk buffer is a ByteArray: an oversized chunk (corrupt plan or
        // absurd chunk size) must fail here instead of wrapping/negative-sized
        // allocation. 8 MiB canonical chunks never come close.
        require(rawSize in 1..Int.MAX_VALUE.toLong()) {
            "chunk $index raw size $rawSize outside [1, Int.MAX_VALUE]"
        }
        val raw = ByteArray(rawSize.toInt())
        var off = 0
        for (seg in p.chunks[index]) {
            off += readInto(seg.item, its[seg.item], seg.start, raw, off, seg.len.toInt())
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
            // P3-4: senderStatsJson is @Nullable (native may report "no
            // stats yet") — parse via the null-safe form instead of feeding
            // a nullable String to JSONObject.
            val s = json?.let { JSONObject(it) } ?: return null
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
        // Queued staging tasks observe `aborted`/`destroyed` and exit without
        // touching native handles; in-flight ones skip their hand-over.
        stagingExecutor.shutdown()
        lock.withLock {
            destroyed = true
            if (handle != 0L) {
                NativeBridge.senderDestroy(handle)
                handle = 0
            }
            plan = null
            synchronized(encodingCacheLock) {
                encodingCache.clear()
                encodingCacheBytes = 0L
                rawCacheBytes = 0L
            }
            items = emptyList()
        }
        closeItemChannels()
    }

    private fun throwIfAborted() {
        if (aborted || destroyed) throw CancellationException("sender retired")
    }

    // ===== byte streaming =====

    /**
     * Stream `[seg.start, seg.start + seg.len)` of an item through [slice]-sized
     * callbacks. Text items read from memory; file items via the cached
     * random-access channel (shared by prep and play passes).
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
        val opened = itemChannel(seg.item, item)
        checkActive()
        val channel = opened.channel
        channel.position(seg.start)
        val buffer = java.nio.ByteBuffer.wrap(slice)
        readChannelSlices(item.displayName, channel, buffer, seg.len, checkActive) { n ->
            cb(slice, n)
            buffer.clear()
        }
    }

    /** Copy [len] bytes of item [index] starting at [start] into [dst] at [dstOff]. */
    private fun readInto(index: Int, item: SendItem, start: Long, dst: ByteArray, dstOff: Int, len: Int): Int {
        throwIfAborted()
        val text = item.text
        if (text != null) {
            System.arraycopy(text, start.toInt(), dst, dstOff, len)
            return len
        }
        val opened = itemChannel(index, item)
        val channel = opened.channel
        channel.position(start)
        val buffer = java.nio.ByteBuffer.wrap(dst, dstOff, len)
        readChannelSlices(item.displayName, channel, buffer, len.toLong(), ::throwIfAborted) { _ -> }
        return len
    }

    private fun openItem(item: SendItem): OpenedItem {
        val uri = item.uri ?: throw java.io.IOException("item ${item.displayName} has no source")
        val pfd = resolver.openFileDescriptor(uri, "r")
            ?: throw java.io.IOException("cannot open ${item.displayName}")
        // P1-4: single fd ownership. `detachFd()` disarms the resolver-owned
        // PFD (its close() can never touch the raw fd again) and `adoptFd()`
        // hands the raw fd to a fresh PFD that is the ONE and ONLY closer.
        // Closing channel + pfd can therefore never double-close the same
        // non-detached raw fd — the fd-reuse hazard where the second close
        // silently hits a recycled descriptor number.
        val owned = android.os.ParcelFileDescriptor.adoptFd(pfd.detachFd())
        return OpenedItem(FileInputStream(owned.fileDescriptor).channel, owned)
    }

    /**
     * Register the per-item channel without racing [destroy]. Opening a content
     * URI can block, so do it outside the monitor; a destroy that wins meanwhile
     * makes the newly opened descriptor close immediately instead of leaking
     * it back into an already-drained map. Channels are shared by the prep and
     * play passes and closed only by [destroy] / an aborted prepare.
     */
    private fun itemChannel(index: Int, item: SendItem): OpenedItem {
        synchronized(itemChannelsLock) {
            throwIfAborted()
            itemChannels[index]?.let { return it }
        }
        val opened = openItem(item)
        synchronized(itemChannelsLock) {
            if (destroyed || aborted) {
                opened.close()
                throw CancellationException("sender retired while opening ${item.displayName}")
            }
            itemChannels[index]?.let { existing ->
                opened.close()
                return existing
            }
            itemChannels[index] = opened
            return opened
        }
    }

    private fun closeItemChannels() {
        val opened = synchronized(itemChannelsLock) {
            itemChannels.values.toList().also { itemChannels.clear() }
        }
        for (channel in opened) channel.close()
    }

    companion object {
        /** Canonical chunk size — MUST match the receiver-side default (8 MiB). */
        const val CHUNK_RAW_SIZE = 8 * 1024 * 1024
        private const val HASH_BYTES = 32
        private const val SLICE_BYTES = 1024 * 1024
        private const val ENCODING_CACHE_CAP = 32L * 1024 * 1024
        private const val RAW_ENCODING_CACHE_CAP = 16L * 1024 * 1024

        /** Avoid copying when a callback consumed a full slice. */
        private fun view(buf: ByteArray, n: Int): ByteArray =
            if (n == buf.size) buf else buf.copyOf(n)
    }
}