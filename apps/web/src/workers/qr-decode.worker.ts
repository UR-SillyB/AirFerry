/**
 * QR decode worker — decodes QR codes from a captured video frame.
 *
 * Single backend: FAST — the self-compiled ZXing-C++ → WASM module
 * (`fastzxing/airferry_zxing.js`, built by scripts/build-fastzxing.sh with
 * Emscripten, -O3 scalar / no -msimd128). It reads a raw Y (luminance) plane — no
 * RGBA conversion, ~4× less data across the postMessage boundary. The former
 * `zxing-wasm` compat fallback was removed (FAST-only policy): the build now
 * FAILS when the fast artifacts are missing instead of silently shipping a
 * slow path (see apps/web/scripts/prepare-wasm.cjs).
 *
 * ## Decode strategy (mirrors Android/Windows QrDecodePool)
 * - Hot path: per-code bbox tracking. After a full-frame lock, each frame
 *   decodes only the expanded windows around the last-known code positions
 *   (`airferry_wasm_decode_regions_y`) — O(Σ code pixels) instead of the
 *   full-frame finder scan.
 * - Cold path: full-frame multi decode on the first frame, every
 *   MULTI_FULL_DECODE_EVERY consecutive tracked misses, and periodically even
 *   while regions succeed so an initially partial lock can grow.
 * - A region miss falls through to a full-frame scan in the same frame, so a
 *   moved/blurred code re-locks immediately.
 *
 * Scratch buffers (Y-plane input copy, out-len word, hint array) are
 * persistent and grow-only — the previous malloc/copy/free per frame churned
 * ~2 MB blocks through the WASM allocator at camera rate.
 *
 * ## Protocol
 * - main → `{type:"init"}`: load the FAST module
 * - main → `{type:"decode", width, height, frame | yPlane, jobId}`
 * - worker → `{type:"ready"}` / `{type:"decoded", payloads, jobId}` /
 *   `{type:"error", message}`
 *
 * One frame in flight per worker (the pool keeps N frames across cores).
 */

/// <reference lib="webworker" />

// @ts-expect-error generated emscripten ES6 module has no static d.ts
import loadAirferryZxing from "@/fastzxing/airferry_zxing.js"
import zxingWasmUrl from "@/fastzxing/airferry_zxing.wasm?url"
import { TileTracker, MAX_TRACKED_CODES } from "@/lib/qr-tracking-policy"
import { base64ToBuffer } from "@/wasm/base64"

/**
 * Single-file (standalone) build constants. scripts/build-receiver-standalone.cjs
 * prepends `__ZXING_FAST_WASM__` (FAST ZXing wasm as base64) to this worker's
 * classic IIFE bundle; the Emscripten glue (`loadAirferryZxing`) is already
 * statically bundled into the worker chunk. Under `file://` neither the
 * relative `?url` asset nor a sibling fetch can resolve, so the wasm bytes are
 * supplied directly via `wasmBinary` + a Blob URL `locateFile`.
 */
const standaloneGlobals = globalThis as {
  __AIRFERRY_STANDALONE__?: boolean
  __ZXING_FAST_WASM__?: string
}

/** Keep the standalone FAST wasm's Blob URL alive: the glue may consult
 * locateFile() lazily (findWasmBinary) even when wasmBinary is set. */
let standaloneFastWasmUrl: string | null = null

interface FastZxingModule {
  _airferry_wasm_decode_multi_y(
    p: number,
    len: number,
    w: number,
    h: number,
    stride: number,
    outLen: number
  ): number
  _airferry_wasm_decode_multi_y_ex?(
    p: number,
    len: number,
    w: number,
    h: number,
    stride: number,
    allowQrFallback: number,
    outLen: number
  ): number
  // Additive export (feature-detected — absent in older cached builds).
  _airferry_wasm_decode_regions_y?(
    p: number,
    len: number,
    w: number,
    h: number,
    stride: number,
    hints: number,
    hintCount: number,
    margin: number,
    outLen: number
  ): number
  _airferry_wasm_decode_regions_y_ex?(
    p: number,
    len: number,
    w: number,
    h: number,
    stride: number,
    hints: number,
    hintCount: number,
    margin: number,
    backlogged: number,
    outLen: number
  ): number
  _airferry_wasm_free(p: number): void
  _airferry_wasm_abi_version(): number
  _airferry_wasm_track(ptr: number, words: number, op: number, count: number): number
  _malloc(n: number): number
  _free(p: number): void
  HEAPU8: Uint8Array
  HEAPU32: Uint32Array
  HEAP32: Int32Array
}

