/** Draw the next worker-produced QR batch on each scheduled display refresh. */
import { useEffect, useRef, useCallback, useState } from "react"
import { nextPlaybackTick, playbackMargin, writeMatrix, type QrPlayback, type QrStreamStats } from "@/lib/qr-playback"
import { MAX_MULTI_QR, type CodeMode } from "@/types"

interface Props {
  playback: QrPlayback
  /** Target frames per second (0 = every display refresh). */
  fps: number
  /** Brightness multiplier for screen (1.0 = normal, >1 brighter). */
  brightness: number
  /** Auto-optimize brightness/contrast for scanning. */
  autoOptimize: boolean
  /** Number of optical codes per screen frame (1..=18). */
  multiQr: number
  codeMode: CodeMode
  /** Quiet-zone override in modules (0 = automatic). */
  quietZone?: number
  /** Sub-pixel dithering to break moiré patterns. */
  ditherJitter: boolean
  /** Stop playback, release the sender session, and return to configuration. */
  onStop: () => void
  onStats?: (s: QrStreamStats) => void
  onError?: (e: Error) => void
}

export function computeGridDims(count: number, aspectRatio = 1.5): { cols: number; rows: number } {
  const n = Math.min(MAX_MULTI_QR, Math.max(1, Math.round(count)))
  if (n <= 1) return { cols: 1, rows: 1 }
  if (n === 2) return aspectRatio < 0.9 ? { cols: 1, rows: 2 } : { cols: 2, rows: 1 }
  if (n === 3) return aspectRatio < 0.9 ? { cols: 1, rows: 3 } : { cols: 3, rows: 1 }
  if (n === 4) return { cols: 2, rows: 2 }
  if (n <= 6) return aspectRatio < 0.9 ? { cols: 2, rows: 3 } : { cols: 3, rows: 2 }
  if (n <= 8) return aspectRatio < 0.9 ? { cols: 2, rows: 4 } : { cols: 4, rows: 2 }
  if (n === 9) return { cols: 3, rows: 3 }
  if (n <= 12) return aspectRatio < 0.9 ? { cols: 3, rows: 4 } : { cols: 4, rows: 3 }
  if (n <= 15) return aspectRatio < 0.9 ? { cols: 3, rows: 5 } : aspectRatio >= 1.35 ? { cols: 5, rows: 3 } : { cols: 4, rows: 4 }
  if (n === 16 && aspectRatio < 1.45) return { cols: 4, rows: 4 }
  return aspectRatio < 0.9 ? { cols: 3, rows: 6 } : { cols: 6, rows: 3 }
}

