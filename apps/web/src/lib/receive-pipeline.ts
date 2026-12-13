/** Keep decoded payloads through short RaptorQ/OPFS stalls. Queueing the
 * payloads costs < 0.4 MiB for 32 four-code screens even at maximum T.
 * Never queue raw camera frames. Only two posts can be outstanding. */
export class IngestBacklog {
  private waiting: Uint8Array[][] = []
  private inFlight = 0
  private readonly maxWaiting: number

  constructor(maxWaiting = 32) {
    this.maxWaiting = maxWaiting
  }

  get full(): boolean { return this.waiting.length >= this.maxWaiting }

  reset(): void {
    this.waiting.length = 0
    this.inFlight = 0
  }

  offer(payloads: Uint8Array[], send: (batch: Uint8Array[]) => void): boolean {
    if (!payloads.length) return true
    if (this.full) return false
    if (this.inFlight < 2) {
      this.inFlight++
      send(payloads)
    } else {
      this.waiting.push(payloads)
    }
    return true
  }

  acknowledge(send: (batch: Uint8Array[]) => void): void {
    if (!this.inFlight) return
    if (this.waiting.length) {
      // Drain faster than capture without holding up relock / cancellation.
      send(this.waiting.splice(0, 4).flat())
    } else {
      this.inFlight--
    }
  }
}

/** Start with a single tracking lock. Expand only on repeated collisions
 * with outstanding decodes. Idle slots cost a full FAST heap each. */
export class DecodeDemand {
  private lastPressure = -Infinity
  private lastNeeded = 0
  private nextGrowth = 0

  resize(now: number, busy: boolean[], cap: number): -1 | 0 | 1 {
    const n = busy.length
    if (!n) return 0
    const free = busy.indexOf(false)
    if (free === -1 || free === n - 1 || busy[n - 1]) this.lastNeeded = now
    if (free === -1 && n < cap && now >= this.nextGrowth) {
      if (now - this.lastPressure <= 500) {
        this.lastPressure = -Infinity
        this.nextGrowth = now + 250
        return 1
      }
      this.lastPressure = now
    }
    if (n > 1 && !busy[n - 1] && free >= 0 && free < n - 1 && now - this.lastNeeded > 10_000) {
      this.lastNeeded = now
      return -1
    }
    return 0
  }
}
