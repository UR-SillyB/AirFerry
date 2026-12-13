// Run after building both Web WASM modules. Pass an optional directory with
// the reference FAST .js/.wasm pair to check decoded payloads frame by frame.
// node scripts/bench-tracked.mjs [baseline-directory]
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { writeMatrix } from "../apps/web/src/lib/qr-playback.ts"
import { initSync, SenderBuilderWasm, Blake3Wasm } from "../apps/web/wasm-pkg/transfer_engine.js"

const width = 1920, height = 1080, side = 125, scale = 3
const tile = (side + 4) * scale
const image = new Uint8Array(width * height)
const simulated = new Uint8Array(image.length)
const pixels = new Uint32Array(tile * tile).fill(0xffffffff)
const current = new URL("../apps/web/src/fastzxing/", import.meta.url)

async function decoder(dir) {
  const { default: load } = await import(new URL("airferry_zxing.js", dir))
  const binary = new WebAssembly.Module(readFileSync(new URL("airferry_zxing.wasm", dir)))
  const z = await load({
    instantiateWasm: (imports, ready) => ready(new WebAssembly.Instance(binary, imports)),
  })
  const src = z._malloc(image.length), length = z._malloc(4), hints = z._malloc(64)
  assert.ok(src && length && hints)

  return function decode(input, tracked) {
    z.HEAPU8.set(input, src)
    const start = performance.now()
    const out = tracked
      ? z._airferry_wasm_decode_regions_y(src, input.length, width, height, width, hints, 4, 0.35, length)
      : z._airferry_wasm_decode_multi_y(src, input.length, width, height, width, length)
    const ms = performance.now() - start
    const frames = []
    if (out) {
      try {
        const view = new DataView(z.HEAPU8.buffer, out, z.HEAPU32[length >> 2])
        let p = 4
        for (let i = 0; i < view.getUint32(0, true); i++) {
          const size = view.getUint32(p, true)
          p += 4
          frames.push(Buffer.from(z.HEAPU8.subarray(out + p, out + p + size)).toString("base64"))
          p += size
          // Only seed once. Every subsequent movement uses stale hints.
          if (!tracked) {
            for (let j = 0; j < 4; j++) z.HEAP32[(hints >> 2) + 4*i + j] = view.getInt32(p + 4*j, true)
          }
          p += 16
        }
        assert.equal(p, view.byteLength)
      } finally {
        z._airferry_wasm_free(out)
      }
    }
    return { ms, frames: frames.sort() }
  }
}

function random(seed) {
  return () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return seed & 255
  }
}

const noise = random(7231)
function tilt(tick) {
  const shiftX = 6 * Math.sin(tick * 0.4), shiftY = 5 * Math.sin(tick * 0.65)
  const angle = 0.024 + 0.008 * Math.sin(tick / 6)
  for (let y = 0; y < height; y++) {
    const dy = y - height / 2
    const perspective = 1.08 + 0.036 * dy / (height / 2)
    const light = 0.76 + 0.15 * y / width
    for (let x = 0; x < width; x++) {
      const dx = x - width / 2
      const u = width / 2 + shiftX + (dx - dy * angle) * perspective
      const v = height / 2 + shiftY + (dy + dx * angle) * perspective
      const left = Math.floor(u), top = Math.floor(v), k = left + top * width
      const a = u - left, b = v - top
      let lum = 255
      if (left > 0 && left < width - 2 && top > 0 && top < height - 2) {
        const row = image[k] * (1-a) + image[k+1] * a
        const below = image[k+width] * (1-a) + image[k+width+1] * a
        const blurred = image[k-1] + image[k+1] + image[k-width] + image[k+width]
        lum = (row * (1-b) + below * b) * 0.85 + 0.0375 * blurred
      }
      simulated[x + y*width] = 12 + light * lum + ((noise() & 15) - 7)
    }
  }
  return simulated
}

const cases = [
  ["clean"], ["tilted"], ["shift16", 62], ["small pan", 18], ["reverse", -62],
  ["diagonal", -58, 54], ["masked pan", 66, -39, 0], ["blocked", 0, 0, 1],
  ["textured"], ["blank"],
]

function draw(tx, [name, dx = 0, dy = 0, missing = -1], tick) {
  const size = tx.next_qr_scratch(4)
  const data = tx.qr_scratch_view()
  const view = new DataView(data.buffer, data.byteOffset, size)
  assert.equal(view.getUint32(0, true), 4)
  image.fill(255)
  let p = 4
  for (let i = 0; i < 4; i++) {
    assert.equal(view.getUint32(p, true), side)
    p += 4
    writeMatrix(pixels, data.subarray(p, p + side*side), side, scale, 2)
    p += side*side
    if (name === "blank" || i === missing) continue
    const x = width / 2 - tile + (i % 2) * tile + dx
    const y = height / 2 - tile + Math.floor(i / 2) * tile + dy
    for (let row = 0; row < tile; row++) {
      const dest = x + (y + row) * width
      if (name === "textured" && i === 1) {
        for (let j = 0; j < tile; j++) image[dest + j] = ((j >> 3) + (row >> 4)) % 2 ? 32 : 216
      } else {
        image.set(pixels.subarray(row * tile, (row + 1) * tile), dest)
      }
    }
  }
  return name === "tilted" ? tilt(tick) : image
}

function stats(values) {
  const sorted = values.slice().sort((a, b) => a - b)
  const avg = sorted.reduce((a, b) => a + b, 0) / sorted.length
  return [avg, sorted[Math.floor(0.95 * sorted.length)]].map(n => n.toFixed(3)).join(" / ")
}

initSync(readFileSync(new URL("../apps/web/wasm-pkg/transfer_engine_bg.wasm", import.meta.url)))
const decoders = [await decoder(current)]
if (process.argv[2]) decoders.unshift(await decoder(pathToFileURL(resolve(process.argv[2]) + "/")))
const data = Uint8Array.from({ length: 8 << 20 }, random(12345))
const hash = new Blake3Wasm()
hash.update(data)
const digest = hash.digest()
hash.free()
const builder = new SenderBuilderWasm()
builder.add_meta(1, "a.bin", data.length, digest)
builder.add_chunk_hash(digest)
const tx = builder.build_streamed(1432, data.length, 5)
tx.stage_chunk(0, 0, data, digest)
const seed = draw(tx, ["clean"], 0)
for (const run of decoders) assert.equal(run(seed, false).frames.length, 4)
for (let i = 0; i < 12; i++) tx.next_qr_scratch(4)
const timings = cases.map(() => decoders.map(() => []))
for (let round = 0; round < 80; round++) {
  for (const [i, scenario] of cases.entries()) {
    const tick = 13 + round * cases.length + i
    const input = draw(tx, scenario, tick)
    const results = []
    for (let j = 0; j < decoders.length; j++) {
      const index = round % 2 ? decoders.length - 1 - j : j
      results[index] = decoders[index](input, true)
      if (round >= 4) timings[i][index].push(results[index].ms)
    }
    if (results.length === 2) {
      assert.deepEqual(results[0].frames, results[1].frames, scenario[0] + " tick " + tick)
    }
  }
}
tx.free()
console.log("1080p, 800 frames, 40 warmup. Mean / p95 in ms.", decoders.length === 2 ? "Baseline then current." : "")
for (const [i, [name]] of cases.entries()) console.log(name, ...timings[i].map(stats))
console.log("All", ...decoders.map((_, j) => stats(timings.flatMap(row => row[j]))))
