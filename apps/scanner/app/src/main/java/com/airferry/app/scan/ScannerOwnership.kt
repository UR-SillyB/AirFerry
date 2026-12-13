package com.airferry.app.scan

/** Main thread changes the requested generation; only the serial IO executor
 * opens/closes resources. A stopped generation can never enable a successor. */
internal class ScannerOwnership {
    @Volatile private var generation = 0L
    @Volatile private var started = false
    private var lease: TransferMaintenance.Lease? = null // serial IO only

    @Synchronized fun start(): Long {
        started = true
        return ++generation
    }

    @Synchronized fun stop() {
        started = false
        generation++
    }

    fun isCurrent(token: Long): Boolean = started && generation == token

    /** Worker only; cancellation requires no maintenance or ingest lock. */
    fun acquire(token: Long): Boolean {
        check(lease == null)
        lease = TransferMaintenance.acquire { !isCurrent(token) }
        return lease != null
    }

    /** Close every native/file handle BEFORE making cleanup or a successor legal. */
    fun release(closeResources: () -> Unit) {
        try {
            closeResources()
        } finally {
            lease?.close()
            lease = null
        }
    }
}

/** Publication is NOT completion dispatch. Kept across Activity recreation so
 * a background success can be presented by the next visible scanner. Tickets
 * prevent late failures from changing a newer explicit receive attempt. */
internal class ReceivePublication<T> {
    enum class State { Idle, Queued, Failed, Published, Showing }
    var state = State.Idle
        private set
    private var ticket = 0L
    private var result: T? = null

    @Synchronized fun enqueue(): Long? {
        if (state != State.Idle) return null
        state = State.Queued
        return ++ticket
    }
    @Synchronized fun finish(id: Long, value: T) {
        if (id != ticket || state != State.Queued) return
        result = value
        state = State.Published
    }
    /** Returns true ONLY when [id] still matched the current ticket and the
     *  state actually transitioned out of `Queued`. A 重扫 ([reset]) bumps
     *  the ticket, so a stale recovery task's `fail` reports false instead of
     *  silently no-oping — callers must not settle ingest/UI on a ticket they
     *  no longer own. */
    @Synchronized fun fail(id: Long, retry: Boolean = false): Boolean {
        if (id != ticket || state != State.Queued) return false
        state = if (retry) State.Idle else State.Failed
        return true
    }
    /** True while [id] is still the live, unsettled (Queued) ticket. */
    @Synchronized fun isOwned(id: Long): Boolean = id == ticket && state == State.Queued
    @Synchronized fun takeForDisplay(): T? {
        if (state != State.Published) return null
        state = State.Showing
        return result
    }
    @Synchronized fun returnedFromResult(): Boolean {
        if (state != State.Showing) return false
        reset()
        return true
    }
    @Synchronized fun reopen() {
        if (state == State.Failed) reset()
    }
    @Synchronized fun blocksIngest(): Boolean = state != State.Idle
    @Synchronized fun reset() {
        ticket++
        result = null
        state = State.Idle
    }
}
