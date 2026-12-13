import assert from "node:assert/strict"
import test from "node:test"
import { existsSync, readFileSync } from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import vm from "node:vm"
import ts from "typescript"
import * as paths from "../src/lib/sender-path.ts"
import * as ownership from "../src/lib/transfer-ownership.ts"
import * as types from "../src/types.ts"
import * as stager from "../src/lib/chunk-stager.ts"
import * as playback from "../src/lib/qr-playback.ts"
import { cacheKey } from "../src/lib/sender-cache.ts"
import { createPrepareProgressGate } from "../src/lib/prepare-progress.ts"

// Execute the real worker message handler with only its WASM boundary mocked.
// The stand-in digest tests cache plumbing, not the already-tested BLAKE3 core.
function prepareWorker(wasm = null, channel = null) {
  let listener
  const messages = []
  let updates = 0
  let encodes = 0
  class Hasher {
    hash = createHash("sha256")
    update(bytes) { updates++; this.hash.update(bytes) }
    update_pair(entry, bytes) { this.update(bytes); entry.update(bytes) }
    digest() { return new Uint8Array(this.hash.digest()) }
    free() {}
  }
  const loader = wasm ? { ...wasm, ensureWasm: async () => {} } : {
    ensureWasm: async () => {},
    Blake3Wasm: Hasher,
    plan_chunks: (_kinds, _paths, sizes, width) => JSON.stringify({
      chunks: sizes.length === 1
        ? Array.from({ length: Math.ceil(sizes[0] / width) }, (_, i) =>
            [0, i * width, Math.min(width, sizes[0] - i * width)])
        : [Array.from(sizes).flatMap((size, i) => size ? [i, 0, size] : [])],
    }),
    encode_chunk_balanced: () => {
      encodes++
      return { codec: () => 0, into_data: () => new Uint8Array() }
    },
  }
  const source = readFileSync(new URL("../src/workers/compress.worker.ts", import.meta.url), "utf8")
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText
  vm.runInNewContext(code, {
    exports: {}, TextEncoder, Uint8Array, Float64Array, MessagePort, clearTimeout,
    self: { addEventListener: (_type, fn) => { listener = fn } },
    postMessage: (msg, transfer) => messages.push(structuredClone(msg, { transfer })),
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    require: (id) => ({
      "@/lib/sender-path": paths, "@/lib/transfer-ownership": ownership,
      "@/types": types, "@/wasm/loader": loader,
      "@/lib/chunk-stager": stager, "@/lib/qr-playback": playback,
    })[id],
  })
  if (channel) {
    listener({ data: { type: "encoderRole", port: channel.port2 } })
    listener({ data: { type: "attachEncoderPort", port: channel.port1 } })
  }
  let jobId = 0
  return async (input, cachedKey = null) => {
    const id = ++jobId
    listener({ data: { jobId: id, ...input } })
    const waitFor = async (phase) => {
      for (let i = 0; i < 200; i++) {
        const error = messages.find((m) => m.jobId === id && m.phase === "error")
        assert.equal(error, undefined, error?.message)
        const found = messages.find((m) => m.jobId === id && m.phase === phase)
        if (found) return found
        await new Promise((resolve) => setImmediate(resolve))
      }
      assert.fail(`missing worker phase ${phase}`)
    }
    const probe = await waitFor("probe")
    const key = await cacheKey(probe.entries, 8 * 1024 * 1024)
    const before = updates
    listener({ data: { type: "prepareContinue", jobId: id, useCache: key === cachedKey } })
    const done = await waitFor("done")
    return {
      key, probe, done, passUpdates: updates - before, encodes, messages,
      send: (data, transfer = []) =>
        listener({ data: structuredClone({ ...data, jobId: id }, { transfer }) }),
    }
  }
}

const selection = (content) => [
  { id: "file", kind: "file", file: new File(["binary"], "data.bin", { lastModified: 123 }) },
  { id: "text", kind: "text", name: "note", content },
]

