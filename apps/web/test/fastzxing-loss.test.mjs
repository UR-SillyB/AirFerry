import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"
import vm from "node:vm"
import ts from "typescript"
import { ChunkStore, OpfsJournal } from "../src/workers/receive-storage.ts"
import { writeMatrix } from "../src/lib/qr-playback.ts"

const core = new URL("../wasm-pkg/transfer_engine_bg.wasm", import.meta.url)
const fast = new URL("../src/fastzxing/airferry_zxing.wasm", import.meta.url)

for (const [symbolSize, afgrid, side] of [
  [1400, false, 125], [1432, false, 125], [1680, true, 125],
  [2400, false, 161], [2400, true, 149],
]) test(`four ${afgrid ? "AFGrid" : "QR"} tiles (T=${symbolSize}) recover through FAST with a blocked lane and dropped screens`, {
  skip: !(existsSync(core) && existsSync(fast)) && "requires both WASM builds"
}, async () => {
  const { initSync, SenderBuilderWasm, ReceiverSessionWasm } = await import("../wasm-pkg/transfer_engine.js")
  const { default: load } = await import("../src/fastzxing/airferry_zxing.js")
  initSync(readFileSync(core))
  const binary = new WebAssembly.Module(readFileSync(fast))
  const z = await load({ instantiateWasm: (imports, ready) => ready(new WebAssembly.Instance(binary, imports)) })
  const builder = new SenderBuilderWasm()
  let seed = 12345
  const data = Uint8Array.from({ length: 96 * 1024 }, () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return seed & 255
  })
  builder.add_entry(1, "loss.bin", data)
  const tx = builder.build(symbolSize, 1 << 20, 5)
  if (afgrid) tx.set_code_mode(symbolSize === 2400 ? 2 : 1)
  const rx = new ReceiverSessionWasm()
  const scale = 3
  const tile = (side + 4) * scale
  const width = tile * 2
  const image = new Uint8Array(width * width).fill(255)
  const pixels = new Uint32Array(tile * tile).fill(0xffffffff)
  const src = z._malloc(image.length)
  const length = z._malloc(4)
  const hints = z._malloc(4 * 16)
  let seen = 0
  const screens = []
  try {
    for (let tick = 0; tick < 80 && !rx.is_complete(); tick++) {
      const written = tx.next_qr_scratch(4)
      if (tick % 5 === 3) continue
      const matrices = tx.qr_scratch_view()
      const view = new DataView(matrices.buffer, matrices.byteOffset, written)
      assert.equal(view.getUint32(0, true), 4)
      let offset = 4
      for (let lane = 0; lane < 4; lane++) {
        assert.equal(view.getUint32(offset, true), side)
        offset += 4
        writeMatrix(pixels, matrices.subarray(offset, offset + side * side), side, scale, 2)
        offset += side * side
        let dest = (lane % 2) * tile + Math.floor(lane / 2) * tile * width
        for (let i = 0; i < tile * tile; i += tile, dest += width) {
          if (lane === 1 && tick > 0) image.fill(255, dest, dest + tile)
          else image.set(pixels.subarray(i, i + tile), dest)
        }
      }
      z.HEAPU8.set(image, src)
      const out = tick === 0
        ? z._airferry_wasm_decode_multi_y(src, image.length, width, width, width, length)
        : z._airferry_wasm_decode_regions_y(src, image.length, width, width, width, hints, 4, 0.35, length)
      assert.ok(out, "no QR detected on screen " + tick)
      try {
        const packed = new DataView(z.HEAPU8.buffer, out, z.HEAPU32[length >> 2])
        const count = packed.getUint32(0, true)
        assert.equal(count, tick === 0 ? 4 : 3)
        seen += count
        const frames = []
        screens.push(frames)
        let cursor = 4
        for (let i = 0; i < count; i++) {
          const len = packed.getUint32(cursor, true)
          cursor += 4
          const wire = z.HEAPU8.slice(out + cursor, out + cursor + len)
          frames.push(wire)
          rx.ingest(wire)
          cursor += len
          if (tick === 0) {
            for (let j = 0; j < 4; j++) {
              z.HEAP32[(hints >> 2) + i * 4 + j] = packed.getInt32(cursor + 4 * j, true)
            }
          }
          cursor += 16
        }
        assert.equal(cursor, packed.byteLength)
      } finally {
        z._airferry_wasm_free(out)
      }
      if (tick === 1) {
        // Move the grid by six modules. Two quiet modules and four data
        // modules leave the frame, with one other tile already occluded.
        const expected = screens.at(-1).map(v => Buffer.from(v).toString("hex")).sort()
        for (const sign of [-1, 1]) {
          const shifted = new Uint8Array(image.length).fill(255)
          // AFGrid needs its edge finders, so test jitter within its quiet zone.
          const cut = (afgrid ? 2 : 6) * scale
          for (let row = 0; row < width; row++) {
            const srcStart = row * width + (sign < 0 ? cut : 0)
            shifted.set(image.subarray(srcStart, srcStart + width - cut), row * width + (sign > 0 ? cut : 0))
          }
          z.HEAPU8.set(shifted, src)
          for (const tracked of [false, true]) {
            const decoded = tracked
              ? z._airferry_wasm_decode_regions_y(src, image.length, width, width, width, hints, 4, 0.35, length)
              : z._airferry_wasm_decode_multi_y(src, image.length, width, width, width, length)
            assert.ok(decoded)
            try {
              const bytes = z.HEAPU8.slice(decoded, decoded + z.HEAPU32[length >> 2])
              const view = new DataView(bytes.buffer)
              const got = []
              let pos = 4
              for (let i = 0; i < view.getUint32(0, true); i++) {
                const n = view.getUint32(pos, true)
                got.push(Buffer.from(bytes.subarray(pos + 4, pos + 4 + n)).toString("hex"))
                pos += 4 + n
                for (let j = 0; j < 4; j++) {
                  const edge = view.getInt32(pos + j * 4, true)
                  assert.ok(edge >= 0 && edge <= width)
                }
                pos += 16
              }
              assert.deepEqual(got.sort(), expected)
            } finally {
              z._airferry_wasm_free(decoded)
            }
          }
        }
      }
    }
    assert.ok(rx.is_complete(), "incomplete after decoding " + seen + " payloads")
    const raw = rx.assemble_chunk(0)
    assert.deepEqual(raw, data)
    assert.ok(rx.verify_final_stream(raw))
    if (side !== 125) return
    // Restart the identical transfer with the other V27 payload size.
    const alternate = new SenderBuilderWasm()
    alternate.add_entry(1, "loss.bin", data)
    const nextT = symbolSize === 1400 ? 1432 : 1400
    const next = alternate.build(nextT, 1 << 20, 5)
    try {
      assert.equal(next.transfer_id_hex(), tx.transfer_id_hex())
      next.next_qr_scratch(1)
      writeMatrix(pixels, next.qr_scratch_view().subarray(8, 8 + side * side), side, scale, 2)
      z.HEAPU8.set(pixels, src)
      const out = z._airferry_wasm_decode_multi_y(src, pixels.length, tile, tile, tile, length)
      assert.ok(out)
      try {
        const rootLen = z.HEAPU32[(out + 4) >> 2]
        const root = z.HEAPU8.slice(out + 8, out + 8 + rootLen)
        assert.ok(root[3] === 1 || root[3] === 4, `expected ROOT or CONTROL_BUNDLE, got ${root[3]}`)
        await verifyResumeRepair(ReceiverSessionWasm, screens, tx.transfer_id_hex(), data, root, nextT)
      } finally {
        z._airferry_wasm_free(out)
      }
    } finally {
      next.free()
    }
  } finally {
    for (const ptr of [src, hints, length]) z._free(ptr)
    tx.free()
    rx.free()
  }
})