interface FastZxingFactory {
  (overrides?: {
    wasmBinary?: Uint8Array
    locateFile?: (path: string, prefix?: string) => string
  }): Promise<unknown>
}

let fastMod: FastZxingModule | null = null

// ---------------------------------------------------------------------------
// Persistent WASM-heap scratch (init on first use, never freed)
// ---------------------------------------------------------------------------
/** Y-plane input buffer: grows to the largest frame seen, reused per frame. */
let srcPtr = 0
let srcCap = 0
/** `size_t out_len` write-back word. */
let lenPtr = 0
/** Grow-only scratch buffer for packed 4-byte RGBA/BGRA VideoFrame copies. */
let rgbaScratch: Uint8Array | null = null
let tracker: TileTracker

function ensureScratch(planeLen: number): boolean {
  if (!fastMod) return false
  if (lenPtr === 0) {
    lenPtr = fastMod._malloc(8)
    if (lenPtr === 0) return false
  }
  if (planeLen > srcCap) {
    if (srcPtr !== 0) fastMod._free(srcPtr)
    srcPtr = fastMod._malloc(planeLen)
    if (srcPtr === 0) {
      srcCap = 0
      return false
    }
    srcCap = planeLen
  }
  return true
}

/** Load the self-compiled ZXing-C++ WASM (the only backend). */
async function loadFastBackend(): Promise<void> {
  if (fastMod) return
  const inlinedWasmB64 = standaloneGlobals.__ZXING_FAST_WASM__

  const initFn: FastZxingFactory =
    (loadAirferryZxing as unknown as { default?: FastZxingFactory }).default ||
    (loadAirferryZxing as unknown as FastZxingFactory)
  let overrides:
    | {
        wasmBinary?: Uint8Array
        locateFile?: (path: string, prefix?: string) => string
      }
    | undefined

  if (inlinedWasmB64) {
    // Standalone (file://): use the statically bundled Emscripten factory
    // directly (classic IIFE Blob worker — zero dynamic import() / sibling
    // fetches) and hand it the inlined wasm bytes; locateFile resolves EVERY
    // wasm request (the glue's findWasmBinary runs even when wasmBinary is
    // set) to a wasm Blob URL.
    const wasm = base64ToBuffer(inlinedWasmB64)
    if (!wasm) throw new Error("standalone FAST ZXing wasm payload is empty")
    const wasmBytes = new Uint8Array(wasm)
    standaloneFastWasmUrl ??= URL.createObjectURL(
      new Blob([wasmBytes], { type: "application/wasm" })
    )
    const wasmUrl = standaloneFastWasmUrl
    overrides = {
      wasmBinary: wasmBytes,
      locateFile: () => wasmUrl,
    }
  } else {
    // Bundled (http/extension) build: the `?url` import emits the wasm as a
    // sibling asset; route every .wasm request there.
    overrides = {
      locateFile: (path: string) => (path.endsWith(".wasm") ? zxingWasmUrl : path),
    }
  }

  const inst = await initFn(overrides)
  const m = inst as FastZxingModule | null | undefined
  if (!m || m._airferry_wasm_abi_version() !== 2) {
    throw new Error("FAST ZXing ABI 版本不匹配（期望 2）")
  }
  tracker = new TileTracker(m)
  fastMod = m
}

// ---------------------------------------------------------------------------
// Tracked-region state (per worker; screen codes barely move between frames,
// so each worker's own lock stays valid across the frames routed to it)
// ---------------------------------------------------------------------------
/** 16-pt per-ROI Y-plane pixel-diff dedup: skip unchanged duplicate frames
 * (e.g. camera 60fps capturing a 30fps screen or paused remote desktop). */
