import assert from "node:assert/strict"
import test from "node:test"

import { createChunkStager } from "../src/lib/chunk-stager.ts"

function fakeStager(chunkCount, firstChunk = 0, loadChunk) {
  let live = true
  let current = -1
  const requests = []
  const staged = new Set()
  const errors = []
  const session = {
    next_chunk_index: () => current < 0 ? firstChunk : (current + 1) % chunkCount,
    is_staged: (i) => staged.has(i),
    stage_chunk(i, _codec, _data, rawHash) {
      assert.equal(rawHash.length, 32)
      staged.add(i)
    },
  }
  const stager = createChunkStager({
    session, chunkCount, firstChunk,
    isLive: () => live,
    async load(index) {
      requests.push(index)
      await loadChunk?.(index)
      return { codec: 0, data: new Uint8Array(4), rawHash: new Uint8Array(32) }
    },
    onError: (index, error) => errors.push({ index, error }),
  })
  return {
    stager, staged, requests, errors,
    consume(index) {
      current = index
      staged.delete(index)
    },
    cancel: () => { live = false },
  }
}
const idle = () => new Promise((resolve) => setImmediate(resolve))

test("single-chunk: reconciles the actual staged slot across epoch wraps", async () => {
  const { stager, requests, consume } = fakeStager(1)
  stager.prefetch()
  stager.prefetch()
  await idle()
  assert.deepEqual(requests, [0])
  consume(0)
  stager.prefetch()
  stager.prefetch()
  await idle()
  assert.deepEqual(requests, [0, 0])
  stager.prefetch()
  await idle()
  assert.deepEqual(requests, [0, 0])
  consume(0)
  stager.prefetch()
  await idle()
  assert.deepEqual(requests, [0, 0, 0])
})

test("multi-chunk: stages only the next window and wraps at the end", async () => {
  const { stager, staged, consume } = fakeStager(3)
  stager.prefetch()
  await idle()
  assert.deepEqual([...staged], [0, 1])
  consume(0)
  stager.prefetch()
  await idle()
  assert.deepEqual([...staged], [1])
  consume(1)
  stager.prefetch()
  await idle()
  assert.deepEqual([...staged], [2])
  consume(2)
  stager.prefetch()
  await idle()
  assert.deepEqual([...staged], [0])
})

test("concurrent requests deduplicate and cancellation ignores pending disk reads", async () => {
  let finishRead
  const { stager, staged, requests, cancel } = fakeStager(2, 0, () => new Promise(
    (resolve) => { finishRead = resolve }
  ))
  stager.prefetch()
  const first = stager.require(new Error("AF2_CHUNK_NOT_STAGED:0"))
  assert.equal(first, stager.require("AF2_CHUNK_NOT_STAGED:0"))
  assert.equal(stager.require(new Error("something else")), null)
  await idle()
  assert.deepEqual(requests, [0], "only one disk read in flight")
  cancel()
  finishRead()
  await first
  await idle()
  assert.deepEqual(requests, [0], "the queued read did not start")
  assert.deepEqual([...staged], [], "a late read did not touch released WASM")
})

test("rotated 128 GiB bootstrap stages the last chunk then wraps to zero", async () => {
  const { stager, requests } = fakeStager(16384, 16383)
  stager.prefetch()
  stager.prefetch()
  await idle()
  assert.deepEqual(requests, [16383, 0])
})

test("a terminal staging failure surfaces once", async () => {
  const mismatch = new Error("hash mismatch")
  const { stager, errors } = fakeStager(1, 0, () => { throw mismatch })
  stager.prefetch()
  await assert.rejects(stager.require("AF2_CHUNK_NOT_STAGED:0"), mismatch)
  await idle()
  assert.deepEqual(errors, [{ index: 0, error: mismatch }])
})
