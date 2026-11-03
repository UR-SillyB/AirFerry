package com.airferry.app

import android.app.Application
import com.airferry.app.scan.CacheCleanup
import com.airferry.app.scan.ContentStore

/**
 * Process-wide startup: migrate legacy received/ once, then purge orphaned cache.
 *
 * Both steps do real disk IO (the legacy migration even reads whole files and
 * hashes them) — running them on the main thread ANR-risks app start when the
 * legacy tree is large, and neither needs to finish before the first frame.
 * ContentStore's store-level @Synchronized keeps the background migration
 * ordered against any UI-driven store access.
 */
class AirFerryApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // Reserve the barrier synchronously before the first Activity can start.
        // Scanner acquire cannot overtake this delayed thread; PendingRecoveryStore
        // stays inside the exclusive pass so it never consumes a live staging file.
        val startupTask = com.airferry.app.scan.TransferMaintenance.startupTask {
            try {
                ContentStore.migrateLegacyReceivedIfNeeded(this)
            } catch (_: Exception) {
                // Non-fatal: list will simply be empty until next receive.
            }
            CacheCleanup.purgeOnAppStart(this)
        }
        Thread(startupTask).apply {
            name = "af2-startup-maintenance"
            isDaemon = true
        }.start()
    }
}
