package com.airferry.app.scan

import com.airferry.app.nativelib.NativeBridge
import org.json.JSONObject

/**
 * High-level receiver session manager (AF2 protocol).
 *
 * Wraps the Rust `transfer_engine` native library via JNI. No wire-format
 * parsing happens on the Kotlin side (SPEC §9): frames pass straight to the
 * native state machine, and the packed IngestStatus word / snapshot JSON are
 * the only consumed surfaces.
 */
class ReceiverSessionManager(
    // Lambdas, not function references: a `NativeBridge::method` default value
    // resolves the class eagerly and triggers its <clinit> (System.loadLibrary)
    // in plain JVM unit tests where no native library exists.
    private val createReceiver: () -> Long = { NativeBridge.receiverCreate(0L, 0L) },
    private val ingestReceiver: (Long, ByteArray) -> Long = { h, f -> NativeBridge.receiverIngest(h, f) },
    private val storageDir: (() -> java.io.File)? = null,
    private val readSnapshot: (Long) -> String? = { h -> NativeBridge.receiverSnapshotJson(h) },
) {

    data class Progress(
        val totalSymbols: Int,
        val decodedSymbols: Int,
        val receivedSymbols: Int,
        val decodedBlocks: Int,
        val totalBlocks: Int,
        val decodedFraction: Double,
        val lossRatio: Double,
        val framesSeen: Long,
        val framesDuplicate: Int,
        val framesCorrupt: Int,
        val metaConfirmed: Boolean,
        val symbolSize: Int,
        val complete: Boolean,
        val mismatchStreak: Int = 0,
        val usefulSymbols: Int = receivedSymbols,
        val firstMissingChunk: Int = -1,
        val scratchBytes: Long = 0,
        val checkpointBytes: Long = 0,
        val restoredSymbols: Long = 0,
        val evictions: Long = 0,
        val storageFaults: Long = 0,
        val missingBytes: Long = 0,
        val stagingSpaceLow: Boolean = false,
        val observedSenderChunk: Int = -1,
        val senderEpoch: Int = 0,
        val senderChunksRemaining: Int = -1,
    )

    fun progress(): Progress? {
        if (!initialized) return null
        val jsonBytes = NativeBridge.receiverProgressJson(handle) ?: return null
        val nul = jsonBytes.indexOf(0)
        val len = if (nul >= 0) nul else jsonBytes.size
        val json = String(jsonBytes, 0, len)
        return try {
            val o = JSONObject(json)
            // Track the wire symbol size T reported by Rust (it is observed
            // from the first accepted frame; 1024 is only the pre-lock guess).
            symbolSize = o.optInt("symbol_size", symbolSize)
            Progress(
                totalSymbols = o.optInt("total_symbols", 1024),
                decodedSymbols = o.optInt("decoded_symbols", 0),
                receivedSymbols = o.optInt("received_symbols", 0),
                decodedBlocks = o.optInt("decoded_blocks", 0),
                totalBlocks = o.optInt("total_blocks", 1),
                decodedFraction = o.optDouble("decoded_fraction", 0.0),
                lossRatio = o.optDouble("loss_ratio", 0.0),
                framesSeen = o.optLong("frames_seen", 0L),
                framesDuplicate = o.optInt("frames_duplicate", 0),
                framesCorrupt = o.optInt("frames_corrupt", 0),
                metaConfirmed = o.optBoolean("meta_confirmed", false),
                symbolSize = o.optInt("symbol_size", 1024),
                complete = o.optBoolean("complete", false),
                mismatchStreak = o.optInt("session_mismatch_streak", 0),
                usefulSymbols = o.optInt("useful_symbols", o.optInt("received_symbols", 0)),
                firstMissingChunk = o.optInt("first_missing_chunk", -1),
                scratchBytes = o.optLong("scratch_bytes", 0),
                checkpointBytes = o.optLong("checkpoint_bytes", 0),
                restoredSymbols = o.optLong("restored_symbols", 0),
                evictions = o.optLong("evictions", 0),
                storageFaults = o.optLong("storage_faults", 0),
                missingBytes = o.optLong("missing_bytes", 0),
                stagingSpaceLow = o.optBoolean("staging_space_low", false),
                observedSenderChunk = o.optInt("observed_sender_chunk", -1),
                senderEpoch = o.optInt("sender_epoch", 0),
                senderChunksRemaining = o.optInt("sender_chunks_remaining", -1),
            )
        } catch (_: Exception) {
            null
        }
    }

    fun getEstimatedTotalSymbols(): Int {
        val snap = snapshot()
        if (!snap.metaConfirmed || symbolSize <= 0) return 0
        val total = (snap.totalRawSize + symbolSize - 1) / symbolSize
        return total.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
    }

    data class IngestStatus(
        val complete: Boolean,
        val accepted: Boolean,
        val manifestReady: Boolean,
        val chunkReady: Boolean,
        /** Bit 4: a foreign transfer took over the session. The ONLY signal
         * the host may use to discard transfer artifacts — the historical
         * `accepted && receivedSymbols == 0` heuristic also matched the first
         * accepted META of a §12-resumed session (counter still zero). */
        val relocked: Boolean,
        val mismatchStreak: Int,
        val receivedSymbols: Int
    ) {
        companion object {
            private const val ERROR_RECEIVED = 0xFFFFFFFFL.toInt()

            fun unpack(word: Long): IngestStatus? {
                val bits = word.toULong()
                if (((bits shr 32) and 0xFFFFFFFFuL).toInt() == ERROR_RECEIVED) return null
                val complete = (bits and 1uL) != 0uL
                val accepted = ((bits shr 1) and 1uL) != 0uL
                val manifestReady = ((bits shr 2) and 1uL) != 0uL
                val chunkReady = ((bits shr 3) and 1uL) != 0uL
                val relocked = ((bits shr 4) and 1uL) != 0uL
                val streak = ((bits shr 8) and 0xFFFFuL).toInt()
                val received = ((bits shr 32) and 0xFFFFFFFFuL).toInt()
                return IngestStatus(complete, accepted, manifestReady, chunkReady, relocked, streak, received)
            }
        }
    }

    private var handle: Long = 0L
    private var initialized: Boolean = false
    // Written under the ingest lock (worker) via progress(), read by the main
    // thread for the rate display — volatile so the UI doesn't pin a stale
    // pre-lock 1024 forever.
    @Volatile
    private var symbolSize: Int = 1024

    /**
     * Set by [destroy]. A decode-pool worker can still flush a straggler
     * batch after the owning scan screen is torn down; without this flag
     * [ingest] would re-create a native session that nobody ever destroys
     * (Rust-side leak) and poke a dead Activity's UI thread.
     */
    @Volatile
    private var destroyed: Boolean = false

    val isInitialized: Boolean get() = initialized

    /** ManifestReady is edge-triggered while snapshot reads may share a 150 ms
     * pre-manifest cache; every stale cache must be retired on that edge. */
    fun invalidateSnapshot() {
        cachedSnapshot = null
    }

    fun symbolSizeBytes(): Int = symbolSize

    private fun createConfiguredReceiver(): Long {
        val h = createReceiver()
        if (h != 0L && storageDir != null) {
            try {
                val dir = storageDir.invoke()
                if (NativeBridge.receiverSetStorage(h, dir.absolutePath, dir.usableSpace) != 1) {
                    android.util.Log.w("AirFerry", "Symbol journal unavailable")
                }
            } catch (e: Exception) {
                android.util.Log.w("AirFerry", "Storage estimate unavailable", e)
            }
        }
        return h
    }

    fun flushEquations() {
        if (initialized) NativeBridge.receiverFlushEquations(handle)
    }

    fun discardEquations(): Boolean =
        initialized && NativeBridge.receiverDiscardEquations(handle) == 1

    fun ingest(frameBytes: ByteArray): IngestStatus? {
        if (destroyed) return null
        if (!initialized) {
            handle = createConfiguredReceiver()
            initialized = handle != 0L
            cachedSnapshot = null
        }
        if (!initialized) return null
        val status = IngestStatus.unpack(ingestReceiver(handle, frameBytes))
        // A validated AF2 ROOT (1), CONTROL_BUNDLE (4), or INLINE_SMALL (5) can switch
        // broadcast instances or immediately confirm metadata without changing transfer ID.
        val frameType = if (frameBytes.size >= 4) frameBytes[3].toInt() else -1
        val controlRoot = frameType == 1 || frameType == 4 || frameType == 5
        if (status != null && (status.relocked || status.manifestReady ||
                (status.accepted && (controlRoot || cachedSnapshot?.snap?.metaConfirmed == false)))) {
            cachedSnapshot = null
        }
        return status
    }

    fun isComplete(): Boolean =
        initialized && NativeBridge.receiverIsComplete(handle) == 1

    /** Verify a staged chunk against the ROOT-bound Manifest table (§11). */
    fun verifyChunk(index: Int, rawBytes: ByteArray): Boolean =
        initialized && NativeBridge.receiverVerifyChunk(handle, index, rawBytes)

    /** Run §13 ⑧⑨ integrity chain over the reassembled canonical stream. */
    fun verifyFinalStream(streamBytes: ByteArray): Boolean =
        initialized && NativeBridge.receiverVerifyFinalStream(handle, streamBytes)

    /** Begin bounded-memory §13 ⑧⑨ final verification. */
    fun finalVerifyBegin(): Boolean =
        initialized && NativeBridge.receiverFinalVerifyBegin(handle)

    /** Feed the next contiguous canonical-stream block. */
    fun finalVerifyFeed(streamBytes: ByteArray): Boolean =
        initialized && NativeBridge.receiverFinalVerifyFeed(handle, streamBytes)

    /** Finish bounded-memory §13 ⑧⑨ final verification. */
    fun finalVerifyFinish(): Boolean =
        initialized && NativeBridge.receiverFinalVerifyFinish(handle)

    /** Restore session from stored ROOT frame bytes + completed chunk indices (§12 resume). */
    fun resume(rootFrameBytes: ByteArray, completedIndices: IntArray): Boolean {
        // Match ingest(): teardown is terminal for this manager instance. A
        // late recovery callback must not recreate a native receiver after
        // the owning Activity has scheduled/done destruction.
        if (destroyed) return false
        if (!initialized) {
            handle = createConfiguredReceiver()
            initialized = handle != 0L
        }
        cachedSnapshot = null
        val resumed = initialized && NativeBridge.receiverResume(handle, rootFrameBytes, completedIndices)
        if (resumed) cachedSnapshot = null
        return resumed
    }

    /**
     * Evict one chunk from both ledgers after a spill re-verification failure
     * (§11/§12): the sender's next epoch re-supplies it.
     */
    fun invalidateChunk(index: Int): Boolean =
        initialized && NativeBridge.receiverInvalidateChunk(handle, index)

    data class ManifestEntry(
        val kind: Int,
        val path: String,
        val savePath: String,
        val offset: Long,
        val size: Long
    )

    /** Parsed `ReceiverSnapshotV2`. */
    data class Snapshot(
        val metaConfirmed: Boolean,
        val transferIdHex: String,
        val contentIdHex: String,
        /** Canonical ROOT frame bytes (for the §12 resume ledger). */
        val rootFrameBytes: ByteArray = ByteArray(0),
        val totalRawSize: Long,
        val entryCount: Int,
        val chunkCount: Int,
        val chunkRawSize: Int,
        val entries: List<ManifestEntry> = emptyList(),
        /** v1-magic frames rejected so far; > 0 ⇒ peer runs protocol 1. */
        val legacyPeerFrames: Int = 0
    ) {
        val displayName: String = run {
            val files = entries.filter { it.kind != 3 }
            val count = files.size.takeIf { it > 0 } ?: entryCount
            when {
                files.size == 1 -> files[0].savePath
                count > 1 -> "多文件传输包 ($count 项)"
                else -> "文件传输"
            }
        }
    }

    private class SnapshotCache(val snap: Snapshot, val atNs: Long)

    private var cachedSnapshot: SnapshotCache? = null

    fun snapshot(fresh: Boolean = false): Snapshot {
        if (fresh) cachedSnapshot = null
        if (!initialized) return EMPTY_SNAPSHOT
        val now = System.nanoTime()
        cachedSnapshot?.let { c ->
            // Freeze only once the Manifest is decoded. `meta_confirmed` in the
            // AF2 snapshot merely means the ROOT locked — freezing there (as a
            // v1-era refactor did) pins `entries = []` for the whole session
            // and staging falls back to one nameless concatenated file.
            if (snapIsFrozen(c.snap)) return c.snap
            // Pre-manifest: a short TTL coalesces the per-UI-tick getter burst
            // (fileName/fileSize/segmentCount/… each used to run its own
            // snapshot JNI round-trip — ~8 JSON builds+parses per 150 ms tick).
            if (now - c.atNs < SNAPSHOT_TTL_NS) return c.snap
        }
        val json = readSnapshot(handle)
            ?: return cachedSnapshot?.snap ?: EMPTY_SNAPSHOT
        return try {
            val o = JSONObject(json)
            val rootHex = o.optString("root_frame_hex", "")
            val entriesList = mutableListOf<ManifestEntry>()
            val arr = o.optJSONArray("entries")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val item = arr.getJSONObject(i)
                    val path = item.optString("path", "")
                    entriesList.add(
                        ManifestEntry(
                            kind = item.optInt("kind", 1),
                            path = path,
                            // §7.2 save-time sanitized name (may equal path).
                            savePath = item.optString("save_path", path),
                            offset = item.optLong("offset", 0L),
                            size = item.optLong("size", 0L)
                        )
                    )
                }
            }
            symbolSize = o.optInt("symbol_size", 0).takeIf { it > 0 } ?: symbolSize
            val snap = Snapshot(
                metaConfirmed = o.optBoolean("meta_confirmed", false),
                transferIdHex = o.optString("transfer_id_hex", ""),
                contentIdHex = o.optString("content_id_hex", ""),
                rootFrameBytes = hexToBytes(rootHex),
                totalRawSize = o.optLong("total_raw_size", 0L),
                entryCount = o.optInt("entry_count", 0),
                chunkCount = o.optInt("chunk_count", 0),
                chunkRawSize = o.optInt("chunk_raw_size", 0),
                entries = entriesList,
                legacyPeerFrames = o.optInt("legacy_peer_frames", 0)
            )
            cachedSnapshot = SnapshotCache(snap, now)
            snap
        } catch (_: Exception) {
            cachedSnapshot?.snap ?: EMPTY_SNAPSHOT
        }
    }

    private fun hexToBytes(s: String): ByteArray {
        if (s.isEmpty() || s.length % 2 != 0) return ByteArray(0)
        val out = ByteArray(s.length / 2)
        for (i in out.indices) {
            val high = Character.digit(s[i * 2], 16)
            val low = Character.digit(s[i * 2 + 1], 16)
            if (high < 0 || low < 0) return ByteArray(0)
            out[i] = ((high shl 4) or low).toByte()
        }
        return out
    }

    private fun snapIsFrozen(snap: Snapshot): Boolean =
        snap.metaConfirmed && snap.entries.isNotEmpty()

    fun fileName(): String = snapshot().displayName
    fun fileSize(): Long = snapshot().totalRawSize
    fun isSegmented(): Boolean = snapshot().chunkCount > 1
    fun segmentIndex(): Int = 0
    fun segmentCount(): Int = snapshot().chunkCount.coerceAtLeast(1)
    fun rootOriginalSize(): Long = snapshot().totalRawSize
    fun compressedSize(): Long = snapshot().totalRawSize
    fun originalSize(): Long = snapshot().totalRawSize

    fun assemble(): ByteArray? {
        if (!initialized) return null
        return NativeBridge.receiverAssembleBytes(handle)
    }

    fun assembleChunk(index: Int): ByteArray? {
        if (!initialized) return null
        return NativeBridge.receiverAssembleChunk(handle, index)
    }

    /** Atomically remove and return a completed chunk (avoids a duplicate clone). */
    fun takeChunk(index: Int): ByteArray? {
        if (!initialized) return null
        return try {
            NativeBridge.receiverTakeChunk(handle, index)
        } catch (_: UnsatisfiedLinkError) {
            assembleChunk(index)?.also { forgetChunk(index) }
        }
    }

    /**
     * Index of the chunk completed by the most recent ChunkReady frame, or -1.
     * Persist it with [takeChunk] or [assembleChunk] + [forgetChunk] so
     * native memory stays bounded by one chunk instead of the whole object.
     */
    fun lastChunkIndex(): Int {
        if (!initialized) return -1
        return NativeBridge.receiverLastChunkIndex(handle)
    }

    /** Release a persisted chunk from native memory. True when it was resident. */
    fun forgetChunk(index: Int): Boolean {
        if (!initialized) return false
        return NativeBridge.receiverForgetChunk(handle, index)
    }

    /**
     * Drain the chunk completed by the frame just ingested: hand it to
     * [sink] and evict it from native memory.
     */
    fun drainLastChunk(
        sink: (index: Int, chunkRawSize: Int, bytes: ByteArray) -> Unit,
    ): Boolean {
        val index = lastChunkIndex()
        if (index < 0) return false
        val chunkRawSize = snapshot().chunkRawSize
        if (chunkRawSize <= 0) {
            return false
        }
        val bytes = takeChunk(index) ?: return false
        sink(index, chunkRawSize, bytes)
        return true
    }

    fun destroy() {
        destroyed = true
        if (initialized && handle != 0L) {
            NativeBridge.receiverDestroy(handle)
            handle = 0L
            initialized = false
            cachedSnapshot = null
        }
    }

    companion object {
        const val MAGIC = 0x4146 // ASCII 'AF' (protocol 2)
        const val PROTOCOL_VERSION = 2

        /** Pre-manifest snapshot coalescing window (matches the web's TTL). */
        private const val SNAPSHOT_TTL_NS = 150_000_000L
        private val EMPTY_SNAPSHOT =
            Snapshot(false, "", "", ByteArray(0), 0L, 0, 0, 0, emptyList(), 0)
    }
}
