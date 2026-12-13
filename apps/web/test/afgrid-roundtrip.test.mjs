import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const __dirname = dirname(fileURLToPath(import.meta.url))
const fastDir = join(__dirname, "..", "src", "fastzxing")
const fastJsPath = join(fastDir, "airferry_zxing.js")
const fastWasmPath = join(fastDir, "airferry_zxing.wasm")
const teJsPath = join(__dirname, "..", "wasm-pkg", "transfer_engine.js")
const teWasmPath = join(__dirname, "..", "wasm-pkg", "transfer_engine_bg.wasm")

const ready =
  existsSync(fastJsPath) &&
  existsSync(fastWasmPath) &&
  existsSync(teJsPath) &&
  existsSync(teWasmPath)

async function loadFastZxing() {
  const wasmBytes = new Uint8Array(readFileSync(fastWasmPath))
  const modFactory = (await import(pathToFileURL(fastJsPath).href)).default
  return modFactory({
    instantiateWasm(imports, successCallback) {
      WebAssembly.instantiate(wasmBytes, imports).then(({ instance }) => successCallback(instance))
      return {}
    },
  })
}

async function loadTransferEngine() {
  const mod = await import(pathToFileURL(teJsPath).href)
  const wasmBytes = new Uint8Array(readFileSync(teWasmPath))
  mod.initSync(wasmBytes)
  return mod
}

function parsePackedBatch(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const count = dv.getUint32(0, true)
  const tiles = []
  let off = 4
  for (let i = 0; i < count; i++) {
    const side = dv.getUint32(off, true)
    off += 4
    tiles.push({ side, modules: buf.subarray(off, off + side * side) })
    off += side * side
  }
  return tiles
}

function renderTilesToYPlane(tiles, cols, modulePx = 4, margin = 4) {
  const rows = Math.ceil(tiles.length / cols)
  const side = tiles[0].side
  const cell = (side + margin * 2) * modulePx
  const width = cols * cell
  const height = rows * cell
  const yPlane = new Uint8Array(width * height)
  yPlane.fill(255)
  for (let idx = 0; idx < tiles.length; idx++) {
    const t = tiles[idx]
    const gx = idx % cols
    const gy = Math.floor(idx / cols)
    const ox = gx * cell + margin * modulePx
    const oy = gy * cell + margin * modulePx
    for (let r = 0; r < t.side; r++) {
      for (let c = 0; c < t.side; c++) {
        if (t.modules[r * t.side + c]) {
          for (let dy = 0; dy < modulePx; dy++) {
            const rowOff = (oy + r * modulePx + dy) * width + ox + c * modulePx
            for (let dx = 0; dx < modulePx; dx++) {
              yPlane[rowOff + dx] = 0
            }
          }
        }
      }
    }
  }
  return { yPlane, width, height }
}

function decodeYPlane(m, yPlane, width, height, hints = null) {
  const srcPtr = m._malloc(yPlane.length)
  const lenPtr = m._malloc(8)
  let hintsPtr = 0
  try {
    m.HEAPU8.set(yPlane, srcPtr)
    m.HEAPU32[lenPtr >> 2] = 0
    let outPtr
    if (hints && hints.length > 0) {
      hintsPtr = m._malloc(hints.length * 4)
      m.HEAP32.set(hints, hintsPtr >> 2)
      outPtr = m._airferry_wasm_decode_regions_y(
        srcPtr,
        yPlane.length,
        width,
        height,
        width,
        hintsPtr,
        hints.length / 4,
        0.35,
        lenPtr
      )
    } else {
      outPtr = m._airferry_wasm_decode_multi_y(srcPtr, yPlane.length, width, height, width, lenPtr)
    }
    const outLen = m.HEAPU32[lenPtr >> 2]
    if (!outPtr || !outLen) return []
    try {
      const packed = m.HEAPU8.slice(outPtr, outPtr + outLen)
      const dv = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
      const count = dv.getUint32(0, true)
      const results = []
      let off = 4
      for (let i = 0; i < count; i++) {
        const plen = dv.getUint32(off, true)
        off += 4
        const payload = packed.slice(off, off + plen)
        off += plen
        const bbox = [
          dv.getInt32(off, true),
          dv.getInt32(off + 4, true),
          dv.getInt32(off + 8, true),
          dv.getInt32(off + 12, true),
        ]
        off += 16
        results.push({ payload, bbox })
      }
      return results
    } finally {
      m._airferry_wasm_free(outPtr)
    }
  } finally {
    if (hintsPtr) m._free(hintsPtr)
    m._free(lenPtr)
    m._free(srcPtr)
  }
}

