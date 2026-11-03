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

    /** Reserve on Application.onCreate BEFORE starting the worker. Scanner
     * acquisition cannot overtake a delayed startup thread. The entire retry
     * pass stays exclusive: retryAll must never consume a live staging file. */
    fun startupTask(action: () -> Unit): Runnable {
        synchronized(lock) { startupPending++ }
        return Runnable {
            synchronized(lock) {
                try {
                    while (owner != null) lock.wait()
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
