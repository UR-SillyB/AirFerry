package com.airferry.app.scan

import android.content.Context
import android.util.Log
import java.io.File

/**
 * App-cache housekeeping for **legacy** recovery temps and share staging.
 *
 * Modern transfers use [ContentStore] under `files/store/` (not purged here).
 * This cleans leftover `cacheDir/recovered_*`, `cacheDir/share/` from older
 * builds, `cacheDir/af2-entry-stage/` temps from interrupted stagings, and
 * migrates legacy AF2 spill/ledger files out of the trimmable cacheDir into
 * the durable [Af2TransferStorage] root.
 */
object CacheCleanup {

    private const val TAG = "CacheCleanup"
    private const val PREFS = "airferry_cache"
    private const val KEY_SHARE_DIRTY = "share_dirty"
    private const val SHARE_DIR = "share"
    private const val RECOVERED_PREFIX = "recovered_"
    private const val ENTRY_STAGE_DIR = "af2-entry-stage"

    /** Optional: mark that a legacy share staging dir was used. */
    fun markShareDirty(context: Context) {
        context.applicationContext
            .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(KEY_SHARE_DIRTY, true)
            .apply()
    }

    fun purgeOnAppStart(context: Context) {
        val app = context.applicationContext
        val cache = app.cacheDir ?: return
        val prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val shareDirty = prefs.getBoolean(KEY_SHARE_DIRTY, false)

        var removed = 0
        // Startup may race a scanner acquiring ownership of the same files.
        TransferMaintenance.whenIdle {
            try {
                // §12 migration: legacy builds kept active spill/ledger files
                // in cacheDir (trimmable by pm trim-caches). Move referenced
                // pairs into the durable filesDir root and sweep the orphans
                // they leave behind, so an in-transfer breakpoint survives
                // both system cache trimming and the app update itself.
                val migrated = migrateLegacyAf2Transfers(
                    cache, Af2TransferStorage.root(app.filesDir)
                )
                if (migrated > 0) {
                    Log.i(TAG, "migrated $migrated legacy AF2 breakpoint(s) out of cacheDir")
                }
                cache.listFiles()?.forEach { f ->
                    if (f.name.startsWith(RECOVERED_PREFIX)) {
                        if (f.deleteRecursively()) removed++
                    }
                }
                // Always try to clear share/ if present (legacy staging).
                val share = File(cache, SHARE_DIR)
                if (share.exists() && (shareDirty || (share.list()?.isNotEmpty() == true))) {
                    if (share.deleteRecursively()) removed++
                }
                if (shareDirty) {
                    prefs.edit().putBoolean(KEY_SHARE_DIRTY, false).apply()
                }
                // Complete+fsync'd receive entries carry a retry manifest.
                // Replay those transactions before deciding which staging
                // directories are merely interrupted garbage.
                val retried = PendingRecoveryStore.retryAll(app)
                if (retried.imported + retried.alreadyCommitted > 0) {
                    Log.i(TAG, "recovered ${retried.imported} pending publication(s), " +
                        "cleaned ${retried.alreadyCommitted} committed shell(s)")
                }
                // Interrupted §13 entry staging leaves per-attempt directories
                // behind. Remove incomplete attempts, but retain a `.keep`-marked
                // directory: it contains complete files restored after a failed
                // ContentStore index commit and may be the only recovery copy.
                val entryStage = File(cache, ENTRY_STAGE_DIR)
                removed += purgeInterruptedEntryStages(entryStage)
                // Bound permanently-failed staging attempts by age and total
                // size so the staging root cannot grow the disk without limit.
                val evicted = PendingRecoveryStore.evictStaleStages(entryStage)
                if (evicted > 0) {
                    Log.i(TAG, "evicted $evicted byte(s) of stale AF2 staging")
                }
            } catch (e: Exception) {
                Log.w(TAG, "purgeOnAppStart failed", e)
            }
        }
        if (removed > 0) {
            Log.i(TAG, "purged $removed legacy cache entr(y/ies)")
        }
    }

    /**
     * Move legacy `cacheDir/af2-<tid>.ledger.jsonl` (+ its `.partial` twin)
     * pairs into [durableDir] and sweep the orphans they leave behind:
     *  - a ledger whose transfer the durable root already owns is a stale
     *    duplicate → delete the legacy copy;
     *  - a `.partial` without any sibling ledger is a true orphan → delete;
     *  - stray `af2-*.tmp` header temps → delete;
     *  - anything whose move failed (I/O error) stays put for the next start.
     * Returns the number of ledgers migrated.
     */
    internal fun migrateLegacyAf2Transfers(legacyDir: File, durableDir: File): Int {
        if (!legacyDir.isDirectory) return 0
        val files = legacyDir.listFiles() ?: return 0
        val legacyTids = files
            .filter { it.name.startsWith("af2-") && it.name.endsWith(".ledger.jsonl") }
            .mapTo(mutableSetOf()) { it.name.removePrefix("af2-").removeSuffix(".ledger.jsonl") }
        var moved = 0
        for (tid in legacyTids) {
            val ledger = File(legacyDir, "af2-$tid.ledger.jsonl")
            val destLedger = File(durableDir, "af2-$tid.ledger.jsonl")
            if (destLedger.exists()) continue // durable root already owns it
            try {
                if (!durableDir.exists()) durableDir.mkdirs()
                val partial = File(legacyDir, "af2-$tid.partial")
                val destPartial = File(durableDir, "af2-$tid.partial")
                if (partial.isFile && !destPartial.exists()) {
                    java.nio.file.Files.move(
                        partial.toPath(), destPartial.toPath(),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                    )
                }
                java.nio.file.Files.move(
                    ledger.toPath(), destLedger.toPath(),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                )
                moved++
            } catch (_: Exception) {
                // Keep the pair in cacheDir; retry at the next startup.
            }
        }
        // Sweep orphans/duplicates the migration did not move.
        legacyDir.listFiles()?.forEach { f ->
            val n = f.name
            if (!n.startsWith("af2-")) return@forEach
            when {
                n.endsWith(".tmp") -> f.delete()
                n.endsWith(".partial") &&
                    n.removePrefix("af2-").removeSuffix(".partial") !in legacyTids -> f.delete()
                n.endsWith(".ledger.jsonl") && File(durableDir, n).exists() -> f.delete()
            }
        }
        return moved
    }

    /** Delete interrupted/partial staging attempts while retaining complete
     * rollback copies explicitly marked by the recovery publisher. */
    internal fun purgeInterruptedEntryStages(entryStage: File): Int {
        var removed = 0
        entryStage.listFiles()?.forEach { attempt ->
            // A marker-only shell can remain if the process died just after
            // ContentStore committed and consumed every source. Do not retain
            // that empty directory forever.
            val keepMarker = File(attempt, PendingRecoveryStore.MANIFEST_NAME).isFile ||
                File(attempt, ".keep").isFile // legacy builds lacked retry metadata
            val keep = attempt.isDirectory && keepMarker &&
                attempt.walkTopDown().any { it.isFile && it.name.endsWith(".partial") }
            if (!keep && attempt.deleteRecursively()) removed++
        }
        if (entryStage.listFiles()?.isEmpty() == true) entryStage.delete()
        return removed
    }
}