// Replay the same optical captures through the actual receive worker and
// WASM. Simulate a valid checkpoint whose last saved range was corrupted.
async function verifyResumeRepair(ReceiverSessionWasm, screens, transferIdHex, expected, newRoot, expectedNextT) {
  let corrupt = true
  const invalidated = []
  class ResumedStore extends ChunkStore {
    readChunk(index, width, total) {
      if (corrupt) return Uint8Array.of(0xff)
      return super.readChunk(index, width, total)
    }
  }
  class Journal extends OpfsJournal {
    static async loadMostRecent() {
      return { transferIdHex, rootFrameBytes: screens[0][0], chunkRawSize: 1 << 20, completed: [0] }
    }
    async invalidate(index) {
      invalidated.push(index)
      corrupt = false
    }
  }
  const source = readFileSync(new URL("../src/workers/receive.worker.ts", import.meta.url), "utf8")
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText
  let reads = 0
  let time = 0
  class CountedSession extends ReceiverSessionWasm {
    snapshot_json() {
      reads++
      return super.snapshot_json()
    }
  }
  const worker = vm.runInNewContext(code + "\n;({ingestBatch, dropSession, chunkStore})", {
    exports: {}, performance, Uint8Array, Uint32Array, postMessage() {}, Date: { now: () => time },
    self: { addEventListener() {} },
    require: id => ({
      "@/wasm/loader": { ReceiverSessionWasm: CountedSession },
      "./receive-storage": { ChunkStore: ResumedStore, OpfsJournal: Journal },
    })[id],
  })
  try {
    const before = await worker.ingestBatch(screens[0], 1)
    assert.equal(before.snapshot.decodedBlocks, 1)
    assert.equal(before.complete, false, "resume bits alone cannot publish without a manifest")
    const checked = await worker.ingestBatch(screens.slice(1, 3).flat(), 1)
    assert.deepEqual(invalidated, [0])
    assert.equal(checked.snapshot.firstMissing, 0)
    assert.equal(checked.complete, false)
    const repaired = await worker.ingestBatch(screens.slice(3).flat(), 1)
    assert.equal(repaired.complete, true)
    assert.equal(repaired.snapshot.firstMissing, -1)
    const lockedReads = reads
    time += 60_000
    const same = await worker.ingestBatch(screens[0], 1)
    assert.equal(reads, lockedReads, "duplicate ROOTs do not reparse the manifest")
    assert.equal(same.snapshot.fileName, "loss.bin")
    const switched = await worker.ingestBatch([newRoot], 1)
    assert.equal(switched.snapshot.symbolSize, expectedNextT)
    assert.equal(switched.snapshot.fileName, "loss.bin")
    assert.equal(switched.complete, true)
    assert.equal(reads, lockedReads + 1)
    assert.deepEqual(worker.chunkStore.readChunk(0, 1 << 20, expected.length), expected)
  } finally {
    await worker.dropSession()
  }
}
