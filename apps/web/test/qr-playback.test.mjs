import assert from "node:assert/strict"
import test from "node:test"
import { playbackMargin, createQrPlayback, nextPlaybackTick, QR_PRIME_BATCHES, QR_QUEUE_CAPACITY, writeMatrix } from "../src/lib/qr-playback.ts"

test("60 fps remains even on quantized 60/120 Hz displays and resumes without a burst", () => {
  for (const hz of [60, 120]) {
    let tick = -Infinity
    let count = 0
    for (let i = 0; i < hz * 10; i++) {
      const next = nextPlaybackTick(tick, Math.round(i * 10000 / hz) / 10, 1000 / 60)
      if (next === null) continue
      tick = next
      count++
    }
    assert.equal(count, 600)
    assert.equal(nextPlaybackTick(tick, 11000, 1000 / 60), 11000)
    assert.equal(nextPlaybackTick(11000, 11008, 1000 / 60), null)
  }
})

test("row expansion fully replaces previous pixels and keeps both quiet zones", () => {
  for (const scale of [1, 2, 3, 5]) for (const margin of [2, 4]) {
    const width = (3 + 2 * margin) * scale
    const pixels = new Uint32Array(width * width).fill(0xffffffff)
    for (const flip of [0, 1]) {
      const matrix = Uint8Array.from({ length: 9 }, (_, i) => (i + flip) % 2)
      writeMatrix(pixels, matrix, 3, scale, margin)
      for (let i = 0; i < pixels.length; i++) {
        const x = Math.floor((i % width) / scale) - margin
        const y = Math.floor(i / width / scale) - margin
        const dark = x >= 0 && y >= 0 && x < 3 && y < 3 && matrix[y * 3 + x]
        assert.equal(pixels[i], dark ? 0xff000000 : 0xffffffff)
      }
    }
  }
})

test("lookahead is bounded and only presented QR frames affect displayed stats", () => {
  const worker = new EventTarget()
  const pulls = []
  worker.postMessage = (pull, transfer) => pulls.push(structuredClone(pull, { transfer }))
  const stream = createQrPlayback(worker, 9)
  const frame = (i, count = 4, jobId = 9) => worker.dispatchEvent(new MessageEvent("message", {
    data: {
      type: "qrFrame", jobId, count, matrix: Uint8Array.of(i),
      position: { frames: i * count, bytes: i * 587, firstPassBytes: i, epoch: 1, chunkIndex: 0 },
    },
  }))
  assert.equal(stream.peek(4), undefined)
  assert.deepEqual(pulls, [{ type: "qrPull", jobId: 9, count: 4, batches: QR_QUEUE_CAPACITY, buffers: [] }])
  frame(0, 4, 8)
  for (let i = 1; i < QR_PRIME_BATCHES; i++) frame(i)
  assert.equal(stream.peek(4), undefined, "warm the initial prime buffer")
  for (let i = QR_PRIME_BATCHES; i <= QR_QUEUE_CAPACITY; i++) frame(i)
  assert.equal(stream.stats().frames, 0, "a full prefetch queue has not played anything")

  for (let i = 1; i <= 4; i++) {
    const batch = stream.peek(4)
    assert.equal(batch.matrix[0], i)
    stream.present(batch)
    if (i === 1) {
      const first = stream.stats()
      assert.equal(first.fps, 0)
      assert.equal(first.symbolsPerSecond, 0)
      assert.equal(first.throughputBps, 0)
    }
  }
  assert.equal(pulls.length, 1)
  const next = stream.peek(1)
  const { buffers, ...refill } = pulls.at(-1)
  assert.deepEqual(refill, { type: "qrPull", jobId: 9, count: 1, batches: 4 })
  assert.deepEqual(buffers.map((buffer) => new Uint8Array(buffer)[0]), [1, 2, 3, 4])
  assert.equal(next.count, 4, "a mode switch preserves the older queued grid")
  assert.equal(stream.stats().frames, 16)
  stream.pause()
  const paused = stream.stats()
  assert.equal(paused.symbolsPerSecond, 4 * paused.fps)
  frame(QR_QUEUE_CAPACITY + 1, 1)
  assert.deepEqual(stream.stats(), paused, "late prefetch while paused does not advance progress or time")
  assert.equal(stream.peek(1), next, "resume reuses the first undisplayed batch")
  stream.present(next)
  assert.equal(stream.stats().frames, 20)
  assert.equal(stream.stats().firstPassBytes, 5)

  stream.dispose()
  frame(99)
  assert.equal(stream.peek(4), undefined)
  assert.equal(stream.stats().frames, 20)
  assert.equal(pulls.length, 2)
})

test("one 64 ms encoding gap is covered at 60, 120 and 240 Hz", () => {
  for (const fps of [60, 120, 240]) {
    for (const count of [1, 2, 4]) {
      const worker = new EventTarget()
      let queued = 0
      worker.postMessage = ({ batches }) => { queued += batches }
      const stream = createQrPlayback(worker, 1)
      let generated = 0
      const produce = () => {
        while (queued > 0) {
          queued--
          generated++
          worker.dispatchEvent(new MessageEvent("message", {
            data: {
              type: "qrFrame", jobId: 1, count, matrix: Uint8Array.of(generated),
              position: { frames: generated * count, bytes: generated, firstPassBytes: 0, epoch: 1, chunkIndex: 0 },
            },
          }))
        }
      }
      stream.peek(count)
      produce()
      for (let i = 1; i <= 4 + Math.ceil(0.064 * fps); i++) {
        const batch = stream.peek(count)
        assert.equal(batch?.matrix[0], i)
        stream.present(batch)
      }
      produce()
      assert.equal(stream.peek(count).matrix[0], 5 + Math.ceil(0.064 * fps))
      stream.dispose()
    }
  }
})

test("dense AF-Grid uses wider automatic quiet zones without changing QR or six-tile playback", () => {
  assert.equal(playbackMargin("afgrid", 12, 149, 0), 4)
  assert.equal(playbackMargin("afgrid", 18, 149, 3), 3)
  assert.equal(playbackMargin("afgrid", 6, 125, 0), 2)
  assert.equal(playbackMargin("qr", 12, 161, 0), 2)
  assert.equal(playbackMargin("qr", 1, 125, 0), 4)
})