test("mixed text resend hits cache; equal-byte-length edits miss and old metadata keys cannot hit", async () => {
  const prepare = prepareWorker()
  const firstFiles = paths.itemsToFiles(selection("你好"))
  const first = await prepare({ files: firstFiles })
  assert.ok(first.passUpdates > 0)
  assert.equal(first.done.entries[1].kind, 1, "mixed text remains a file on the wire")
  assert.equal(firstFiles[1].file.lastModified, 0)
  const second = await prepare({ files: paths.itemsToFiles(selection("你好")) }, first.key)
  assert.equal(second.done.cached, true)
  assert.equal(second.passUpdates, 0, "cache hit skips the full preparation hash pass")
  const edited = await prepare({ files: paths.itemsToFiles(selection("您好")) }, first.key)
  assert.equal(edited.probe.entries[1].size, first.probe.entries[1].size)
  assert.notEqual(edited.key, first.key)
  assert.notEqual(edited.done.cached, true)
  assert.ok(edited.passUpdates > 0)
  const legacy = first.probe.entries.map((e, i) => i === 1 ? { ...e, fingerprint: `${e.size}:0` } : e)
  assert.notEqual(await cacheKey(legacy, 8 * 1024 * 1024), first.key)
})

test("single and mixed text use the same content fingerprint, distinct from legacy FNV stamps", async () => {
  const prepare = prepareWorker()
  const single = await prepare({ text: "你好", name: "note.txt" })
  const mixed = await prepare({ files: paths.itemsToFiles(selection("你好")) })
  const stamp = single.probe.entries[0].fingerprint
  assert.equal(stamp, mixed.probe.entries[1].fingerprint)
  assert.match(stamp, /^t:6:blake3:[0-9a-f]{64}$/)
  const second = await prepare({ text: "你好", name: "note.txt" }, single.key)
  assert.equal(second.done.cached, true)
  const edited = await prepare({ text: "您好", name: "note.txt" }, single.key)
  assert.notEqual(edited.key, single.key)
})

test("prepare progress rejects stale jobs, throttles updates, and always publishes completion", () => {
  const gate = createPrepareProgressGate()
  const msg = (jobId, done, total = 100) => ({ jobId, done, total })
  assert.equal(gate(msg(1, 1), 2, 2, 0), null)
  assert.equal(gate(msg(2, 1), 2, -1, 0), null)
  assert.deepEqual(gate(msg(2, 1), 2, 2, 0), { done: 1, total: 100 })
  assert.equal(gate(msg(2, 2), 2, 2, 100), null)
  assert.deepEqual(gate(msg(2, 3), 2, 2, 150), { done: 3, total: 100 })
  assert.equal(gate(msg(2, 2), 2, 2, 300), null)
  assert.equal(gate(msg(2, NaN), 2, 2, 300), null)
  assert.equal(gate(msg(2, 101), 2, 2, 300), null)
  assert.deepEqual(gate(msg(2, 100), 2, 2, 151), { done: 100, total: 100 })
  assert.equal(gate(msg(2, 100), 2, 2, 400), null)
  assert.deepEqual(gate(msg(3, 1), 3, 3, 152), { done: 1, total: 100 })
})

test("large worker pass reads bounded slices and only pre-encodes the rotated pair", async () => {
  const prepare = prepareWorker()
  const width = 8 * 1024 ** 2
  const size = 8 * width + 1
  const ranges = []
  const file = {
    name: "long.bin", size, lastModified: 1,
    slice(start, end) {
      ranges.push([start, end])
      assert.ok(end - start <= width)
      return { arrayBuffer: async () => new ArrayBuffer(end - start) }
    },
  }
  const result = await prepare({
    files: [{ file, path: "long.bin" }],
    encodeParams: { firstChunk: 8, target: "universal", forceFull: false, channelBps: 336000 },
  })
  assert.equal(result.encodes, 2)
  assert.equal(result.done.chunkCount, 9)
  assert.equal("chunkHashes" in result.done, false, "the hash table stays in the worker")
  assert.equal(ranges.length, 9)
  assert.deepEqual(ranges.at(-1), [8 * width, size])
})

const senderWasm = new URL("../wasm-pkg/transfer_engine_bg.wasm", import.meta.url)

