package com.airferry.app.scan

/**
 * Background-only maintenance mutex and exclusive process-wide scanner lease.
 *
 * A lease spans initialization, ingest, recovery and asynchronous close. New
 * Activities wait off-main until the previous owner's handles are closed.
 * Maintenance refuses active leases rather than unlinking a live RAF.
 *
 * Lock order: maintenance -> ingest is allowed; ingest -> maintenance is NOT.
 * Acquire/release the lease outside runExclusive. Ingest needs no maintenance
 * lock: ownership cannot change until its final serialized close has finished.
 */
object TransferMaintenance {
    val lock = java.lang.Object()
    private var owner: Lease? = null
    private var startupPending = 0

    /** Default bound for the startup task's lease wait. A long-lived scan
     * session must never starve startup maintenance (and its
     * `startupPending` barrier must never hold scanner acquisition hostage
     * forever): after the bound the pass is skipped and the next launch
     * retries. */
    const val DEFAULT_STARTUP_LEASE_WAIT_MS = 30_000L

    /** Reserve on Application.onCreate BEFORE starting the worker. Scanner
     * acquisition cannot overtake a delayed startup thread. The entire retry
     * pass stays exclusive: retryAll must never consume a live staging file.
     *
     * The exclusive wait is BOUNDED by [leaseWaitMs]: while a scanner lease
     * is held the task would otherwise wait forever, keeping
     * `startupPending` raised — which blocks every later lease acquisition
     * and permanently starves startup maintenance. On timeout the action is
     * skipped (best-effort housekeeping retries at the next launch) and the
     * barrier is always released. */
    fun startupTask(
        leaseWaitMs: Long = DEFAULT_STARTUP_LEASE_WAIT_MS,
        action: () -> Unit,
    ): Runnable {
        synchronized(lock) { startupPending++ }
        return Runnable {
            synchronized(lock) {
                try {
                    val deadlineNanos = System.nanoTime() + leaseWaitMs * 1_000_000
                    while (owner != null) {
                        val remainingMs = (deadlineNanos - System.nanoTime()) / 1_000_000
                        if (remainingMs <= 0) return@Runnable // skip; the barrier still releases
                        lock.wait(remainingMs)
                    }
                    action()
                } finally {
                    startupPending--
                    lock.notifyAll()
                }
            }
        }
    }

    class Lease internal constructor() : AutoCloseable {
        override fun close() {
            synchronized(lock) {
                // Idempotent: a delayed old close cannot release a newer owner.
                if (owner === this) {
                    owner = null
                    lock.notifyAll()
                }
            }
        }
    }

    /** Must run on a worker. Cancellation never needs the maintenance lock. */
    fun acquire(cancelled: () -> Boolean): Lease? = synchronized(lock) {
        while ((owner != null || startupPending > 0) && !cancelled()) lock.wait(100)
        if (cancelled()) null else Lease().also { owner = it }
    }

    /** Check and action are atomic with respect to acquiring a scanner lease. */
    fun whenIdle(action: () -> Unit): Boolean = synchronized(lock) {
        if (owner != null) false else {
            action()
            true
        }
    }
}
