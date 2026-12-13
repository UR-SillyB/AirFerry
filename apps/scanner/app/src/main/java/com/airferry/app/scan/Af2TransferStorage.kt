package com.airferry.app.scan

import java.io.File

/**
 * Location of the ACTIVE AF2 spill/ledger files (`af2-<tid>.partial` +
 * `af2-<tid>.ledger.jsonl`).
 *
 * Legacy builds kept them in `cacheDir`, which the system may trim at any
 * time (`pm trim-caches`, storage-low callbacks): an in-flight §12 resume
 * breakpoint could vanish mid-transfer. The durable root therefore lives
 * under `filesDir`, which only explicit user/system app-data clears remove.
 * [com.airferry.app.CacheCleanup] migrates leftovers from the old location
 * once at startup (under the maintenance lock).
 */
object Af2TransferStorage {
    const val DIR_NAME = "af2-transfers"

    /** Root under [filesDir], created on demand. */
    fun root(filesDir: File): File {
        val root = File(filesDir, DIR_NAME)
        if (!root.exists()) root.mkdirs()
        return root
    }
}