const ROI_SAMPLE_GRID = 4
const ROI_DIFF_THRESHOLD = 2
const MAX_UNCHANGED_SKIPS = 8
let prevRoiSamples: Uint8Array | null = null
let prevRoiW = 0
let prevRoiH = 0
let prevRoiCount = 0
let unchangedSkips = 0
let lastReportedHintsKey = ""
const TRACK_MARGIN = 0.35

interface DecodedCode {
  payload: Uint8Array
  bbox: Int32Array
}

/**
 * Parse the packed multi-result wire layout:
 * [u32 count LE][u32 payload_len LE][payload][4×s32 bbox LE]...
 */
function parsePacked(packed: Uint8Array): DecodedCode[] {
  const out: DecodedCode[] = []
  if (packed.length < 4) return out
  const count =
    (packed[0] | (packed[1] << 8) | (packed[2] << 16) | (packed[3] << 24)) >>> 0
  // The native contract emits at most sixteen records. Reject an impossible
  // count up front so a corrupted result cannot turn this into a very long
  // parser loop (or rely on signed u32 coercion to skip validation).
  if (count > MAX_TRACKED_CODES) return out
  let off = 4
  for (let i = 0; i < count; i++) {
    // A truncated record (length header or payload running past the packed
    // buffer) means a corrupt write from the native side — stop parsing
    // instead of emitting silently truncated payloads.
    if (off + 4 > packed.length) break
    const len =
      (packed[off] |
        (packed[1 + off] << 8) |
        (packed[2 + off] << 16) |
        (packed[3 + off] << 24)) >>>
      0
    off += 4
    // Subtraction avoids an overflowing/addition-wrapping style check if this
    // parser is ever ported to a fixed-width JS host or the ABI changes.
    if (len > packed.length - off - 16) break
    // AF2 wire frame: types 1..=5 and 7 have 30 B overhead (len >= 30);
    // type 6 (COMPACT_SYMBOL) has 20 B overhead (len >= 20).
    // Also pass AF1 legacy frames ("ET\x01", len >= 64) so receiver can surface
    // the "upgrade v1 sender" diagnostic instead of stalling silently.
    const ftype = len >= 20 ? packed[off + 3] : 0
    const validAf2 =
      len >= 20 &&
      packed[off] === 0x41 &&
      packed[off + 1] === 0x46 &&
      packed[off + 2] === 2 &&
      ((ftype === 6 && len >= 20) || (((ftype >= 1 && ftype <= 5) || ftype === 7) && len >= 30))
    const validAf1Legacy =
      len >= 64 &&
      packed[off] === 0x45 &&
      packed[off + 1] === 0x54 &&
      packed[off + 2] === 1
    if ((validAf2 || validAf1Legacy) && out.length < MAX_TRACKED_CODES) {
      const bbox = new Int32Array(4)
      for (let k = 0; k < 4; k++) {
        const o = off + len + k * 4
        bbox[k] = packed[o] | (packed[o + 1] << 8) | (packed[o + 2] << 16) | (packed[o + 3] << 24)
      }
      out.push({ payload: packed.slice(off, off + len), bbox })
    }
    off += len + 16
  }
  return out
}

/** Read the malloc'd packed result at `outPtr` (freeing it), or []. */
function takePacked(outPtr: number): DecodedCode[] {
  if (!fastMod || outPtr === 0) return []
  try {
    const outLen = fastMod.HEAPU32[lenPtr >> 2]
    if (outLen <= 0 || outPtr + outLen > fastMod.HEAPU8.byteLength) {
      return []
    }
    const packed = fastMod.HEAPU8.subarray(outPtr, outPtr + outLen)
    return parsePacked(packed)
  } finally {
    // The native ABI currently never returns a non-null pointer with length
    // zero, but free defensively on every path so a future ABI regression
    // cannot leak one result allocation per camera frame.
    fastMod._airferry_wasm_free(outPtr)
  }
}

