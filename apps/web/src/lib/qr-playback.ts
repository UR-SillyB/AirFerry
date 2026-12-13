/** Separate neighbouring finders on dense AF-Grid screens without shrinking
 * sparse grids or overriding an explicit quiet zone. */
export function playbackMargin(mode: "afgrid" | "qr", count: number, side: number, override: number): number {
  if (override > 0) return Math.min(8, Math.max(1, override))
  if (count === 1 || (mode !== "qr" && count >= 12 && side >= 145)) return 4
  return 2
}

/** Keep the requested cadence across quantized rAF timestamps. A slightly
 * early tick consumes one interval. Long gaps never trigger a catch-up burst. */
export function nextPlaybackTick(previous: number, ts: number, interval: number): number | null {
  const delta = ts - previous
  if (interval === 0 || delta > 3 * interval) return ts
  const steps = Math.floor((delta + 0.5) / interval)
  return steps > 0 ? previous + steps * interval : null
}

/** The caller initializes the white quiet zone once per buffer geometry. */
export function writeMatrix(
  pixels: Uint32Array,
  matrix: Uint8Array,
  side: number,
  scale: number,
  margin: number
): void {
  const width = (side + margin * 2) * scale
  const rowLength = side * scale
  let start = margin * scale * (width + 1)
  let src = 0
  for (let y = 0; y < side; y++) {
    let dst = start
    for (let x = 0; x < side; x++) {
      const color = matrix[src++] === 0 ? 0xffffffff : 0xff000000
      for (let dx = 0; dx < scale; dx++) pixels[dst++] = color
    }
    for (let dy = 1; dy < scale; dy++) {
      pixels.copyWithin(start + dy * width, start, start + rowLength)
    }
    start += scale * width
  }
}

/** 100 ms of lookahead at 240 Hz. Four version-40 matrices per screen batch
 * occupy just under 3 MiB across queued and in-flight batches combined. */
export const QR_QUEUE_CAPACITY = 24
/** Start painting as soon as 4 batches (~65 ms at 60 Hz) are ready instead of
 * waiting for the full 24-batch lookahead (~400 ms) before the first paint. */
export const QR_PRIME_BATCHES = 4
const QR_REFILL_BATCHES = 4

export interface QrPosition {
  frames: number
  bytes: number
  firstPassBytes: number
  epoch: number
  chunkIndex: number
}

export interface QrStreamStats extends QrPosition {
  fps: number
  symbolsPerSecond: number
  throughputBps: number
  elapsedMs: number
}

export interface QrFrameBatch {
  type: "qrFrame"
  jobId: number
  /** Requested grid size, even if a stage boundary yielded fewer matrices. */
  count: number
  matrix: Uint8Array
  position: QrPosition
}

export function createQrPlayback(worker: Worker, jobId: number) {
  const queue: QrFrameBatch[] = []
  const recycled: ArrayBuffer[] = []
  let pending = 0
  let primed = false
  let disposed = false
  let since: number | null = null
  let elapsed = 0
  let screens = 0
  let initialFrames = 0
  let initialBytes = 0
  let displayed: QrPosition = {
    frames: 0, bytes: 0, firstPassBytes: 0, epoch: 1, chunkIndex: -1,
  }

  const onMessage = ({ data }: MessageEvent<QrFrameBatch>) => {
    if (data?.type !== "qrFrame" || data.jobId !== jobId || pending === 0 || disposed) return
    pending--
    queue.push(data)
    if (queue.length >= QR_PRIME_BATCHES) primed = true
  }
  worker.addEventListener("message", onMessage)

  const pause = () => {
    if (since !== null) elapsed += performance.now() - since
    since = null
  }

  return {
    peek(count: number): QrFrameBatch | undefined {
      if (disposed) return
      const available = QR_QUEUE_CAPACITY - pending - queue.length
      if (available >= QR_REFILL_BATCHES) {
        // Ownership cycles between the worker and UI. These buffers have
        // already been drawn and need no longer stay on the main thread.
        const buffers = recycled.splice(0)
        worker.postMessage({ type: "qrPull", jobId, count, batches: available, buffers }, buffers)
        pending += available
      }
      return primed ? queue[0] : undefined
    },
    present(batch: QrFrameBatch): void {
      if (queue[0] !== batch) return
      queue.shift()
      recycled.push(batch.matrix.buffer as ArrayBuffer)
      if (since === null) since = performance.now()
      displayed = batch.position
      if (++screens === 1) {
        initialFrames = displayed.frames
        initialBytes = displayed.bytes
      }
    },
    stats(): QrStreamStats {
      const elapsedMs = elapsed + (since === null ? 0 : performance.now() - since)
      // The clock starts at the first paint. Measure only the following
      // intervals, and count a partial multi-code screen as one paint.
      const rate = screens > 1 && elapsedMs > 0 ? 1000 / elapsedMs : 0
      return {
        ...displayed,
        elapsedMs,
        fps: Math.max(0, screens - 1) * rate,
        symbolsPerSecond: (displayed.frames - initialFrames) * rate,
        throughputBps: (displayed.bytes - initialBytes) * rate,
      }
    },
    pause,
    dispose(): void {
      disposed = true
      pause()
      worker.removeEventListener("message", onMessage)
      queue.length = 0
      recycled.length = 0
      pending = 0
    },
  }
}

export type QrPlayback = ReturnType<typeof createQrPlayback>