test(
  "AF-Grid 8-tile High-Speed round-trip auto-decodes via FAST ZXing WASM with RS error correction",
  { skip: !ready },
  async () => {
    const [fast, te] = await Promise.all([loadFastZxing(), loadTransferEngine()])
    const payload = new Uint8Array(48 * 1024)
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 131 + (i >> 5) * 17 + 3) & 0xff
    }
    const builder = new te.SenderBuilderWasm()
    builder.add_entry(1, "fast_test.bin", payload)
    // T=1680 fits in 125x125 AF-Grid with RS(255,239) + 20B full-CRC32 compact header (+16.6% over V27 QR)
    const sender = builder.build(1680, 8 << 20, 10)
    sender.set_code_mode(1)

    const receiver = new te.ReceiverSessionWasm(0, 0)
    let hints = null
    let screens = 0
    try {
      while (!receiver.is_complete() && screens < 20) {
        const used = sender.next_qr_scratch(8)
        const batch = sender.qr_scratch_view().slice(0, used)
        const tiles = parsePackedBatch(batch)
        assert.equal(tiles.length, 8)
        assert.equal(tiles[0].side, 125, "T=1680 compact must render 125x125 AF-Grid")

        const { yPlane, width, height } = renderTilesToYPlane(tiles, 4, 4, 4)
        // Corrupt 12 interior modules in tile 0 to exercise RS(255, 239) error correction!
        if (screens === 1) {
          for (let k = 0; k < 12; k++) {
            const px = (4 + 20 + k * 2) * 4 + 2
            const py = (4 + 35) * 4 + 2
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                const idx = (py + dy) * width + (px + dx)
                yPlane[idx] = yPlane[idx] < 128 ? 255 : 0
              }
            }
          }
        }

        const decoded = decodeYPlane(fast, yPlane, width, height, hints)
        assert.equal(decoded.length, 8, `screen ${screens} must auto-decode all 8 AF-Grid tiles`)
        // Switch to tracked-region fast path after screen 0
        if (!hints) {
          hints = new Int32Array(decoded.flatMap((d) => d.bbox))
        }
        for (const item of decoded) {
          receiver.ingest(item.payload)
        }
        screens++
      }

      assert.ok(receiver.is_complete(), `AF-Grid 8-tile transfer must complete (screens=${screens})`)
      const recovered = receiver.assemble_chunk(0)
      assert.deepEqual(recovered, payload, "recovered bytes must match input bit-for-bit")
    } finally {
      sender.free()
      receiver.free()
    }
  }
)