function sampleAndCheckUnchanged(
  heap: Uint8Array,
  ptr: number,
  w: number,
  h: number,
  rowStride: number,
  tracked: Int32Array,
  count: number
): boolean {
  const totalSamples = count * ROI_SAMPLE_GRID * ROI_SAMPLE_GRID
  const cur = new Uint8Array(totalSamples)
  let outIdx = 0
  for (let i = 0; i < count; i++) {
    const x0 = Math.max(0, Math.min(w - 1, tracked[i * 4]))
    const y0 = Math.max(0, Math.min(h - 1, tracked[i * 4 + 1]))
    const x1 = Math.max(x0 + 1, Math.min(w, tracked[i * 4 + 2]))
    const y1 = Math.max(y0 + 1, Math.min(h, tracked[i * 4 + 3]))
    const rw = x1 - x0
    const rh = y1 - y0
    for (let gy = 0; gy < ROI_SAMPLE_GRID; gy++) {
      const sy = y0 + Math.floor((rh * (2 * gy + 1)) / (2 * ROI_SAMPLE_GRID))
      const rowOff = ptr + sy * rowStride
      for (let gx = 0; gx < ROI_SAMPLE_GRID; gx++) {
        const sx = x0 + Math.floor((rw * (2 * gx + 1)) / (2 * ROI_SAMPLE_GRID))
        cur[outIdx++] = heap[rowOff + sx]
      }
    }
  }
  const sameGeometry =
    prevRoiSamples !== null &&
    prevRoiSamples.length === totalSamples &&
    prevRoiW === w &&
    prevRoiH === h &&
    prevRoiCount === count
  let unchanged = false
  if (sameGeometry && prevRoiSamples && unchangedSkips < MAX_UNCHANGED_SKIPS) {
    let diffSum = 0
    for (let k = 0; k < totalSamples; k++) {
      diffSum += Math.abs(cur[k] - prevRoiSamples[k])
    }
    if (diffSum < totalSamples * ROI_DIFF_THRESHOLD) {
      // Keep the baseline reference intact when skipping so gradual drift
      // across consecutive frames cannot bypass the threshold.
      unchangedSkips++
      return true
    } else {
      unchangedSkips = 0
    }
  } else {
    unchangedSkips = 0
  }
  prevRoiSamples = cur
  prevRoiW = w
  prevRoiH = h
  prevRoiCount = count
  return unchanged
}

function applySharedHints(hints: number[] | undefined, force = false): void {
  if (!Array.isArray(hints) || hints.length < 4 || hints.length % 4 !== 0) return
  const count = Math.min(MAX_TRACKED_CODES, hints.length / 4)
  if (force || tracker.count < count) {
    tracker.rebase(hints)
    prevRoiSamples = null
    unchangedSkips = 0
  }
}

function currentTrackedSnapshot(): number[] | undefined {
  if (tracker.count <= 0) return undefined
  const slice = tracker.boxes
  const key = slice.join(",")
  if (key === lastReportedHintsKey) return undefined
  lastReportedHintsKey = key
  return Array.from(slice)
}

