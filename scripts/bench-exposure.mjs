// node scripts/bench-exposure.mjs > exposure.csv
// Synthetic Y-plane sweep. Each pair sees the same data, phase and noise seed.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { writeMatrix } from "../apps/web/src/lib/qr-playback.ts"
import { initSync, SenderBuilderWasm, Blake3Wasm } from "../apps/web/wasm-pkg/transfer_engine.js"
import load from "../apps/web/src/fastzxing/airferry_zxing.js"

const step = Number(process.argv[2] ?? 17)
assert.ok(step === 1 || step === 17, "phase increment must be 1 or 17")
const W = 1920, H = 1080, N = W * H, rounds = 60
const file = path => readFileSync(new URL("../apps/web/" + path, import.meta.url))
initSync(file("wasm-pkg/transfer_engine_bg.wasm"))
const binary = new WebAssembly.Module(file("src/fastzxing/airferry_zxing.wasm"))
async function decoder() {
  const z = await load({instantiateWasm: (imports, ready) => ready(new WebAssembly.Instance(binary, imports))})
  const src = z._malloc(N), length = z._malloc(4), hints = z._malloc(64)
  return (image, seed = false) => {
    z.HEAPU8.set(image, src)
    const start = performance.now()
    const out = seed ? z._airferry_wasm_decode_multi_y(src, N, W, H, W, length)
      : z._airferry_wasm_decode_regions_y(src, N, W, H, W, hints, 4, 0.35, length)
    const ms = performance.now() - start
    const codes = []
    if (out) {
      const v = new DataView(z.HEAPU8.buffer, out, z.HEAPU32[length >> 2])
      let p = 4
      for (let i = 0; i < v.getUint32(0, true); i++) {
        const n = v.getUint32(p, true)
        p += 4
        codes.push(Buffer.from(z.HEAPU8.subarray(out + p, out + p + n)).toString("base64"))
        p += n
        if (seed) for (let j = 0; j < 4; j++) z.HEAP32[(hints >> 2) + 4*i+j] = v.getInt32(p + 4*j, true)
        p += 16
      }
      z._airferry_wasm_free(out)
    }
    if (seed) assert.equal(codes.length, 4)
    return {codes, ms}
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
function draw(tx, side) {
  const size = tx.next_qr_scratch(4), data = tx.qr_scratch_view()
  const view = new DataView(data.buffer, data.byteOffset, size)
  const tile = (side + 4) * 3, pixels = new Uint32Array(tile * tile).fill(0xffffffff)
  const image = new Uint8Array(N).fill(255)
  let p = 4
  for (let i = 0; i < 4; i++) {
    assert.equal(view.getUint32(p, true), side)
    p += 4
    writeMatrix(pixels, data.subarray(p, p + side * side), side, 3, 2)
    p += side * side
    for (let y = 0; y < tile; y++) {
      const start = (H/2 - tile + (i >> 1)*tile + y)*W + W/2 - tile + i%2*tile
      image.set(pixels.subarray(y*tile, (y+1)*tile), start)
    }
  }
  return image
}

// Exposure ends 0..16.67 ms after the last refresh. Relative row skew is 5 ms.
function capture(prev, curr, tick, shutter, white, amplitude) {
  const noise = random(10000 + tick), image = new Uint8ClampedArray(N)
  const period = 1000/60
  for (let y = 0; y < H; y++) {
    const phase = (((tick * step) % rounds + 0.5) / rounds * period + 5*y/H) % period
    const f = Math.min(1, phase/shutter)
    for (let j = y*W; j < (y+1)*W; j++) {
      const value = prev[j]*(1-f) + curr[j]*f
      image[j] = 16 + (white-16)*value/255 + amplitude*(noise()/127.5-1)
    }
  }
  return new Uint8Array(image.buffer)
}

const data = Uint8Array.from({length: 8 << 20}, random(12345))
const hash = new Blake3Wasm()
hash.update(data)
const digest = hash.digest()
hash.free()
const cases = [
  ["bright", [2.5,210,4], [2.5,210,4]],
  ["normal", [10,210,4], [2.5,190,9]],
  ["dim", [16,170,5], [2.5,95,15]],
  ["too_dark", [16,135,6], [2.5,42,18]],
]
console.log("carrier,scene,tick,arm,shutter_ms,white,noise,hits,unique,ms")
for (const [carrier, mode, side] of [["AFgrid",2,149],["QR",0,161]]) {
  const builder = new SenderBuilderWasm()
  builder.add_meta(1, "a.bin", data.length, digest)
  builder.add_chunk_hash(digest)
  const tx = builder.build_streamed(2400, data.length, 5)
  tx.set_code_mode(mode)
  tx.stage_chunk(0, 0, data, digest)
  const ref = await decoder()
  let prev = draw(tx, side)
  let previous = ref(prev, true).codes
  const pairs = []
  for (const [scene, a, b] of cases) {
    const arms = []
    for (const settings of [a,b]) {
      const decode = await decoder()
      decode(prev, true)
      for (let i=0;i<3;i++) decode(prev)
      arms.push({decode, settings, seen: new Set()})
    }
    pairs.push({scene, arms})
  }
  for (let tick=0;tick<rounds;tick++) {
    const curr = draw(tx, side)
    const clean = ref(curr).codes
    assert.equal(clean.length, 4)
    const valid = new Set([...previous, ...clean])
    for (const {scene, arms} of pairs) {
      for (const idx of tick%2 ? [1,0] : [0,1]) {
        const {settings,decode,seen} = arms[idx]
        const {codes,ms} = decode(capture(prev,curr,tick,...settings))
        const before = seen.size
        for (const code of codes) {
          assert.ok(valid.has(code), "unexpected payload")
          seen.add(code)
        }
        console.log([carrier,scene,tick,idx ? "short":"auto",...settings,codes.length,seen.size-before,ms.toFixed(3)].join(","))
      }
    }
    previous = clean
    prev = curr
  }
  tx.free()
}