test(
  "AF-Grid 16-tile (4x4) and Standard QR both auto-decode with zero receiver mode toggle",
  { skip: !ready },
  async () => {
    const [fast, te] = await Promise.all([loadFastZxing(), loadTransferEngine()])
    const payload = new Uint8Array(64 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 73 + 9) & 0xff

    // 1. 16-tile AF-Grid decode
    const b1 = new te.SenderBuilderWasm()
    b1.add_entry(1, "sixteen.bin", payload)
    const s1 = b1.build(1440, 8 << 20, 5)
    s1.set_code_mode(1)
    try {
      const used = s1.next_qr_scratch(16)
      const tiles = parsePackedBatch(s1.qr_scratch_view().slice(0, used))
      assert.equal(tiles.length, 16)
      assert.equal(tiles[0].side, 117, "T=1440 AF-Grid renders compact 117x117 vs V27 QR 125x125")
      const { yPlane, width, height } = renderTilesToYPlane(tiles, 4, 3, 4)
      const decoded = decodeYPlane(fast, yPlane, width, height)
      assert.equal(decoded.length, 16, "must auto-decode all 16 AF-Grid tiles")
    } finally {
      s1.free()
    }

    // 1b. 18-tile (6x3) AF-Grid decode
    const b18 = new te.SenderBuilderWasm()
    b18.add_entry(1, "eighteen.bin", payload)
    const s18 = b18.build(1440, 8 << 20, 5)
    s18.set_code_mode(1)
    try {
      const used = s18.next_qr_scratch(18)
      const tiles = parsePackedBatch(s18.qr_scratch_view().slice(0, used))
      assert.equal(tiles.length, 18)
      const { yPlane, width, height } = renderTilesToYPlane(tiles, 6, 3, 4)
      const decoded = decodeYPlane(fast, yPlane, width, height)
      assert.equal(decoded.length, 18, "must auto-decode all 18 AF-Grid tiles")
    } finally {
      s18.free()
    }

    // 2. Standard QR 4-tile decode through the exact same decoder entrypoint
    const b2 = new te.SenderBuilderWasm()
    b2.add_entry(1, "qr.bin", payload)
    const s2 = b2.build(1440, 8 << 20, 5)
    s2.set_code_mode(0)
    try {
      const used = s2.next_qr_scratch(4)
      const tiles = parsePackedBatch(s2.qr_scratch_view().slice(0, used))
      assert.equal(tiles.length, 4)
      assert.equal(tiles[0].side, 125, "T=1440 compact Standard QR fits in V27 125x125")
      const { yPlane, width, height } = renderTilesToYPlane(tiles, 2, 4, 4)
      const decoded = decodeYPlane(fast, yPlane, width, height)
      assert.equal(decoded.length, 4, "must auto-decode all 4 Standard QR tiles")
    } finally {
      s2.free()
    }
  }
)

/**
 * Simulate a realistic handheld Android 1080p camera capturing a bright monitor
 * inside a dark room:
 *  - Dark bezel/room surround (Y≈18) so a global threshold would fail catastrophically
 *  - Glare-lifted monitor black (Y≈112) & white (Y≈235) + uneven ±25 illumination gradient
 *  - Arbitrary rotation (e.g. 90° portrait camera sensor + hand roll) & perspective keystone
 *  - Fractional module scale (e.g. ~3.5 px/module) + 3×3 lens defocus blur + ±9 ISO noise
 */