/** Decode directly from the worker-owned FAST allocation. */
function decodeScratch(
  ptr: number, length: number, w: number, h: number, rowStride: number, isCropped = false, backlogged = false
): { payloads: Uint8Array[]; needFullFrame?: boolean; fullScan?: boolean } {
  if (!fastMod) return { payloads: [] }
  fastMod.HEAPU32[lenPtr >> 2] = 0
  fastMod.HEAPU32[(lenPtr >> 2) + 1] = 0

  const tracked = tracker.boxes
  const lockedCount = tracker.count
  const dueFullLock = tracker.fullScan()
  const decodeRegionsEx = fastMod._airferry_wasm_decode_regions_y_ex
  const decodeRegions = fastMod._airferry_wasm_decode_regions_y

  if ((!dueFullLock || isCropped) && tracked && lockedCount > 0 && (decodeRegionsEx || decodeRegions)) {
    const n = Math.min(lockedCount, MAX_TRACKED_CODES)
    if (
      !dueFullLock &&
      tracker.healthy >= 2 &&
      sampleAndCheckUnchanged(fastMod.HEAPU8, ptr, w, h, rowStride, tracked, n)
    ) {
      return { payloads: [] }
    }
    const outPtr = decodeRegionsEx
      ? decodeRegionsEx(
          ptr,
          length,
          w,
          h,
          rowStride,
          tracker.hintsPtr,
          n,
          TRACK_MARGIN,
          backlogged ? 1 : 0,
          lenPtr
        )
      : decodeRegions!(
          ptr,
          length,
          w,
          h,
          rowStride,
          tracker.hintsPtr,
          n,
          TRACK_MARGIN,
          lenPtr
        )
    const results = takePacked(outPtr)
    tracker.observe(results, false)
    if (results.length > 0) {
      // If a full scan was due while this frame was ROI-cropped, request an
      // uncropped full frame on the next tick instead of scanning stale outside pixels.
      return { payloads: results.map((r) => r.payload), needFullFrame: isCropped && dueFullLock }
    }
    if (isCropped) {
      // Never run full-frame decode on a cropped buffer whose outside pixels are
      // zeroed or stale from a recycled frame; ask host for an uncropped frame.
      return { payloads: [], needFullFrame: true }
    }
    // All-region miss on a full frame → full-frame re-lock THIS frame (below).
  }

  if (isCropped) {
    return { payloads: [], needFullFrame: true }
  }

  prevRoiSamples = null
  unchangedSkips = 0
  const decodeFullEx = fastMod._airferry_wasm_decode_multi_y_ex
  const outPtr = decodeFullEx
    ? decodeFullEx(
        ptr,
        length,
        w,
        h,
        rowStride,
        backlogged ? 0 : 1,
        lenPtr
      )
    : fastMod._airferry_wasm_decode_multi_y(
        ptr,
        length,
        w,
        h,
        rowStride,
        lenPtr
      )
  const results = takePacked(outPtr)
  tracker.observe(results, true)
  return { payloads: results.map((r) => r.payload), fullScan: true }
}

function resetTracker(): void {
  tracker?.reset()
  prevRoiSamples = null
  prevRoiW = 0
  prevRoiH = 0
  prevRoiCount = 0
  unchangedSkips = 0
  lastReportedHintsKey = ""
}

function post(msg: unknown): void {
  ;(postMessage as (m: unknown) => void)(msg)
}

