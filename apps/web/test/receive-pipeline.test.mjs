import test from "node:test"
import assert from "node:assert/strict"
import { DecodeDemand, IngestBacklog } from "../src/lib/receive-pipeline.ts"

test("decoded screens survive receiver stalls in order with bounded posts and memory", () => {
  const queue = new IngestBacklog()
  const batches = []
  const post = frames => batches.push(frames.map(f => f[0]))
  const screen = i => Array.from({ length: 4 }, (_, j) => Uint8Array.of(i * 4 + j))
  for (let i = 0; i < 34; i++) assert.equal(queue.offer(screen(i), post), true)
  assert.equal(queue.full, true)
  assert.equal(queue.offer(screen(34), post), false)
  assert.equal(batches.length, 2)
  queue.acknowledge(post)
  assert.equal(queue.full, false)
  assert.equal(queue.offer(screen(34), post), true)
  for (let i = 0; i < 10; i++) queue.acknowledge(post)
  assert.deepEqual(batches.map(b => b.length), [4, 4, 16, 16, 16, 16, 16, 16, 16, 16, 4])
  assert.deepEqual(batches.flat(), Array.from({ length: 140 }, (_, i) => i))
  queue.offer(screen(35), post)
  queue.offer(screen(36), post)
  queue.offer(screen(37), post)
  queue.reset()
  queue.acknowledge(post)
  assert.equal(batches.length, 13)
  queue.offer(screen(38), post)
  assert.equal(batches.length, 14)
})

test("decoder demand grows only under repeated pressure, respects cap and retires idle tail slots", () => {
  const pool = new DecodeDemand()
  assert.equal(pool.resize(1, [true], 1), 0)
  assert.equal(pool.resize(10, [true], 3), 0)
  assert.equal(pool.resize(600, [true], 3), 0)
  assert.equal(pool.resize(650, [true], 3), 1)
  assert.equal(pool.resize(680, [true, true], 3), 0)
  assert.equal(pool.resize(730, [true, true], 3), 0)
  assert.equal(pool.resize(940, [true, true], 3), 0)
  assert.equal(pool.resize(960, [true, true], 3), 1)
  assert.equal(pool.resize(1000, [true, true, true], 3), 0)
  assert.equal(pool.resize(11_500, [false, false, true], 3), 0)
  assert.equal(pool.resize(11_530, [false, false, false], 3), 0)
  assert.equal(pool.resize(21_550, [false, false, false], 3), -1)
  assert.equal(pool.resize(41_550, [true, false], 3), 0)
  assert.equal(pool.resize(51_560, [false, false], 3), -1)
  assert.equal(pool.resize(71_560, [false], 3), 0)
})

test("IngestBacklog accepts custom higher buffer capacity for 60fps OPFS stalls", () => {
  const queue = new IngestBacklog(256)
  const post = () => undefined
  for (let i = 0; i < 258; i++) assert.equal(queue.offer([Uint8Array.of(i)], post), true)
  assert.equal(queue.full, true)
  assert.equal(queue.offer([Uint8Array.of(258)], post), false)
})