function simulatePhoneCameraFrame(tiles, cols, {
  camW = 1920,
  camH = 1080,
  angleDeg = 93,
  scalePx = 3.55,
  keystoneX = 0.00012,
  keystoneY = -0.00009,
  blurWeight = 1,
  noiseAmp = 9,
  warp = 0,
  margin = 4,
} = {}) {
  const { yPlane: src, width: srcW, height: srcH } = renderTilesToYPlane(tiles, cols, 4, margin)
  const raw = new Float32Array(camW * camH)
  const rad = (-angleDeg * Math.PI) / 180
  const cosA = Math.cos(rad)
  const sinA = Math.sin(rad)
  const invScale = 4 / scalePx
  const cx = camW * 0.5
  const cy = camH * 0.5
  const scx = srcW * 0.5
  const scy = srcH * 0.5

  for (let y = 0; y < camH; y++) {
    const dy = y - cy
    const rowOff = y * camW
    for (let x = 0; x < camW; x++) {
      const dx = x - cx
      // Inverse homography: camera pixel -> rotated/tilted source monitor pixel
      const w = 1 + keystoneX * dx + keystoneY * dy
      let rx = (dx * cosA - dy * sinA) * invScale / w + scx
      let ry = (dx * sinA + dy * cosA) * invScale / w + scy
      // Smooth non-projective test deformation, in source modules.
      if (warp) {
        rx += warp * 4 * Math.sin(dy / 68) * Math.cos(dx / 91)
        ry += warp * 4 * Math.sin(dx / 91) * Math.cos(dy / 68)
      }
      if (rx < 0 || ry < 0 || rx >= srcW - 1 || ry >= srcH - 1) {
        // Dark room surrounding the monitor bezel
        raw[rowOff + x] = 18 + ((x * 7 + y * 13) & 7)
        continue
      }
      // Bilinear sample of the monitor pixel
      const ix = Math.floor(rx)
      const iy = Math.floor(ry)
      const fx = rx - ix
      const fy = ry - iy
      const s00 = src[iy * srcW + ix]
      const s10 = src[iy * srcW + ix + 1]
      const s01 = src[(iy + 1) * srcW + ix]
      const s11 = src[(iy + 1) * srcW + ix + 1]
      const v =
        (s00 * (1 - fx) + s10 * fx) * (1 - fy) +
        (s01 * (1 - fx) + s11 * fx) * fy
      // Glare-lifted black + uneven room lighting gradient across the screen
      const grad = ((x / camW) - 0.5) * 44 + ((y / camH) - 0.5) * 28
      const black = 108 + grad
      const white = 232 + grad * 0.45
      raw[rowOff + x] = black + (v / 255) * (white - black)
    }
  }

  // 3×3 optical defocus kernel + deterministic ISO noise
  const out = new Uint8Array(camW * camH)
  const centerW = 12
  const cardW = 2 * blurWeight
  const diagW = 1 * blurWeight
  const norm = centerW + 4 * cardW + 4 * diagW
  let rng = 0x51a7_9f3d
  for (let y = 0; y < camH; y++) {
    const ym = y > 0 ? y - 1 : 0
    const yp = y + 1 < camH ? y + 1 : camH - 1
    for (let x = 0; x < camW; x++) {
      const xm = x > 0 ? x - 1 : 0
      const xp = x + 1 < camW ? x + 1 : camW - 1
      let acc = raw[y * camW + x] * centerW
      if (blurWeight > 0) {
        acc +=
          (raw[ym * camW + x] + raw[yp * camW + x] + raw[y * camW + xm] + raw[y * camW + xp]) * cardW +
          (raw[ym * camW + xm] + raw[ym * camW + xp] + raw[yp * camW + xm] + raw[yp * camW + xp]) * diagW
      }
      rng ^= rng << 13
      rng ^= rng >>> 17
      rng ^= rng << 5
      const noise = ((rng & 0xff) / 255 - 0.5) * 2 * noiseAmp
      const px = Math.round(acc / norm + noise)
      out[y * camW + x] = px < 0 ? 0 : px > 255 ? 255 : px
    }
  }
  return { yPlane: out, width: camW, height: camH }
}

