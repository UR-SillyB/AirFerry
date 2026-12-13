import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import test from "node:test"

const core = new URL("../wasm-pkg/transfer_engine_bg.wasm", import.meta.url)
const fast = new URL("../src/fastzxing/airferry_zxing.wasm", import.meta.url)

test("tracked FAST decodes fixed, dim and shifted QR tiles in the same padded Y plane", {
  skip: !(existsSync(core) && existsSync(fast)) && "requires both WASM builds"
}, async () => {
  const { initSync, SenderBuilderWasm } = await import("../wasm-pkg/transfer_engine.js")
  const { default: load } = await import("../src/fastzxing/airferry_zxing.js")
  initSync(readFileSync(core))
  const binary = new WebAssembly.Module(readFileSync(fast))
  const z = await load({
    instantiateWasm: (imports, ready) => ready(new WebAssembly.Instance(binary, imports)),
  })
  const builder = new SenderBuilderWasm()
  let random = 12345
  const input = Uint8Array.from({ length: 96 * 1024 }, () => {
    random ^= random << 13
    random ^= random >>> 17
    random ^= random << 5
    return random & 255
  })
  builder.add_entry(1, "tracking.bin", input)
  const tx = builder.build(1400, 1 << 20, 5)
  const scale = 3
  const quiet = 2 * scale
  const width = 1024
  const height = 960
  const stride = width + 16
  const image = new Uint8Array((height - 1) * stride + width)
  const positions = [[quiet, quiet], [518, quiet], [quiet, 464], [518, 464]]
  const [src, outLen, hints] = [image.length, 4, 64].map(size => z._malloc(size))

  function decode(bboxes, margin = 0.35) {
    z.HEAPU8.set(image, src)
    if (bboxes) z.HEAP32.set(bboxes.flat(), hints >> 2)
    const out = bboxes
      ? z._airferry_wasm_decode_regions_y(src, image.length, width, height, stride, hints, bboxes.length, margin, outLen)
      : z._airferry_wasm_decode_multi_y(src, image.length, width, height, stride, outLen)
    if (!out) return []
    try {
      const packed = new DataView(z.HEAPU8.buffer, out, z.HEAPU32[outLen >> 2])
      const results = []
      let cursor = 4
      for (let i = 0; i < packed.getUint32(0, true); i++) {
        const len = packed.getUint32(cursor, true)
        cursor += 4
        const payload = Buffer.from(z.HEAPU8.subarray(out + cursor, out + cursor + len)).toString("hex")
        cursor += len
        const bbox = Array.from({ length: 4 }, (_, j) => packed.getInt32(cursor + 4 * j, true))
        cursor += 16
        results.push({ payload, bbox })
      }
      assert.equal(cursor, packed.byteLength)
      return results
    } finally {
      z._airferry_wasm_free(out)
    }
  }

  function draw({ side, modules }, x, y, dark = 0, light = 255) {
    for (let row = 0; row < side * scale; row++) {
      const moduleRow = Math.floor(row / scale) * side
      for (let col = 0; col < side * scale; col++) {
        image[(y + row) * stride + x + col] = modules[moduleRow + Math.floor(col / scale)] ? dark : light
      }
    }
  }

  try {
    for (let i = 0; i < 14; i++) tx.next_qr_scratch(4)
    const data = tx.qr_scratch_view()
    const matrices = new DataView(data.buffer, data.byteOffset, data.byteLength)
    assert.equal(matrices.getUint32(0, true), 4)
    let cursor = 4
    const tiles = positions.map(() => {
      const side = matrices.getUint32(cursor, true)
      cursor += 4
      const modules = data.subarray(cursor, cursor + side * side)
      cursor += side * side
      return { side, modules }
    })
    image.fill(255)
    tiles.forEach((tile, i) => draw(tile, ...positions[i]))
    const full = decode()
    assert.equal(full.length, 4)
    const seed = positions.map(([x, y]) => {
      const result = full.find(({ bbox }) => Math.abs(bbox[0] - x) <= 2 && Math.abs(bbox[1] - y) <= 2)
      assert.ok(result, `missing seed at ${x}, ${y}`)
      return result
    })
    assert.equal(new Set(seed.map(result => result.payload)).size, 4)
    const bboxes = seed.map(result => result.bbox)
    assert.deepEqual(decode(bboxes).map(result => result.payload), seed.map(result => result.payload))

    image.fill(255)
    draw(tiles[0], ...positions[0])
    const [dimX, dimY] = positions[1]
    for (let row = 0; row < height; row++) {
      image.fill(104, row * stride + width / 2, row * stride + width)
    }
    draw(tiles[1], dimX, dimY, 24, 104)
    const shift = Math.floor(tiles[2].side * scale * 0.22)
    const [shiftX, shiftY] = [positions[2][0] + shift, positions[2][1]]
    draw(tiles[2], shiftX, shiftY)
    // The fourth tile is absent. The third sits beyond the narrow margin.
    assert.deepEqual(decode(bboxes, 0.12).map(result => result.payload), seed.slice(0, 2).map(result => result.payload))
    const order = [2, 0, 1, 3]
    const recovered = decode(order.map(i => bboxes[i]))
    assert.deepEqual(recovered.map(result => result.payload), order.slice(0, 3).map(i => seed[i].payload))
    assert.ok(Math.abs(recovered[0].bbox[0] - shiftX) <= 2)
    assert.ok(Math.abs(recovered[0].bbox[1] - shiftY) <= 2)

    // Keep using stale hints to exercise translated quiet zones, including
    // negative shifts, reverse tile order, clipped outer margins and a
    // covered leading tile. A narrow caller margin must still be respected.
    const reference = positions.map(([x, y]) => [x + 56, y + 44])
    const centered = bboxes.map(([l, t, r, b]) => [l + 56, t + 44, r + 56, b + 44])
    for (const [dx, dy, missing] of [[60, 48, -1], [-56, -44, -1], [60, -38, 3], [-56, 42, 1]]) {
      image.fill(255)
      reference.forEach(([x, y], i) => {
        if (i !== missing) draw(tiles[i], x + dx, y + dy)
      })
      const reverse = [3, 2, 1, 0]
      const found = decode(reverse.map(i => centered[i]))
      const visible = reverse.filter(i => i !== missing)
      assert.deepEqual(found.map(h => h.payload), visible.map(i => seed[i].payload))
      found.forEach(({ bbox }, i) => {
        const [x, y] = reference[visible[i]]
        assert.ok(Math.abs(bbox[0] - x - dx) <= 2 && Math.abs(bbox[1] - y - dy) <= 2)
      })
      assert.equal(decode(centered, 0.03).length, 0)
    }

    // The same physical code may be found by two overlapping windows.
    // Identical bytes at separate locations still represent two code positions.
    image.fill(255)
    draw(tiles[0], ...positions[0])
    draw(tiles[0], ...positions[1])
    const repeated = decode([bboxes[0], bboxes[0], bboxes[1]])
    assert.deepEqual(repeated.map(result => result.payload), [seed[0].payload, seed[0].payload])
    assert.ok(repeated[1].bbox[0] > repeated[0].bbox[2])
  } finally {
    for (const ptr of [src, outLen, hints]) z._free(ptr)
    tx.free()
  }
})
