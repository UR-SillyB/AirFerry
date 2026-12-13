import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const __dirname = dirname(fileURLToPath(import.meta.url))
const fastDir = join(__dirname, "..", "src", "fastzxing")
const jsPath = join(fastDir, "airferry_zxing.js")
const wasmPath = join(fastDir, "airferry_zxing.wasm")

const ready = existsSync(jsPath) && existsSync(wasmPath)
const skipReason = ready ? false : "needs scripts/build-fastzxing.sh artifacts"

test(
  "FAST ZXing WASM glue exports HEAPU8/HEAPU32/HEAP32 and runs decode_regions_y",
  { skip: skipReason },
  async () => {
    const glue = readFileSync(jsPath, "utf8")
    for (const view of ["HEAPU8", "HEAPU32", "HEAP32"]) {
      assert.ok(
        glue.includes(`Module["${view}"]`),
        `airferry_zxing.js must export Module["${view}"] (check link-wasm.sh EXPORTED_RUNTIME_METHODS)`
      )
    }

    const wasmBytes = new Uint8Array(readFileSync(wasmPath))
    const modFactory = (await import(pathToFileURL(jsPath).href)).default
    // Module is built with -s ENVIRONMENT=web,worker (so Emscripten's Node fs
    // loader is stripped); instantiate via instantiateWasm in Node tests.
    const m = await modFactory({
      instantiateWasm(imports, successCallback) {
        WebAssembly.instantiate(wasmBytes, imports).then(({ instance }) => {
          successCallback(instance)
        })
        return {}
      },
    })

    assert.equal(m._airferry_wasm_abi_version(), 2)
    assert.ok(m.HEAPU8 instanceof Uint8Array && m.HEAPU8.byteLength > 0, "HEAPU8 missing")
    assert.ok(m.HEAPU32 instanceof Uint32Array && m.HEAPU32.byteLength > 0, "HEAPU32 missing")
    assert.ok(m.HEAP32 instanceof Int32Array && m.HEAP32.byteLength > 0, "HEAP32 missing")

    // Exercise the exact tracked-region hot path from qr-decode.worker.ts
    // (writing int32 bbox hints via HEAP32.set and reading outLen via HEAPU32).
    const w = 64
    const h = 64
    const srcPtr = m._malloc(w * h)
    const lenPtr = m._malloc(8)
    const hintsPtr = m._malloc(4 * 16)
    assert.ok(srcPtr > 0 && lenPtr > 0 && hintsPtr > 0)
    try {
      m.HEAPU8.fill(255, srcPtr, srcPtr + w * h)
      m.HEAPU32[lenPtr >> 2] = 0
      m.HEAP32.set(new Int32Array([8, 8, 56, 56]), hintsPtr >> 2)
      const outPtr = m._airferry_wasm_decode_regions_y(
        srcPtr,
        w * h,
        w,
        h,
        w,
        hintsPtr,
        1,
        0.35,
        lenPtr
      )
      if (outPtr !== 0) m._airferry_wasm_free(outPtr)
      assert.equal(m.HEAPU32[lenPtr >> 2], 0, "blank white frame should decode 0 codes")
    } finally {
      m._free(hintsPtr)
      m._free(lenPtr)
      m._free(srcPtr)
    }
  }
)
