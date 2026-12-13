import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import vm from "node:vm"
import ts from "typescript"
import { TileTracker } from "../src/lib/qr-tracking-policy.ts"

test("a transferable cropped frame writes directly into FAST and releases its worker on error", async () => {
  const source = readFileSync(new URL("../src/workers/qr-decode.worker.ts", import.meta.url), "utf8")
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText
  const heap = new ArrayBuffer(4096)
  let next = 32
  const reads = []
  const replies = []
  const fast = {
    HEAPU8: new Uint8Array(heap),
    HEAPU32: new Uint32Array(heap),
    HEAP32: new Int32Array(heap),
    _airferry_wasm_track(_ptr, _len, op) { return op === 0 ? 1 : 0 },
    _malloc(size) {
      const address = next
      next += size
      return address
    },
    _airferry_wasm_decode_multi_y(ptr, length, width, height, stride) {
      reads.push([ptr, length, width, height, stride, this.HEAPU8[ptr]])
      return 0
    },
  }
  let dispatch
  const postMessage = msg => replies.push(msg)
  vm.runInNewContext(code + "\nfastMod = mockFast; tracker = new MockTracker(fastMod)", {
    exports: {}, require: () => ({}), mockFast: fast, MockTracker: TileTracker,
    postMessage, self: { postMessage, addEventListener(_, fn) { dispatch = fn } },
  })
  let closed = 0
  let address
  const rect = { x: 2, y: 4, width: 16, height: 10 }
  const frame = {
    format: "I420", visibleRect: rect,
    allocationSize(opts) {
      assert.equal(opts.rect, rect)
      return 300
    },
    async copyTo(target, opts) {
      assert.equal(opts.rect, rect)
      assert.equal(target.buffer, heap)
      address = target.byteOffset
      target[4] = 37
      return [{ offset: 4, stride: 20 }]
    },
    close() { closed++ },
  }
  const send = frame => dispatch({ data: { type: "decode", jobId: 8, frame, width: 16, height: 10 } })
  await send(frame)
  assert.deepEqual(reads, [[address + 4, 196, 16, 10, 20, 37]])
  assert.equal(replies[0].direct, true)
  await send({ ...frame, async copyTo() { throw Error("unsupported destination") } })
  await send({ ...frame, async copyTo() { return [{ offset: 160, stride: 20 }] } })
  await send({ ...frame, format: "RGBA" })
  assert.equal(closed, 4)
  assert.equal(reads.length, 1)
  assert.equal(replies.length, 4)
  for (const reply of replies.slice(1)) {
    assert.equal(reply.type, "decoded")
    assert.equal(reply.copyFailed, true)
    assert.equal(reply.jobId, 8)
  }
})

test("FAST worker forwards INLINE_FEC and rejects unknown and truncated records", () => {
  const source = readFileSync(new URL("../src/workers/qr-decode.worker.ts", import.meta.url), "utf8")
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText
  const parse = vm.runInNewContext(code + "\nparsePacked", {
    exports: {}, require: () => ({ MAX_TRACKED_CODES: 16 }), self: { addEventListener() {} },
  })
  const record = (type, length) => {
    const bytes = new Uint8Array(8 + length + 16)
    const header = new DataView(bytes.buffer)
    header.setUint32(0, 1, true)
    header.setUint32(4, length, true)
    bytes.set([65, 70, 2, type], 8)
    return parse(bytes)
  }
  assert.equal(record(7, 286)[0].payload[3], 7)
  assert.equal(record(7, 29).length, 0)
  assert.equal(record(8, 286).length, 0)
  assert.equal(record(6, 20).length, 1)
})