export function QrStream({
  playback,
  fps,
  brightness,
  autoOptimize,
  multiQr,
  codeMode,
  quietZone = 0,
  ditherJitter,
  onStop,
  onStats,
  onError
}: Props) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rafRef = useRef<number | null>(null)
  const lastGridRef = useRef({ pxW: 0, pxH: 0, drawSize: 0, count: 0 })
  const statsTimerRef = useRef<number>(0)
  const stoppedRef = useRef(false)
  const [fullscreen, setFullscreen] = useState(false)

  useEffect(() => {
    const onFsChange = () => {
      if (!document.fullscreenElement) setFullscreen(false)
    }
    document.addEventListener("fullscreenchange", onFsChange)
    return () => document.removeEventListener("fullscreenchange", onFsChange)
  }, [])

  const onStatsRef = useRef(onStats)
  const onErrorRef = useRef(onError)
  onStatsRef.current = onStats
  onErrorRef.current = onError
  const render = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext("2d", { alpha: false })
    if (!ctx) return

    const batch = playback.peek(multiQr)
    if (!batch) return
    const matrices = parseMultiQrBuf(batch.matrix)
    const n = matrices.length
    if (n === 0) throw new Error("收到空的 QR 帧")
    // Keep the original grid for prefetched batches, including partial
    // batches and batches still queued after changing the display settings.
    const count = batch.count
    const vpAspect = typeof window !== "undefined" && window.innerHeight > 0
      ? window.innerWidth / window.innerHeight : 1.5
    const { cols, rows } = computeGridDims(count, vpAspect)
    const cssW = canvas.clientWidth || (cols > rows ? 720 : 480)
    const cssH = canvas.clientHeight || Math.round(cssW * (rows / cols))
    const dpr = window.devicePixelRatio || 1

    const margin = playbackMargin(codeMode, count, matrices[0].side, quietZone)
    const quiet = matrices[0].side + margin * 2
    const pxW = Math.max(Math.floor(cssW * dpr), 256, quiet * cols)
    const pxH = Math.max(Math.floor(cssH * dpr), 256, quiet * rows)
    const cellW = Math.floor(pxW / cols)
    const cellH = Math.floor(pxH / rows)
    const cell = Math.min(cellW, cellH)
    const modulePx = Math.max(1, Math.floor(cell / quiet))
    const drawSize = modulePx * quiet
    const pad = ditherJitter ? 2 : 0
    const gridW = cols * drawSize
    const gridH = rows * drawSize
    const canvasW = gridW + pad * 2
    const canvasH = gridH + pad * 2
    const last = lastGridRef.current
    if (last.pxW !== canvasW || last.pxH !== canvasH) {
      canvas.width = canvasW
      canvas.height = canvasH
    }
    if (
      last.pxW !== canvasW ||
      last.pxH !== canvasH ||
      last.drawSize !== drawSize ||
      last.count !== count ||
      ditherJitter ||
      n < count
    ) {
      ctx.fillStyle = "#ffffff"
      ctx.fillRect(0, 0, canvasW, canvasH)
      last.pxW = canvasW
      last.pxH = canvasH
      last.drawSize = drawSize
      last.count = count
    }

    for (let i = 0; i < n; i++) {
      const c = i % cols
      const r = Math.floor(i / cols)
      const ox = pad + c * drawSize
      const oy = pad + r * drawSize
      const djx = ditherJitter ? Math.round((Math.random() - 0.5) * 2) : 0
      const djy = ditherJitter ? Math.round((Math.random() - 0.5) * 2) : 0
      drawMatrix(ctx, matrices[i].modules, matrices[i].side, ox + djx, oy + djy, modulePx, margin)
    }

    playback.present(batch)
    const now = performance.now()
    if (now - statsTimerRef.current > 250) {
      statsTimerRef.current = now
      onStatsRef.current?.(playback.stats())
    }
  }, [playback, multiQr, codeMode, quietZone, ditherJitter])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    // Canvas foreground/background are already pure #000000/#ffffff;
    // omitting CSS brightness/contrast avoids an extra compositor pass at 60-120fps.
    canvas.style.filter = ""
  }, [brightness, autoOptimize])

  useEffect(() => {
    let cancelled = false
    let lastTick = -Infinity
    lastGridRef.current.pxW = 0
    lastGridRef.current.pxH = 0
    stoppedRef.current = false

    const interval = fps === 0 ? 0 : 1000 / Math.max(1, Math.min(240, fps))
    const onVisibilityChange = () => {
      if (document.hidden) playback.pause()
    }
    const loop = (ts: number) => {
      if (cancelled || stoppedRef.current) return
      try {
        if (!document.hidden) {
          const tick = nextPlaybackTick(lastTick, ts, interval)
          if (tick !== null) {
            lastTick = tick
            render()
          }
        }
      } catch (error) {
        stoppedRef.current = true
        playback.pause()
        onErrorRef.current?.(error instanceof Error ? error : new Error(String(error)))
        return
      }
      rafRef.current = requestAnimationFrame(loop)
    }
    document.addEventListener("visibilitychange", onVisibilityChange)
    rafRef.current = requestAnimationFrame(loop)
    return () => {
      cancelled = true
      stoppedRef.current = true
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      playback.pause()
    }
  }, [playback, render, fps])

  // Drop the module-level ImageData cache on unmount. The cache is keyed by
  // geometry and each entry is drawSize²×4 bytes; it is bounded within a single
  // session (a handful of sizes) but would accumulate across tab/session reloads
  // with varying DPR or segment versions without this eviction.
  useEffect(() => {
    return () => {
      imgDataCache.clear()
    }
  }, [])

  const toggleFullscreen = useCallback(() => {
    setFullscreen((prev) => {
      const next = !prev
      const wrap = wrapRef.current
      if (next && wrap?.requestFullscreen) {
        void wrap.requestFullscreen().catch(() => undefined)
      } else if (!next && document.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined)
      }
      return next
    })
  }, [])

  const stopPlayback = useCallback(() => {
    stoppedRef.current = true
    if (rafRef.current != null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined)
    }
    setFullscreen(false)
    onStop()
  }, [onStop])

  const [fsActionsVisible, setFsActionsVisible] = useState(true)

  useEffect(() => {
    if (!fullscreen) {
      setFsActionsVisible(true)
      return
    }
    let timer = window.setTimeout(() => setFsActionsVisible(false), 1500)
    const reveal = () => {
      setFsActionsVisible(true)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setFsActionsVisible(false), 2500)
    }
    const target = wrapRef.current
    target?.addEventListener("pointermove", reveal, { passive: true })
    target?.addEventListener("pointerdown", reveal, { passive: true })
    window.addEventListener("keydown", reveal)
    return () => {
      window.clearTimeout(timer)
      target?.removeEventListener("pointermove", reveal)
      target?.removeEventListener("pointerdown", reveal)
      window.removeEventListener("keydown", reveal)
    }
  }, [fullscreen])

  const previewAspect = typeof window !== "undefined" && window.innerHeight > 0
    ? window.innerWidth / window.innerHeight : 1.5
  const { cols: previewCols, rows: previewRows } = computeGridDims(multiQr, previewAspect)

  return (
    <div className="qr-stream">
      <div ref={wrapRef} className={`qr-canvas-wrap${fullscreen ? " qr-fullscreen--active" : ""}`}>
        <canvas
          ref={canvasRef}
          className={`qr-canvas${previewCols !== previewRows ? " qr-canvas--wide" : ""}`}
          style={{ imageRendering: "pixelated", objectFit: "contain" }}
        />
        {fullscreen && (
          <div className={`qr-fullscreen-actions${fsActionsVisible ? "" : " qr-fullscreen-actions--hidden"}`}>
            <button onClick={toggleFullscreen} className="btn btn-sm">退出全屏</button>
            <button onClick={stopPlayback} className="btn btn-sm danger">停止播放</button>
          </div>
        )}
      </div>
      <div className="qr-actions">
        <button onClick={toggleFullscreen} className="btn secondary">
          {fullscreen ? "退出全屏" : "全屏播放"}
        </button>
        <button onClick={stopPlayback} className="btn danger">
          停止播放
        </button>
      </div>
    </div>
  )
}