test(
  "AF-Grid decodes under realistic phone-camera conditions (dark room bezel, glare gradient, 90° portrait rotation, perspective tilt, optical blur & ISO noise)",
  { skip: !ready },
  async () => {
    const [fast, te] = await Promise.all([loadFastZxing(), loadTransferEngine()])
    // Include structured/zero-heavy data to also verify Pass-1 whitening
    const payload = new Uint8Array(40 * 1024)
    for (let i = 0; i < 16384; i++) payload[i] = 0
    for (let i = 16384; i < payload.length; i++) payload[i] = (i & 0x0f) * 16

    const builder = new te.SenderBuilderWasm()
    builder.add_entry(1, "phone_sim.bin", payload)
    const sender = builder.build(1680, 8 << 20, 10)
    sender.set_code_mode(1)
    try {
      const used = sender.next_qr_scratch(4)
      const tiles = parsePackedBatch(sender.qr_scratch_view().slice(0, used))
      assert.equal(tiles.length, 4)

      // 1) Portrait 90° sensor + 4° hand roll + perspective tilt + dark bezel + blur + noise
      const portraitFrame = simulatePhoneCameraFrame(tiles, 2, {
        angleDeg: 94,
        scalePx: 3.6,
        keystoneX: 0.00014,
        keystoneY: -0.00010,
        blurWeight: 1,
        noiseAmp: 9,
      })
      const decodedPortrait = decodeYPlane(fast, portraitFrame.yPlane, portraitFrame.width, portraitFrame.height)
      assert.equal(
        decodedPortrait.length,
        4,
        `portrait phone simulation must decode all 4 AF-Grid tiles (got ${decodedPortrait.length})`
      )

      // 2) Tracked-region fast path on the next frame (with slight hand jitter)
      const hints = new Int32Array(decodedPortrait.flatMap((d) => d.bbox))
      const used2 = sender.next_qr_scratch(4)
      const tiles2 = parsePackedBatch(sender.qr_scratch_view().slice(0, used2))
      const jitterFrame = simulatePhoneCameraFrame(tiles2, 2, {
        angleDeg: 95.5,
        scalePx: 3.55,
        keystoneX: 0.00015,
        keystoneY: -0.00008,
        blurWeight: 1,
        noiseAmp: 9,
      })
      const decodedTracked = decodeYPlane(
        fast,
        jitterFrame.yPlane,
        jitterFrame.width,
        jitterFrame.height,
        hints
      )
      assert.equal(
        decodedTracked.length,
        4,
        `tracked-region phone simulation must decode all 4 AF-Grid tiles (got ${decodedTracked.length})`
      )
    } finally {
      sender.free()
    }
  }
)

test(
  "AF-Grid 12-tile 2400B (149x149) decodes and tracks reliably under lens distortion and blur",
  { skip: !ready },
  async () => {
    const [fast, te] = await Promise.all([loadFastZxing(), loadTransferEngine()])
    const payload = new Uint8Array(96 * 1024).map((_, i) => (i * 31 + 17) & 0xff)
    const builder = new te.SenderBuilderWasm()
    builder.add_entry(1, "dense12.bin", payload)
    const sender = builder.build(2400, 8 << 20, 5)
    sender.set_code_mode(1)
    try {
      const used1 = sender.next_qr_scratch(12)
      const tiles1 = parsePackedBatch(sender.qr_scratch_view().slice(0, used1))
      assert.equal(tiles1.length, 12)
      assert.equal(tiles1[0].side, 149)

      const frame1 = simulatePhoneCameraFrame(tiles1, 4, {
        angleDeg: 2.0,
        scalePx: 2.15,
        keystoneX: 0.00009,
        keystoneY: -0.00007,
        blurWeight: 0.85,
        noiseAmp: 8,
      })
      const fullHits = decodeYPlane(fast, frame1.yPlane, frame1.width, frame1.height)
      assert.ok(fullHits.length >= 11, `expected >=11/12 decoded tiles on full scan (got ${fullHits.length})`)

      const hints = new Int32Array(fullHits.flatMap((d) => d.bbox))
      const used2 = sender.next_qr_scratch(12)
      const tiles2 = parsePackedBatch(sender.qr_scratch_view().slice(0, used2))
      const frame2 = simulatePhoneCameraFrame(tiles2, 4, {
        angleDeg: 2.4,
        scalePx: 2.15,
        keystoneX: 0.00009,
        keystoneY: -0.00007,
        blurWeight: 0.85,
        noiseAmp: 8,
      })
      const trackedHits = decodeYPlane(fast, frame2.yPlane, frame2.width, frame2.height, hints)
      assert.ok(
        trackedHits.length >= 10,
        `expected >=10/12 decoded tiles on tracked scan (got ${trackedHits.length}, full=${fullHits.length})`
      )
    } finally {
      sender.free()
    }
  }
)