self.addEventListener("message", async (e: MessageEvent) => {
  const data = e.data
  if (!data || typeof data !== "object") return

  if (data.type === "init") {
    try {
      await loadFastBackend()
      resetTracker()
      post({ type: "ready" })
    } catch (err) {
      post({ type: "error", message: `解码器加载失败: ${String(err)}` })
    }
    return
  }

  if (data.type === "decode") {
    const { width, height, yPlane, jobId } = data as {
      width: number
      height: number
      yPlane?: Uint8Array
      jobId: number
      /** Real per-row byte stride (VideoFrame.copyTo fast path); 0/absent
       * means a tightly-packed plane (rowStride == width). */
      rowStride?: number
    }
    // Always answer: the main thread marks this pool slot busy on dispatch,
    // and a silent return would leave it busy forever (pool shrinks to 0
    // with no error surfaced).
    if (data.frame) {
      const frame = data.frame as VideoFrame
      let plane: PlaneLayout
      let planeOffset = 0
      let planeStride = width
      let planeBytes = width * height
      try {
        const rect = frame.visibleRect
        const fmt = frame.format
        const isYuv = fmt === "I420" || fmt === "NV12" || fmt === "I420A"
        const isRgba = fmt === "RGBA" || fmt === "RGBX" || fmt === "BGRA" || fmt === "BGRX"
        if (!fastMod || !rect || rect.width !== width || rect.height !== height || (!isYuv && !isRgba)) {
          throw new Error("unsupported VideoFrame format")
        }
        const options = { rect }
        const size = frame.allocationSize(options)
        if (!size || !ensureScratch(isYuv ? size : width * height)) throw new Error("no input buffer")
        if (isYuv) {
          // No other frame can use this worker before its reply. No FAST calls
          // run while copyTo holds the heap view, so memory cannot grow here.
          const target = fastMod.HEAPU8.subarray(srcPtr, srcPtr + size)
          const layout = await frame.copyTo(target, options)
          plane = layout[0]
          if (!plane || !Number.isSafeInteger(plane.offset) || plane.offset < 0 ||
              !Number.isSafeInteger(plane.stride) || plane.stride < width ||
              plane.offset + plane.stride * (height - 1) + width > target.byteLength) {
            throw new Error("invalid Y layout")
          }
          planeOffset = plane.offset
          planeStride = plane.stride
          planeBytes = plane.stride * (height - 1) + width
        } else {
          if (!rgbaScratch || rgbaScratch.byteLength < size) {
            rgbaScratch = new Uint8Array(size)
          }
          const copyView = rgbaScratch.subarray(0, size)
          const layout = await frame.copyTo(copyView, options)
          plane = layout[0]
          const rowBytes = width * 4
          if (!plane || !Number.isSafeInteger(plane.offset) || plane.offset < 0 ||
              !Number.isSafeInteger(plane.stride) || plane.stride < rowBytes ||
              plane.offset + plane.stride * (height - 1) + rowBytes > size) {
            throw new Error("invalid RGBA layout")
          }
          const rOff = fmt === "BGRA" || fmt === "BGRX" ? 2 : 0
          const bOff = fmt === "BGRA" || fmt === "BGRX" ? 0 : 2
          const dst = fastMod.HEAPU8
          for (let ry = 0; ry < height; ry++) {
            let sIdx = plane.offset + ry * plane.stride
            let dIdx = srcPtr + ry * width
            for (let rx = 0; rx < width; rx++) {
              dst[dIdx++] =
                (copyView[sIdx + rOff] * 77 + copyView[sIdx + 1] * 150 + copyView[sIdx + bOff] * 29 + 128) >> 8
              sIdx += 4
            }
          }
          planeOffset = 0
          planeStride = width
          planeBytes = width * height
        }
      } catch {
        post({ type: "decoded", payloads: [], jobId, copyFailed: true })
        return
      } finally {
        frame.close()
      }
      try {
        applySharedHints(data.sharedHints, data.sharedHintsForce === true)
        const { payloads, needFullFrame, fullScan } = decodeScratch(
          srcPtr + planeOffset, planeBytes, width, height, planeStride, false, data.backlogged === true
        )
        const tracked = currentTrackedSnapshot()
        self.postMessage({ type: "decoded", payloads, jobId, direct: true, tracked, needFullFrame, fullScan, isCropped: false },
          payloads.map(p => p.buffer as ArrayBuffer))
      } catch (err) {
        post({ type: "error", message: `解码失败: ${String(err)}`, jobId })
      }
      return
    }
    if (!fastMod || !yPlane || !ensureScratch(yPlane.length)) {
      post({ type: "decoded", payloads: [], jobId })
      return
    }
    const rowStride =
      typeof data.rowStride === "number" && data.rowStride >= width
        ? data.rowStride
        : width
    try {
      applySharedHints(data.sharedHints, data.sharedHintsForce === true)
      // Feed the raw Y (luminance) plane — no RGBA conversion.
      fastMod.HEAPU8.set(yPlane, srcPtr)
      const { payloads, needFullFrame, fullScan } = decodeScratch(
        srcPtr, yPlane.length, width, height, rowStride, data.isCropped === true, data.backlogged === true
      )
      const tracked = currentTrackedSnapshot()
      // WASM has already consumed the Y plane and parsePacked owns one
      // sliced buffer per code. Return the plane to the same capture slot.
      const recycled = yPlane.buffer as ArrayBuffer
      self.postMessage(
        { type: "decoded", payloads, jobId, recycled, tracked, needFullFrame, fullScan, isCropped: data.isCropped === true },
        [recycled, ...payloads.map(p => p.buffer as ArrayBuffer)]
      )
    } catch (err) {
      post({
        type: "error",
        message: `解码失败: ${String(err)}`,
        jobId,
      })
    }
    return
  }
})
