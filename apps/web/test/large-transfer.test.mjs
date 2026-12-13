import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

const wasm = new URL("../wasm-pkg/transfer_engine_bg.wasm", import.meta.url)

test("wasm32 plans 128 GiB and renders a one-byte tail at index 16383 before wrapping", {
  skip: !existsSync(wasm) && "requires the sender WASM build",
}, async () => {
  const { initSync, plan_chunks, Blake3Wasm, SenderBuilderWasm } =
    await import("../wasm-pkg/transfer_engine.js")
  initSync(readFileSync(wasm))
  const chunk = 8 * 1024 ** 2
  const limit = 128 * 1024 ** 3
  const plan = (size, width) => JSON.parse(plan_chunks(
    Uint8Array.of(1), ["huge.bin"], Float64Array.of(size), width
  )).chunks
  assert.deepEqual(plan(limit, chunk).at(-1), [0, limit - chunk, chunk])
  assert.throws(() => plan(limit + 1, 1024 ** 2), /chunk count/)
  // Only the first and last chunks are materialized. The other hashes and
  // entry digest stand in for the worker's bounded preparation pass.
  const hash = bytes => {
    const h = new Blake3Wasm()
    h.update(bytes)
    const digest = h.digest()
    h.free()
    return digest
  }
  // A file crossing a chunk boundary must keep hashing after the chunk
  // hasher is finalized. Both states are fed from one transfer buffer.
  const entry = new Blake3Wasm()
  entry.update(Uint8Array.of(1, 2))
  const part = new Blake3Wasm()
  part.update_pair(entry, Uint8Array.of(3, 4))
  assert.deepEqual(part.digest(), hash(Uint8Array.of(3, 4)))
  part.free()
  entry.update(Uint8Array.of(5))
  assert.deepEqual(entry.digest(), hash(Uint8Array.of(1, 2, 3, 4, 5)))
  entry.free()
  const head = new Uint8Array(chunk)
  const tail = Uint8Array.of(42)
  const headHash = hash(head)
  const tailHash = hash(tail)
  const builder = new SenderBuilderWasm()
  builder.add_meta(1, "huge.bin", limit - chunk + 1, new Uint8Array(32))
  for (let i = 0; i < 16383; i++) builder.add_chunk_hash(headHash)
  builder.add_chunk_hash(tailHash)
  const tx = builder.build_streamed(1400, chunk, 5)
  try {
    assert.throws(() => tx.set_start_chunk(16384))
    tx.set_start_chunk(16383)
    tx.stage_chunk(16383, 0, tail, tailHash)
    tx.stage_chunk(0, 0, head, headHash)
    let sawTail = false
    for (let i = 0; i < 600; i++) {
      tx.next_qr_scratch(1)
      const stats = JSON.parse(tx.stats_json())
      assert.equal(tx.frames_emitted(), stats.frames)
      assert.equal(tx.bytes_emitted(), stats.bytes)
      assert.equal(tx.first_pass_position(), stats.first_pass_bytes)
      if (stats.chunk_index === 0) {
        assert.equal(sawTail, true)
        assert.equal(stats.epoch, 1)
        assert.equal(stats.first_pass_bytes, 1)
        assert.throws(() => tx.set_start_chunk(0))
        return
      }
      if (stats.chunk_index === 16383) sawTail = true
      assert.equal(stats.first_pass_bytes, 0)
    }
    assert.fail("selected window never advanced to chunk 0")
  } finally {
    tx.free()
  }
})

test("Rust RAW estimates count control and group repair overhead at native host limits", {
  skip: !existsSync(wasm) && "requires the sender WASM build",
}, async () => {
  const { initSync, raw_pass_codes } = await import("../wasm-pkg/transfer_engine.js")
  initSync(readFileSync(wasm))
  for (const gib of [8, 16, 128]) {
    const hours = (r, t) => raw_pass_codes(gib * 1024 ** 3, 148 + 32 * gib * 128, t, 8 << 20, r, 0) / (240 * 3600)
    assert.ok(hours(5, 1440) > gib * 1.15)
    assert.ok(hours(15, 1680) < hours(15, 1440))
    assert.ok(hours(40, 1680) > hours(15, 1680))
  }
  assert.equal(raw_pass_codes(8, 100, 0, 8 << 20, 15, 0), 0)
})