test("2400 B AF-Grid keeps dense phone captures locked across hand motion", { skip: !ready }, async () => {
  // Keep the reference decoder separate so it cannot seed the tracked grid size.
  const [fast, reference, te] = await Promise.all([loadFastZxing(), loadFastZxing(), loadTransferEngine()])
  const data = new Uint8Array(200000)
  for (let i = 0; i < data.length; i++) data[i] = (i * 73 + 9) & 255
  for (const [count, cols, scalePx, camH, minimum] of [
    [6, 3, 2.95, 1080, 6],
    [12, 4, 2.05, 1080, 12],
    [12, 4, 1.9, 1080, 12],
    [16, 4, 2.05, 1440, 16],
    [18, 6, 1.85, 1080, 18],
  ]) {
    const builder = new te.SenderBuilderWasm()
    builder.add_entry(1, "dense.bin", data)
    const sender = builder.build(2400, 8 << 20, 10)
    sender.set_code_mode(1)
    let hints = null
    try {
      for (let frame = 0; frame < 3; frame++) {
        const used = sender.next_qr_scratch(count)
        const tiles = parsePackedBatch(sender.qr_scratch_view().slice(0, used))
        const clean = renderTilesToYPlane(tiles, cols, 3)
        const expected = decodeYPlane(reference, clean.yPlane, clean.width, clean.height)
        assert.equal(expected.length, count)
        const { yPlane, width, height } = simulatePhoneCameraFrame(tiles, cols, {
          camW: camH * 16 / 9, camH, angleDeg: 1.5 + 0.2 * frame,
          scalePx, keystoneX: 0.00004, keystoneY: -0.00003, noiseAmp: 6,
        })
        const hits = decodeYPlane(fast, yPlane, width, height, hints)
        assert.ok(hits.length >= minimum, `${count} tiles at ${scalePx}px, frame ${frame}: got ${hits.length}`)
        for (const hit of hits) {
          const index = expected.findIndex(item => Buffer.from(item.payload).equals(hit.payload))
          assert.notEqual(index, -1, "unexpected or duplicate payload")
          expected.splice(index, 1)
        }
        if (!hints) hints = new Int32Array(hits.flatMap(hit => hit.bbox))
        if (count === 12 && frame === 1) {
          // Move stale hints past the narrow probe. The wide retry must
          // reacquire the grid and propagate the pan to the remaining tiles.
          const shifted = hints.map((v, i) => v + (i % 2 ? -20 : 24))
          const recovered = decodeYPlane(fast, yPlane, width, height, shifted)
          const keys = list => list.map(hit => Buffer.from(hit.payload).toString("base64")).sort()
          assert.deepEqual(keys(recovered), keys(hits))
        }
      }
    } finally {
      sender.free()
    }
  }
})

function denseSender(te, mode) {
  const data = new Uint8Array(400000)
  let x = 123456
  for (let i = 0; i < data.length; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    data[i] = x & 255
  }
  const builder = new te.SenderBuilderWasm()
  builder.add_entry(1, "dense.bin", data)
  const sender = builder.build(2400, 8 << 20, 10)
  sender.set_code_mode(mode)
  return { sender, data }
}

function nextTiles(sender, count) {
  const used = sender.next_qr_scratch(count)
  return parsePackedBatch(sender.qr_scratch_view().slice(0, used))
}

test("AF-Grid v3 switches between sparse v2 and dense v3 without changing AF2 content", { skip: !ready }, async () => {
  const [fast, te] = await Promise.all([loadFastZxing(), loadTransferEngine()])
  const { sender, data } = denseSender(te, 2)
  const receiver = new te.ReceiverSessionWasm(0, 0)
  try {
    let hints = null
    const masks = new Set()
    for (let f = 0; f < 24 && !receiver.is_complete(); f++) {
      const count = f === 0 ? 6 : f === 1 ? 18 : 12
      const tiles = nextTiles(sender, count)
      assert.equal(tiles.length, count)
      for (const tile of tiles) {
        assert.equal(tile.side, count === 6 ? 149 : 151)
        // The first header begins on row zero, immediately after the finder.
        const headerByte = index => tile.modules.subarray(8 + index * 8, 16 + index * 8)
          .reduce((b, pixel, i) => (b << 1) | (pixel ^ (1 - i % 2)), 0)
        assert.equal(headerByte(2), count === 6 ? 2 : 3)
        if (count !== 6) masks.add(headerByte(5))
      }
      const { yPlane, width, height } = renderTilesToYPlane(tiles, count === 6 ? 3 : count === 18 ? 6 : 4, 2)
      const hits = decodeYPlane(fast, yPlane, width, height, hints)
      assert.equal(hits.length, count)
      hints = count === 12 ? new Int32Array(hits.flatMap(hit => hit.bbox)) : null
      for (const hit of hits) receiver.ingest(hit.payload)
    }
    assert.deepEqual([...masks].sort(), [0, 1, 2, 3])
    assert.ok(receiver.is_complete())
    assert.deepEqual(receiver.assemble_chunk(0), data)
  } finally {
    receiver.free()
    sender.free()
  }
})