/**
 * Draw one QR module matrix into the canvas. Uses a cached ImageData buffer
 * and a Uint32Array view for fast pixel writes, then a single putImageData.
 */
const imgDataCache = new Map<number, ImageData>()

function drawMatrix(
  ctx: CanvasRenderingContext2D,
  matrix: Uint8Array,
  side: number,
  ox: number,
  oy: number,
  modulePx: number,
  margin: number
) {
  const quiet = side + margin * 2
  const drawSize = modulePx * quiet

  // Obtain a reusable ImageData for this drawSize.
  // Margins stay white for this geometry. Equal pixel widths can have
  // different margins (different QR versions or module scales).
  const key = (side * 8 + margin) * 65536 + modulePx
  let imgData = imgDataCache.get(key)
  if (!imgData || imgData.width !== drawSize) {
    imgData = ctx.createImageData(drawSize, drawSize)
    imgData.data.fill(255)
    imgDataCache.set(key, imgData)
  }
  
  // CRITICAL PERFORMANCE NOTE: We must construct a new Uint32Array view over
  // imgData.data.buffer EVERY tick. Do NOT cache the Uint32Array itself. 
  // Calling ctx.putImageData() can cause the browser's graphics engine to detach, 
  // lock, or COW (copy-on-write) the underlying ArrayBuffer. Re-evaluating the 
  // view ensures we always write to the correct, fast memory backing. Caching 
  // the view caused a reproducible ~10% performance regression in V8.
  const pixels = new Uint32Array(imgData.data.buffer)

  writeMatrix(pixels, matrix, side, modulePx, margin)
  ctx.putImageData(imgData, ox, oy)
}

function parseMultiQrBuf(buf: Uint8Array): { side: number; modules: Uint8Array }[] {
  const len = buf.length
  if (len < 4) return []
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const count = dv.getUint32(0, true)
  const out: { side: number; modules: Uint8Array }[] = []
  let pos = 4
  for (let i = 0; i < count && pos + 4 <= len; i++) {
    const side = dv.getUint32(pos, true)
    pos += 4
    const n = side * side
    if (pos + n > len) break
    out.push({ side, modules: buf.subarray(pos, pos + n) })
    pos += n
  }
  return out
}
