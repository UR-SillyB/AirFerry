import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import vm from "node:vm"
import ts from "typescript"
import * as paths from "../src/lib/sender-path.ts"
import * as ownership from "../src/lib/transfer-ownership.ts"
import * as types from "../src/types.ts"
import { cacheKey } from "../src/lib/sender-cache.ts"
import { createPrepareProgressGate } from "../src/lib/prepare-progress.ts"

// Execute the real worker message handler with only its WASM boundary mocked.
// The stand-in digest tests cache plumbing, not the already-tested BLAKE3 core.
function prepareWorker() {
  let listener
  const messages = []
  let updates = 0
  class Hasher {
    hash = createHash("sha256")
    update(bytes) { updates++; this.hash.update(bytes) }
    digest() { return new Uint8Array(this.hash.digest()) }
    free() {}
  }
  const loader = {
    ensureWasm: async () => {},
    Blake3Wasm: Hasher,
    plan_chunks: (_kinds, _paths, sizes) => JSON.stringify({
      chunks: [Array.from(sizes).flatMap((size, i) => size ? [i, 0, size] : [])],
    }),
    encode_chunk_balanced: () => ({ codec: () => 0, into_data: () => new Uint8Array() }),
  }
  const source = readFileSync(new URL("../src/workers/compress.worker.ts", import.meta.url), "utf8")
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText
  vm.runInNewContext(code, {
    exports: {}, TextEncoder, Uint8Array, Float64Array,
    self: { addEventListener: (_type, fn) => { listener = fn } },
    postMessage: (msg) => messages.push(msg),
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    require: (id) => ({
      "@/lib/sender-path": paths, "@/lib/transfer-ownership": ownership,
      "@/types": types, "@/wasm/loader": loader,
    })[id],
  })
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
    return { key, probe, done, passUpdates: updates - before }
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
