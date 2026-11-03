/** UI-only prepare progress: reject stale jobs and publish at most every 150 ms. */
export interface PrepareProgress {
  done: number
  total: number
}

export function createPrepareProgressGate() {
  let previous: (PrepareProgress & { jobId: number; at: number }) | null = null
  return (
    msg: { jobId?: unknown; done?: unknown; total?: unknown },
    epoch: number,
    issuedEpoch: number,
    now = performance.now()
  ): PrepareProgress | null => {
    if (msg.jobId !== epoch || issuedEpoch !== epoch) return null
    const { done, total } = msg
    if (
      typeof done !== "number" || typeof total !== "number" ||
      !Number.isSafeInteger(done) || !Number.isSafeInteger(total) ||
      total <= 0 || done < 0 || done > total
    ) return null
    if (previous?.jobId === epoch) {
      if (total !== previous.total || done <= previous.done) return null
      if (done !== total && now - previous.at < 150) return null
    }
    previous = { jobId: epoch, done, total, at: now }
    return { done, total }
  }
}