test("worker QR pulls preserve the played sequence across a rotated 8 MiB boundary and cache reuse", {
  skip: !existsSync(senderWasm) && "requires the sender WASM build",
}, async () => {
  const wasm = await import("../wasm-pkg/transfer_engine.js")
  wasm.initSync(readFileSync(senderWasm))
  const prepare = prepareWorker(wasm)
  const width = types.WEB_CHUNK_BYTES
  const file = new File([randomBytes(width), Uint8Array.of(1)], "test.bin", { lastModified: 42 })
  const input = { files: [{ file, path: file.name }], encodeParams: {
    firstChunk: 1, target: "universal", channelBps: 336000,
  } }

  const produce = async (job, redundancyPct, cachedManifestHex) => {
    job.send({ type: "startPlayback", symbolSize: 1400, redundancyPct, cachedManifestHex })
    const ready = job.messages.find((msg) => msg.jobId === job.done.jobId && msg.phase === "playbackReady")
    assert.ok(ready)
    job.send({ type: "qrPull", count: 4, batches: 25 })
    await new Promise((resolve) => setImmediate(resolve))
    const ownFrames = () => job.messages.filter((m) => m.type === "qrFrame" && m.jobId === job.done.jobId)
    assert.equal(ownFrames().length, 0, "the worker independently enforces its buffer cap")
    job.send({ type: "qrPull", count: 4, batches: 24 })
    for (let i = 0; i < 2000 && ownFrames().length < 24; i++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    const frames = ownFrames()
    assert.equal(frames.length, 24)
    let played = 0
    for (const { matrix, position } of frames) {
      const count = new DataView(matrix.buffer).getUint32(0, true)
      assert.ok(count >= 1 && count <= 4)
      played += count
      assert.equal(position.frames, played, "partial batches keep every generated frame")
    }
    assert.ok(frames.some((m) => m.position.chunkIndex === 1))
    assert.ok(frames.some((m) => m.position.chunkIndex === 0))
    assert.ok(frames.at(-1).position.firstPassBytes >= 1)
    const recycled = new ArrayBuffer(4 + 4 * (4 + 177 ** 2))
    const capacity = recycled.byteLength
    job.send({ type: "qrPull", count: 2, batches: 1, buffers: [recycled] }, [recycled])
    assert.equal(recycled.byteLength, 0)
    await new Promise((resolve) => setImmediate(resolve))
    const last = ownFrames().at(-1)
    assert.equal(last.count, 2)
    assert.equal(last.matrix.buffer.byteLength, capacity)
    assert.ok(last.matrix.byteLength < capacity)
    return { ready, frames }
  }

  const original = await prepare(input)
  const clean = await produce(original, 5)
  const cached = await prepare(input, original.key)
  assert.equal(cached.done.cached, true)
  const resent = await produce(cached, 5, clean.ready.manifestHex)
  // Whether staging finished before a given pull can change which screen
  // carries a symbol, but the sequence of symbols is independent of timing.
  const hashes = (frames) => frames.flatMap(({ matrix }) => {
    const view = new DataView(matrix.buffer)
    const count = view.getUint32(0, true)
    let pos = 4
    return Array.from({ length: count }, () => {
      const side = view.getUint32(pos, true)
      pos += 4
      const digest = createHash("sha256").update(matrix.subarray(pos, pos + side * side)).digest("hex")
      pos += side * side
      return digest
    })
  })
  const sent = hashes(clean.frames)
  const replayed = hashes(resent.frames)
  const overlap = Math.min(sent.length, replayed.length)
  assert.deepEqual(sent.slice(0, overlap), replayed.slice(0, overlap))
  for (const redundancy of [15, 40]) {
    await produce(await prepare(input, original.key), redundancy, clean.ready.manifestHex)
  }

  const invalid = await prepare(input, original.key)
  invalid.send({ type: "startPlayback", symbolSize: 1400, redundancyPct: 5, cachedManifestHex: "ff" })
  assert.ok(invalid.messages.some((m) =>
    m.jobId === invalid.done.jobId && m.phase === "playbackError" && m.kind === "cache"
  ))
  const changed = await prepare({
    ...input,
    files: [{ file: new File([new Uint8Array(width), Uint8Array.of(2)], file.name, { lastModified: 42 }), path: file.name }],
  }, original.key)
  changed.send({ type: "startPlayback", symbolSize: 1400, redundancyPct: 5, cachedManifestHex: clean.ready.manifestHex })
  changed.send({ type: "qrPull", count: 4, batches: 24 })
  for (let i = 0; i < 2000; i++) {
    const failure = changed.messages.find((m) => m.jobId === changed.done.jobId && m.phase === "playbackError")
    if (failure) {
      assert.equal(failure.kind, "stage")
      assert.match(failure.message, /hash mismatch/)
      return
    }
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail("the cached manifest did not reject the edited file")
})

test("real helper transfers RAW opening chunks back for playback, including a rotated start", {
  skip: !existsSync(senderWasm) && "requires the sender WASM build",
}, async (t) => {
  const wasm = await import("../wasm-pkg/transfer_engine.js")
  wasm.initSync(readFileSync(senderWasm))
  const channel = new MessageChannel()
  t.after(() => { channel.port1.close(); channel.port2.close() })
  const prepare = prepareWorker(wasm, channel)
  const file = new File([randomBytes(2 * 1024 * 1024 + 32768)], "media.zip")
  for (const firstChunk of [0, 1]) {
    const job = await prepare({ files: [{ file, path: file.name }],
      encodeParams: { firstChunk, target: "universal", channelBps: 336000, chunkRawSize: 2 << 20 } })
    job.send({ type: "startPlayback", symbolSize: 1680, codeMode: "afgrid", redundancyPct: 15 })
    job.send({ type: "qrPull", count: 4, batches: 12 })
    const own = () => job.messages.filter(m => m.jobId === job.done.jobId)
    for (let i = 0; i < 1000; i++) {
      if (own().some(m => m.phase === "playbackError") || own().filter(m => m.type === "qrFrame").length >= 12) break
      await new Promise(resolve => setImmediate(resolve))
    }
    const failure = own().find(m => m.phase === "playbackError")
    assert.equal(failure, undefined, failure?.message)
    assert.equal(own().filter(m => m.type === "qrFrame").length, 12)
  }
})

for (const [count, symbolSize, side] of [[6, 2400, 149], [12, 2400, 151], [18, 2400, 151], [18, 1680, 125]]) {
  test(`AFgrid auto-selects ${side} modules for ${count} tiles at ${symbolSize} B`, {
    skip: !existsSync(senderWasm) && "requires the sender WASM build",
  }, async (t) => {
    const wasm = await import("../wasm-pkg/transfer_engine.js")
    wasm.initSync(readFileSync(senderWasm))
    const channel = new MessageChannel()
    t.after(() => { channel.port1.close(); channel.port2.close() })
    const prepare = prepareWorker(wasm, channel)
    const file = new File([randomBytes(512 * 1024)], "max18.bin")
    const job = await prepare({ files: [{ file, path: file.name }] })
    job.send({ type: "startPlayback", symbolSize, codeMode: "afgrid", redundancyPct: 5 })
    job.send({ type: "qrPull", count, batches: playback.QR_PRIME_BATCHES })
    const own = () => job.messages.filter(m => m.jobId === job.done.jobId)
    for (let i = 0; i < 1000; i++) {
      if (own().some(m => m.phase === "playbackError") ||
          own().filter(m => m.type === "qrFrame").length >= playback.QR_PRIME_BATCHES) break
      await new Promise(resolve => setImmediate(resolve))
    }
    const failure = own().find(m => m.phase === "playbackError")
    assert.equal(failure, undefined, failure?.message)
    const frames = own().filter(m => m.type === "qrFrame")
    assert.equal(frames.length, playback.QR_PRIME_BATCHES)
    for (const frame of frames) {
      assert.equal(frame.count, count)
      const dv = new DataView(frame.matrix.buffer, frame.matrix.byteOffset, frame.matrix.byteLength)
      assert.equal(dv.getUint32(0, true), count)
      assert.equal(dv.getUint32(4, true), side)
    }
  })
}