test("AF-Grid v3 corrects local distortion on 12-tile 1080p frames", { skip: !ready }, async () => {
  const [fast, te, reference] = await Promise.all([loadFastZxing(), loadTransferEngine(), loadFastZxing()])
  const { sender } = denseSender(te, 2)
  let hints = null
  try {
    for (let f = 0; f < 6; f++) {
      const tiles = nextTiles(sender, 12)
      const clean = renderTilesToYPlane(tiles, 4, 3)
      const expected = decodeYPlane(reference, clean.yPlane, clean.width, clean.height)
      assert.equal(expected.length, 12)
      const frame = simulatePhoneCameraFrame(tiles, 4, {
        angleDeg: 1.5 + 0.2 * f, scalePx: 2.05 * 153 / 159,
        keystoneX: 0.00004, keystoneY: -0.00003, noiseAmp: 6, warp: 0.65,
      })
      const hits = decodeYPlane(fast, frame.yPlane, frame.width, frame.height, hints)
      assert.ok(hits.length >= 10, `frame ${f}: ${hits.length}/12`)
      for (const hit of hits) {
        const index = expected.findIndex(item => Buffer.from(item.payload).equals(hit.payload))
        assert.notEqual(index, -1)
        expected.splice(index, 1)
      }
      hints ??= new Int32Array(hits.flatMap(hit => hit.bbox))
    }
  } finally {
    sender.free()
  }
})

// Opt-in comparison. Keep projected tile width and image-space deformation
// constant across formats, with one full scan followed by five tracked frames.
if (process.env.AFGRID_BENCH === "1") test("dense optical comparison", async () => {
  assert.ok(ready, "build both WASM modules before benchmarking")
  const te = await loadTransferEngine()
  for (const [pitch, warp] of [[2.05, 0], [1.9, 0], [1.75, 0], [2.05, 0.38], [2.05, 0.65], [2.05, 0.85]]) {
    for (const [mode, label] of [[1, "v2"], [2, "v3"], [0, "QR"]]) {
      const fast = await loadFastZxing()
      const { sender } = denseSender(te, mode)
      const counts = [], times = []
      let hints = null
      try {
        for (let f = 0; f < 6; f++) {
          const tiles = nextTiles(sender, 12)
          const margin = mode === 0 ? 2 : 4
          const tileWidth = tiles[0].side + 2 * margin
          const frame = simulatePhoneCameraFrame(tiles, 4, {
            angleDeg: 1.5 + 0.2 * f, scalePx: pitch * 153 / tileWidth,
            keystoneX: 0.00004, keystoneY: -0.00003, noiseAmp: 6, margin,
            warp: warp * tileWidth / 159,
          })
          const start = performance.now()
          const hits = decodeYPlane(fast, frame.yPlane, frame.width, frame.height, hints)
          times.push(Math.round(performance.now() - start))
          counts.push(hits.length)
          hints ??= new Int32Array(hits.flatMap(hit => hit.bbox))
        }
        console.log({ pitch, warp, label, hits: counts.reduce((a, b) => a + b), ms: times.join(",") })
      } finally {
        sender.free()
      }
    }
  }
})
