/**
 * Web receiver page — scan the sender's QR video stream and recover the
 * file/text/bundle.
 *
 * Pipeline (all off-main-thread where possible):
 *   camera (getUserMedia) or screen/tab capture (getDisplayMedia) → video element
 *     → requestVideoFrameCallback captures a frame
 *       → qr-decode.worker (FAST ZXing-C++ WASM) decodes all QR payloads
 *         → receive.worker ingests them (serial; Rust receiver not thread-safe)
 *           → on complete: assemble canonical stream → verify_final_stream
 *             (chunk table + entry hashes + UTF-8 + Content ID) → materialize
 *             entries per the Manifest
 *
 * The entry screen shows a source selector (camera / screen capture). The
 * screen option is hidden where getDisplayMedia is unavailable (mobile
 * browsers), leaving the camera-only UI exactly as before.
 */

import { useState, useCallback, useRef, useEffect } from "react"
import "@/assets/app.css"
import "@/assets/receive.css"
import {
  CheckCircleIcon,
  CheckIcon,
  ErrorIcon,
  FileIcon,
  HistoryIcon,
  PackageIcon,
  TextDocIcon,
  WarningIcon,
} from "@/components/icons"
import iconUrl from "../../assets/receiver-icon128.png"
import type { Recovered } from "@/receive/parse"
import { ensureWasm } from "@/wasm/loader"
import { createZipBlob, sanitizeDownloadName } from "@/lib/zip"
import {
  recordPartialTransfer,
  recordCompletedTransfer,
} from "@/storage/receiveHistory"
import { HistoryModal } from "@/components/HistoryModal"
import {
  DiagnosticLog,
  cameraUnavailableReason,
  receiveHint,
  type ReceiveStorageStats,
  computeQrPoolSize,
  describeCameraError,
  formatStorageFatalMessage,
  formatStorageQuotaHint,
  isTerminalCameraError,
} from "@/lib/receiver-diagnostics"
import { DecodeDemand, IngestBacklog } from "@/lib/receive-pipeline"
import { useScreenWakeLock } from "@/lib/use-screen-wake-lock"

type Stage = "camera" | "scanning" | "recovering" | "done" | "error"

/** Scan source chosen on the entry screen: camera or screen/tab capture. */
type ScanSourceKind = "camera" | "display" | "video"

/** Mirrors Android ScanActivity's UI state — the shared receiver UX. */
interface ProgressInfo {
  progressPct: number
  receivedSymbols: number
  totalSymbols: number
  decodedSymbols: number
  usefulSymbols: number
  decodedBlocks: number
  firstMissing: number
  totalBlocks: number
  decodedFraction: number
  metaConfirmed: boolean
  symbolSize: number
  /** v1-magic frames rejected; > 0 ⇒ peer runs protocol 1 (F2 hint). */
  legacyPeerFrames: number
  lossPct: number
  framesSeen: number
  framesDropped: number
  decodePerSec: number
  recentWireBps: number
  /** Avg decoded QR codes per processed frame — helps diagnose why 4-code
   *  throughput isn't 4× (missed codes vs low fps). */
  avgCodesPerFrame: number
  captureFps: number
  decodeWorkers: number
  transferElapsedMs: number
  complete: boolean
  fileName: string
  fileSize: number
  compressedSize: number
  compressedSizeKnown: boolean
  /** Derived status line (same semantics as Android). */
  statusText: string
  hint?: string
  storage?: ReceiveStorageStats
  durable?: boolean
}

/** Sliding-window constants (match Android ScanActivity). */
const RATE_WINDOW_MS = 3000
const RATE_MIN_DT_MS = 300
/** UI refresh cadence for per-frame counter/state merges. 7 Hz is plenty for
 *  human eyes and keeps React re-renders from competing with the capture /
 *  decode pipeline for main-thread time. */
const UI_COUNTER_INTERVAL_MS = 140

/**
 * Decode at the camera's native resolution — never downscale. Downscaling
 * shrinks the QR cells, which makes zxing work HARDER to resolve them (worse
 * decode success at high frame rate). Instead we decode full-res and let the
 * ROI grid (2×2 for 4 codes/frame) feed zxing small per-cell images: the code
 * keeps full detail (easy to read) while the per-cell scan area is tiny (fast).
 * `> 0` here is a safety cap only for absurd cameras (e.g. 4K) — leave disabled.
 */
const DECODE_MAX_WIDTH = 0 // 0 = never downscale; cap only if > 0

/**
 * QR decode worker pool size, adapted to the device's logical core count:
 * `min(4, max(1, cores - 1))` — a 2-core device gets 1 slot (the old fixed 4
 * wedged low-core hosts with WASM memory + scheduling overhead), and the
 * pool caps at 4, aligning with the 4-code sender mode (one worker per
 * code/frame). Ingest stays serialized via the single receive worker.
 */
const QR_WORKER_POOL = computeQrPoolSize(
  typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined
)

/** One rate sample: a wall-clock tick + symbol counts at that instant. */
interface RateSample {
  tMs: number
  decoded: number
  receivedSymbols: number
  /** Processed-frame count at this instant (for per-frame code average). */
  frames: number
}

/** Format bytes as a compact size (matches Android formatSize). */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** Format ms as a duration like "23 秒" / "1 分 05 秒" (matches Android). */
function formatDuration(ms: number): string {
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) return `${totalSec} 秒`
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${m} 分 ${String(s).padStart(2, "0")} 秒`
}

/**
 * Revoke a download URL late rather than on a 0ms timeout. Result Blobs can be
 * lazy references into the OPFS spill file; the browser streams them while the
 * download runs, and revoking on the next tick can abort that stream. 60 s
 * covers slow multi-GiB downloads started from a lazily-backed Blob without
 * pinning the URL (and its backing file) for the page's whole lifetime.
 */
function revokeDownloadUrlLater(url: string): void {
  setTimeout(() => URL.revokeObjectURL(url), 600_000)
}

async function saveBlobToDisk(filename: string, blob: Blob): Promise<void> {
  const safeName = sanitizeDownloadName(filename)
  const w = window as unknown as {
    showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<{
      createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void>; abort?: () => Promise<void> }>
    }>
  }
  if (typeof w.showSaveFilePicker === "function") {
    try {
      const handle = await w.showSaveFilePicker({ suggestedName: safeName })
      const writable = await handle.createWritable()
      try {
        await writable.write(blob)
        await writable.close()
        return
      } catch (err) {
        try { await writable.abort?.() } catch {}
        throw err
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return
      // Fall back to standard browser download if FS Access fails unexpectedly.
    }
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = safeName
  a.click()
  // Firefox cancels the download if the URL is revoked synchronously.
  revokeDownloadUrlLater(url)
}

/**
 * Extract a Y (luminance) plane from the live video for the fast backend.
 *
 * Canvas fallback when transferable YUV frames are unavailable. The
 * resulting plane has exactly width bytes per row.
 */
function extractYPlane(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  w: number,
  h: number,
  reuse?: ArrayBuffer
): Uint8Array | null {
  try {
    const ctx = canvas.getContext("2d", { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(video, 0, 0, w, h)
    const img = ctx.getImageData(0, 0, w, h)
    const rgba = img.data
    const y = reuse?.byteLength === w * h ? new Uint8Array(reuse) : new Uint8Array(w * h)
    for (let i = 0; i < w * h; i++) {
      const o = i * 4
      y[i] = (rgba[o] * 77 + rgba[o + 1] * 150 + rgba[o + 2] * 29 + 128) >> 8
    }
    return y
  } catch {
    return null
  }
}

/** Zeroed progress used on mount / scan start / reset. */
function initialProgress(): ProgressInfo {
  return {
    progressPct: 0,
    receivedSymbols: 0,
    totalSymbols: 0,
    decodedSymbols: 0,
    usefulSymbols: 0,
    decodedBlocks: 0,
    firstMissing: -1,
    totalBlocks: 0,
    decodedFraction: 0,
    metaConfirmed: false,
    symbolSize: 0,
    legacyPeerFrames: 0,
    lossPct: 0,
    framesSeen: 0,
    framesDropped: 0,
    decodePerSec: 0,
    recentWireBps: 0,
    avgCodesPerFrame: 0,
    captureFps: 0,
    decodeWorkers: 0,
    transferElapsedMs: 0,
    complete: false,
    fileName: "",
    fileSize: 0,
    compressedSize: 0,
    compressedSizeKnown: false,
    statusText: "等待传输码…",
  }
}

/** Count only recoverable work after ROOT lock. Reserve 100 for completion. */
function computePct(
  complete: boolean,
  metaConfirmed: boolean,
  totalSymbols: number,
  receivedSymbols: number
): number {
  if (complete) return 100
  if (metaConfirmed || totalSymbols > 0) {
    if (totalSymbols > 0) {
      const pct = Math.min(99, Math.max(0, Math.floor((receivedSymbols * 100) / totalSymbols)))
      // Before meta is confirmed, total_symbols is only an estimate from the
      // frame header; don't over-promise early (cap at 15%, mirroring Android's
      // estimatedTotalSymbols logic).
      return metaConfirmed ? pct : Math.min(15, pct)
    }
    return 0
  }
  return 0
}

/** Same status-line semantics as Android ScanActivity. */
function computeStatusText(
  complete: boolean,
  metaConfirmed: boolean,
  totalSymbols: number,
  receivedSymbols: number,
  decodedBlocks: number,
  pct: number,
  legacyPeerFrames = 0
): string {
  if (complete) return "文件恢复完成"
  if (!metaConfirmed && legacyPeerFrames > 0)
    return `检测到旧版 v1 协议二维码（已拒 ${legacyPeerFrames} 帧），请将发送端升级到 AF2 版本`
  if (!metaConfirmed && receivedSymbols > 0)
    return `正在同步… 已缓存 ${receivedSymbols} 符号 (~${pct}%)`
  if (totalSymbols === 0) return "等待传输码…"
  if (receivedSymbols > 0 && decodedBlocks === 0)
    return `接收中… ${receivedSymbols}/${totalSymbols} 符号 (等待解码)`
  return `恢复中… ${pct}%`
}

interface ResultInfo {
  recovered: Recovered
  name?: string
}

/** Progress fields shipped by receive.worker's status message. */
interface ProgressSnapshot {
  storage?: ReceiveStorageStats
  durable?: boolean
  totalSymbols: number
  decodedSymbols: number
  usefulSymbols: number
  receivedSymbols: number
  decodedBlocks: number
  firstMissing: number
  totalBlocks: number
  decodedFraction: number
  metaConfirmed: boolean
  symbolSize: number
  legacyPeerFrames: number
  complete: boolean
  fileName?: string
  fileSize?: number
  totalRawSize?: number
  transferIdHex?: string
  entryCount?: number
  chunkCount?: number
}

/**
 * Single-file (standalone) build: under `file://` a worker cannot be loaded
 * from a separate script file, so scripts/build-receiver-standalone.cjs
 * inlines all three worker sources (with their WASM/glue constants already
 * prepended) on `globalThis`. They start from Blob URLs as **module**
 * workers — Chromium treats file:// as a secure context and allows module
 * Blob workers there; the workers never fetch a sibling file.
 */
const standaloneGlobals = globalThis as {
  __AIRFERRY_STANDALONE__?: boolean
  __RECEIVE_WORKER_CODE__?: string
  __QR_WORKER_CODE__?: string
  __YPLANE_WORKER_CODE__?: string
}

// Created once per page: QR workers are replaced on a fatal error, and
// re-creating a multi-MB Blob for every replacement is pointless.
const standaloneWorkerUrls: Record<string, string> = {}

function standaloneWorkerUrl(code: string, slot: string): string {
  const cached = standaloneWorkerUrls[slot]
  if (cached) return cached
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
  standaloneWorkerUrls[slot] = url
  return url
}

/**
 * Spawn the receive worker. Vite recognizes the `new URL("./...", import.meta.url)`
 * literal and emits the worker as a chunk. Standalone (file://) spawns classic
 * Blob workers because Chrome 158+ rejects `{ type: "module" }` Blob workers
 * under `file://`.
 */
function createReceiveWorker(): Worker {
  if (
    standaloneGlobals.__AIRFERRY_STANDALONE__ &&
    standaloneGlobals.__RECEIVE_WORKER_CODE__
  ) {
    return new Worker(
      standaloneWorkerUrl(standaloneGlobals.__RECEIVE_WORKER_CODE__, "receive")
    )
  }
  return new Worker(new URL("../workers/receive.worker.ts", import.meta.url), {
    type: "module",
  })
}

/** Spawn the QR decode worker. */
function createQrWorker(): Worker {
  if (
    standaloneGlobals.__AIRFERRY_STANDALONE__ &&
    standaloneGlobals.__QR_WORKER_CODE__
  ) {
    return new Worker(
      standaloneWorkerUrl(standaloneGlobals.__QR_WORKER_CODE__, "qr")
    )
  }
  return new Worker(new URL("../workers/qr-decode.worker.ts", import.meta.url), {
    type: "module",
  })
}

/** Spawn the Y-plane extraction worker. */
function createYPlaneWorker(): Worker {
  if (
    standaloneGlobals.__AIRFERRY_STANDALONE__ &&
    standaloneGlobals.__YPLANE_WORKER_CODE__
  ) {
    return new Worker(
      standaloneWorkerUrl(standaloneGlobals.__YPLANE_WORKER_CODE__, "yplane")
    )
  }
  return new Worker(new URL("../workers/yplane.worker.ts", import.meta.url), {
    type: "module",
  })
}

export function ReceivePage(): React.ReactElement {
  const [stage, setStage] = useState<Stage>("camera")
  const [error, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState<ProgressInfo>(() => initialProgress())
  const [result, setResult] = useState<ResultInfo | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  // End-to-end capture fps (how often captureLoop runs) — shown in the corner to
  // diagnose whether the 120 codes/s ceiling is camera fps (30) vs decode speed.
  const [captureFps, setCaptureFps] = useState<number>(0)
  // Scan source selection on the entry screen. displaySupported is detected
  // once: mobile browsers have no getDisplayMedia, so the option hides there.
  const unavailable = cameraUnavailableReason(window.isSecureContext,
    typeof navigator.mediaDevices?.getUserMedia === "function")
  const [source, setSource] = useState<ScanSourceKind>(unavailable ? "video" : "camera")
  const videoFileInput = useRef<HTMLInputElement>(null)
  const recordInput = useRef<HTMLInputElement>(null)
  const localUrl = useRef("")
  const [paused, setPaused] = useState(false)
  const pausedRef = useRef(false)
  const [videoRate, setVideoRate] = useState(1)
  const [saving, setSaving] = useState(false)
  const [displaySupported] = useState<boolean>(() =>
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getDisplayMedia === "function"
  )
  // Keep the display awake while scanning/recovering (a screen that blanks
  // mid-stream is lost work) and remind the user when the tab goes to the
  // background, where browsers throttle the capture/decode pipeline.
  const { pageHidden } = useScreenWakeLock((stage === "scanning" && !paused) || stage === "recovering")

  // In-flight transfer metadata tracking for history & resume
  const activeTransferIdRef = useRef<string>("")
  const activeNameRef = useRef<string>("")
  const activeTotalSizeRef = useRef<number>(0)
  const activeEntryCountRef = useRef<number>(1)
  const activeChunkCountRef = useRef<number>(1)

  // Sliding-window rate samples + transfer timer (mirror Android refs).
  const rateSamplesRef = useRef<RateSample[]>([])
  const transferStartMsRef = useRef<number>(0)
  const scanStartMsRef = useRef<number>(0)

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  /** Guards 开始接收 while a source prompt / worker init is still in flight:
   * a second concurrent start terminates the first run's workers, whose
   * ready-barrier then never settles and fails the working scan 15 s later. */
  const startingRef = useRef<boolean>(false)
  const recvWorkerRef = useRef<Worker | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const jobIdRef = useRef<number>(0)
  const rafRef = useRef<number | null>(null)
  // QR decode worker pool (parallel frame decode). Each worker has a busy flag.
  const qrWorkersRef = useRef<Worker[]>([])
  const qrBusyRef = useRef<boolean[]>([])
  /** True while the worker pool is live and past its init barrier. Cleared by
   * every fresh initWorkers() attempt and by terminateWorkers(). */
  const workersReadyRef = useRef<boolean>(false)
  const firstFrameLoggedRef = useRef<boolean>(false)
  // Capture fps sliding window (timestamps of recent captureLoop runs).
  const frameTimesRef = useRef<number[]>([])
  const captureFpsRef = useRef<number>(0)
  // Guards the capture loop. teardown/reset set it false so a still-scheduled
  // RVFC/rAF callback from a previous session stops instead of running a second,
  // overlapping loop (which made re-scan "hard to find a code").
  const scanningActiveRef = useRef<boolean>(false)
  const framesDecodedRef = useRef<number>(0)
  const framesDroppedRef = useRef<number>(0)
  // Total QR symbols decoded (one per decoded payload) — drives decodePerSec,
  // mirroring Android's QrDecodePool.decodedCount().
  const decodedCodesRef = useRef<number>(0)
  // Credit-based backpressure between parallel QR decoders and the single
  // serialized receiver/OPFS worker. Fountain symbols may be dropped safely;
  // queued payload buffers must not grow without bound when storage is slow.
  const [ingestBacklog] = useState(() => new IngestBacklog(256))
  const decoderBuffers = useRef<(ArrayBuffer | undefined)[]>([])
  // Shared QR tracking hints across all decode workers + union crop for yplane.
  const sharedHintsRef = useRef<{ version: number; hints: number[] } | null>(null)
  const workerHintVersionRef = useRef<number[]>([])
  const yCropFrameSeqRef = useRef<number>(0)
  const adjustPool = useRef<((now: number) => void) | null>(null)
  const stageRef = useRef<Stage>("camera")
  const assemblingRef = useRef<boolean>(false)
  // Last wall-clock time recordPartialTransfer ran (throttled to 1/s).
  const lastPartialRecordRef = useRef<number>(0)
  // True while a capture callback (rVFC or rAF) is scheduled but has not yet
  // fired — prevents stacking a second concurrent loop when resupply re-arms
  // scanning while the previous chain's last callback is still pending.
  const framePendingRef = useRef<boolean>(false)
  // The pending requestVideoFrameCallback handle (rVFC has no global cancel;
  // the element's own cancelVideoFrameCallback must be used).
  const rvfcRef = useRef<number | null>(null)
  // Last wall-clock time the frame-counter slice of `progress` was refreshed.
  const lastFrameCountersTsRef = useRef<number>(0)
  // Last wall-clock time applyStatus merged a (non-completion) status update.
  const lastStatusApplyTsRef = useRef<number>(0)
  // OffscreenCanvas Y-plane extraction worker state. `yInFlightSlotsRef` holds
  // the decode-pool slots with a frame currently between snapshot → extract →
  // decode-dispatch — MULTIPLE frames may be in flight (one per free qr slot),
  // keeping the 4-way decode pool fed instead of serializing the whole
  // pipeline through one extraction; `yFallbackRef` switches back to the
  // legacy main-thread extractor when the worker path is unsupported/failing.
  const yWorkersRef = useRef<Worker[]>([])
  const yFallbackRef = useRef<boolean>(false)
  const yFailStreakRef = useRef<number>(0)
  /** Slots with an extraction in flight. A slot's busy flag already bounds
   *  the set at the pool size; entries are ownership tokens — only the
   *  matching slot's reply (or the fatal-error handler) may remove one. */
  const yInFlightSlotsRef = useRef<Set<number>>(new Set())
  // Chromium VideoFrame.copyTo fast-path health: a broken engine must not
  // tax every frame — disable it after a short failure streak.
  const fastYDisabledRef = useRef<boolean>(typeof VideoFrame === "undefined")
  const fastYFailStreakRef = useRef<number>(0)
  // 60 s assemble watchdog timer handle (cleared on result/error/reset).
  const assembleWatchdogRef = useRef<number | null>(null)
  // Diagnostic drawer: bounded ring buffer (200 events, local-only) mirrored
  // into state for rendering.
  const diagLogRef = useRef<DiagnosticLog>(new DiagnosticLog(200))
  const [diagLogs, setDiagLogs] = useState<string[]>([])
  const [diagOpen, setDiagOpen] = useState(false)
  // Mount-time storage capability banner (no OPFS → 64 MiB memory ceiling).
  const [storageWarning, setStorageWarning] = useState<string | null>(null)

  // keep stageRef in sync so the rAF loop can read the latest stage.
  useEffect(() => {
    stageRef.current = stage
  }, [stage])

  // Mirror the source choice for async callbacks (start button etc.).
  const sourceRef = useRef<ScanSourceKind>(source)
  useEffect(() => {
    sourceRef.current = source
  }, [source])

  // Throttle capture-fps updates to the UI (every 500ms) while scanning.
  useEffect(() => {
    const id = setInterval(() => {
      setCaptureFps(captureFpsRef.current)
    }, 500)
    return () => clearInterval(id)
  }, [])

  // Mount-time storage capability check + best-effort persistent storage:
  //  - navigator.storage.persist() keeps OPFS partials from being evicted
  //    mid-transfer under storage pressure (best-effort; some policies deny);
  //  - without OPFS (or outside a secure context) large receives can only
  //    use the 64 MiB memory fallback — say so UP FRONT instead of failing
  //    deep inside the receive loop with an opaque quota error.
  useEffect(() => {
    try {
      const p = navigator.storage?.persist?.()
      if (p && typeof p.catch === "function") p.catch(() => undefined)
    } catch {
      /* best-effort */
    }
    let cancelled = false
    const secure = typeof window !== "undefined" ? window.isSecureContext : true
    const warnNoOpfs = () => {
      if (cancelled) return
      const isFile = typeof location !== "undefined" && location.protocol === "file:"
      setStorageWarning(
        "此处无法使用 OPFS，只能在当前页面接收最多 64 MiB，关闭页面会丢失进度。" +
          (isFile ? "大文件请在本机 localhost、HTTPS 或原生客户端接收。" : "大文件请通过本机 localhost 或 HTTPS 打开。")
      )
    }
    const hasApi =
      typeof navigator !== "undefined" &&
      !!navigator.storage &&
      typeof navigator.storage.getDirectory === "function"
    if (!secure || !hasApi) {
      warnNoOpfs()
    } else {
      navigator.storage
        .getDirectory()
        .catch(() => {
          warnNoOpfs()
        })
    }
    return () => {
      cancelled = true
    }
  }, [])

  /** Console trace + bounded diagnostic ring buffer for the drawer. */
  const dbg = useCallback((msg: string) => {
    console.log(msg)
    diagLogRef.current.push(msg)
    setDiagLogs(diagLogRef.current.toArray())
  }, [])

  const clearAssembleWatchdog = useCallback(() => {
    if (assembleWatchdogRef.current !== null) {
      window.clearTimeout(assembleWatchdogRef.current)
      assembleWatchdogRef.current = null
    }
  }, [])

  /** Stop camera + workers + rAF. */
  const teardown = useCallback(() => {
    scanningActiveRef.current = false
    ingestBacklog.reset()
    decoderBuffers.current = []
    framePendingRef.current = false
    if (assembleWatchdogRef.current !== null) {
      window.clearTimeout(assembleWatchdogRef.current)
      assembleWatchdogRef.current = null
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (rvfcRef.current !== null) {
      const video = videoRef.current as (HTMLVideoElement & {
        cancelVideoFrameCallback?: (handle: number) => void
      }) | null
      video?.cancelVideoFrameCallback?.(rvfcRef.current)
      rvfcRef.current = null
    }
    const stream = streamRef.current
    if (stream) {
      for (const t of stream.getTracks()) t.stop()
      streamRef.current = null
    }
    // Detach the stopped stream from the <video> element: retaining a dead
    // MediaStream keeps a frozen last frame on screen and pins the ended
    // track objects for the element's lifetime.
    if (videoRef.current) {
      const video = videoRef.current
      video.pause()
      video.srcObject = null
      video.removeAttribute("src")
      video.loop = false
      video.onended = null
      video.onerror = null
      video.playbackRate = 1
    }
    if (localUrl.current) URL.revokeObjectURL(localUrl.current)
    localUrl.current = ""
    const ov = overlayCanvasRef.current
    if (ov) {
      const octx = ov.getContext("2d")
      octx?.clearRect(0, 0, ov.width, ov.height)
    }
    pausedRef.current = false
    setPaused(false)
    setVideoRate(1)
    // Workers are NOT terminated here: the reset() restart path reuses them
    // across sessions. terminateWorkers() is the explicit kill-switch for
    // the non-destructive retry and failed-start paths.
  }, [])

  /**
   * Terminate every worker and clear the refs WITHOUT messaging the receive
   * worker. Unlike reset() this never sends { type: "reset" }, so the worker
   * never runs dropSession() and the OPFS `.partial` + `.ledger.jsonl`
   * resume checkpoint stays completely intact: terminating recvWorkerRef
   * releases its exclusive OPFS SyncAccessHandle, so the fresh worker spawned
   * on the next start can tryResume() and re-open the saved checkpoint.
   */
  const terminateWorkers = useCallback(() => {
    for (const w of qrWorkersRef.current) w?.terminate()
    qrWorkersRef.current = []
    adjustPool.current = null
    qrBusyRef.current = []
    recvWorkerRef.current?.terminate()
    recvWorkerRef.current = null
    for (const yw of yWorkersRef.current) yw.terminate()
    yWorkersRef.current = []
    yInFlightSlotsRef.current = new Set()
    yFallbackRef.current = false
    yFailStreakRef.current = 0
    ingestBacklog.reset()
    decoderBuffers.current = []
    workersReadyRef.current = false
  }, [])

  useEffect(() => {
    return () => {
      teardown()
      terminateWorkers()
    }
  }, [teardown, terminateWorkers])

  /** Attach a stream to the shared video element. */
  const attachStream = useCallback((stream: MediaStream) => {
    // Overlapping start attempts (a double-tap on 开始接收 races two
    // getUserMedia/getDisplayMedia prompts) each resolve with their own
    // MediaStream. Only the last one lands in the ref, and teardown() stops
    // only what the ref holds — so without this the earlier stream is
    // orphaned and the camera stays live for the page's lifetime.
    const previous = streamRef.current
    if (previous && previous !== stream) {
      for (const track of previous.getTracks()) track.stop()
    }
    streamRef.current = stream
    const video = videoRef.current
    if (video) {
      video.srcObject = stream
    }
  }, [])

  /** Start the camera stream and attach it to the video element. */
  const startCamera = useCallback(async (): Promise<boolean> => {
    setStage("camera")
    stageRef.current = "camera"
    setError(null)
    for (const track of streamRef.current?.getTracks() ?? []) track.stop()
    streamRef.current = null
    // Pre-flight: engines/platforms without getUserMedia (or with the API
    // stripped by policy) must not "fail" with an opaque TypeError from
    // deep inside the attempt loop.
    if (
      !window.isSecureContext ||
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      setError(
        cameraUnavailableReason(window.isSecureContext, false)
      )
      stageRef.current = "error"
      setStage("error")
      return false
    }
    try {
      const attempts: MediaStreamConstraints[] = [
        {
          video: {
            facingMode: "environment",
            width: { ideal: 1920 },
            height: { ideal: 1080 },
            frameRate: { ideal: 120 },
          },
          audio: false,
        },
        { video: { facingMode: "environment" }, audio: false },
        { video: true, audio: false },
      ]
      let stream: MediaStream | null = null
      let lastError: unknown = null
      for (const constraints of attempts) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraints)
          break
        } catch (e) {
          lastError = e
          // Permission/device-class errors are TERMINAL: relaxing the
          // constraints cannot fix them, and every further getUserMedia
          // call re-triggers the permission prompt — the user would see the
          // same request up to three times for one click. Only
          // constraint-class errors (e.g. OverconstrainedError) justify the
          // next attempt.
          if (isTerminalCameraError(e)) break
        }
      }
      if (!stream) throw lastError ?? new Error("没有可用摄像头")
      attachStream(stream)
      await videoRef.current?.play()
      // The camera track can end without throwing (unplugged device,
      // another app seizing it, OS privacy switch) — mirror the screen
      // capture's onended watch so a dead feed drops to an explicit error
      // state instead of scanning frozen frames forever.
      const track = stream.getVideoTracks()[0]
      if (track) {
        track.onended = () => {
          if (stageRef.current === "scanning" || stageRef.current === "camera") {
            teardown()
            setError(
              "摄像头连接已中断（设备被拔出或被其它程序抢占）。请重新连接摄像头后重试，或改用「屏幕捕获」。"
            )
            stageRef.current = "error"
            setStage("error")
          }
        }
      }
      return true
    } catch (e) {
      setError(describeCameraError(e, typeof window !== "undefined" ? window.isSecureContext : undefined))
      stageRef.current = "error"
      setStage("error")
      return false
    }
  }, [attachStream, teardown])

  /**
   * Start screen/tab/window capture (desktop browsers). The browser picker
   * must be triggered from a user gesture — the 开始接收 click qualifies.
   * Only the frame rate is pinned; the resolution follows the captured
   * surface's native size (desktop surfaces are ≥1080p, plenty for QR).
   * Cancelling the picker stays on the entry screen (not an error).
   */
  const startDisplay = useCallback(async (): Promise<boolean> => {
    setStage("camera")
    stageRef.current = "camera"
    setError(null)
    for (const track of streamRef.current?.getTracks() ?? []) track.stop()
    streamRef.current = null
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 120 } },
        audio: false,
      })
      attachStream(stream)
      await videoRef.current?.play()
      // The browser's own "stop sharing" bar ends the track without throwing;
      // watch for it and drop back to the source-select screen. Later stages
      // (recovering/done) no longer depend on the stream, so ignore it there.
      const track = stream.getVideoTracks()[0]
      if (track) {
        track.onended = () => {
          if (stageRef.current === "scanning" || stageRef.current === "camera") {
            teardown()
            setStage("camera")
            stageRef.current = "camera"
          }
        }
      }
      return true
    } catch (e) {
      if (e instanceof DOMException && e.name === "NotAllowedError") {
        // User dismissed the picker — quietly stay on the entry screen.
        return false
      }
      setError(
        `无法开始屏幕捕获：${e instanceof Error ? e.message : String(e)}。请使用支持屏幕共享的桌面浏览器（Chrome / Edge / Firefox）。`
      )
      stageRef.current = "error"
      setStage("error")
      return false
    }
  }, [attachStream, teardown])

  /** Start whichever source the user picked on the entry screen. */
  const startSelectedSource = useCallback(async (): Promise<boolean> => {
    return sourceRef.current === "display" ? startDisplay() : startCamera()
  }, [startDisplay, startCamera])

  /**
   * Merge a worker `status` message into the UI progress state. Computes the
   * sliding-window decode rate + wire throughput and the derived pct/statusText
   * exactly like Android ScanActivity.
   *
   * NOTE: this MUST be declared before `initWorkers`, which references it in
   * its useCallback deps (a `const` referenced in an earlier closure's deps
   * array is a TDZ error at render time).
   */
  const applyStatus = useCallback((d: Record<string, unknown>) => {
    const snap = d.snapshot as ProgressSnapshot | null
    const nowMs = (typeof d.nowMs === "number" ? d.nowMs : Date.now()) as number
    // Status arrives per ingest batch (tens per second); merging into React
    // state at that rate re-rendered the whole page continuously. 7 Hz is
    // plenty — completion bypasses so the final snapshot lands immediately.
    if (!d.complete && nowMs - lastStatusApplyTsRef.current < UI_COUNTER_INTERVAL_MS) return
    lastStatusApplyTsRef.current = nowMs
    setProgress((prev) => {
      const p: ProgressInfo = { ...prev }
      p.complete = !!d.complete
      p.framesDropped = framesDroppedRef.current
      p.framesSeen = framesDecodedRef.current
      if (snap) {
        p.storage = snap.storage
        p.durable = snap.durable
        p.receivedSymbols = snap.receivedSymbols
        p.totalSymbols = snap.totalSymbols
        p.decodedSymbols = snap.decodedSymbols
        p.usefulSymbols = snap.usefulSymbols
        p.decodedBlocks = snap.decodedBlocks
        p.firstMissing = snap.firstMissing
        p.totalBlocks = snap.totalBlocks
        p.decodedFraction = snap.decodedFraction
        p.metaConfirmed = snap.metaConfirmed
        p.symbolSize = snap.symbolSize
        p.legacyPeerFrames = snap.legacyPeerFrames || 0
        if (snap.fileName) {
          p.fileName = snap.fileName
          activeNameRef.current = snap.fileName
        }
        const rawSz = snap.fileSize ?? snap.totalRawSize
        if (rawSz && rawSz > 0) {
          p.fileSize = rawSz
          activeTotalSizeRef.current = rawSz
        }
        if (snap.transferIdHex) {
          activeTransferIdRef.current = snap.transferIdHex
        }
        if (snap.entryCount) {
          activeEntryCountRef.current = snap.entryCount
        }
        if (snap.chunkCount) {
          activeChunkCountRef.current = snap.chunkCount
        }
      }

      // Sliding-window rates (matches Android: prune stale samples, derive
      // Δcount/Δt with a min-dt guard). decodePerSec uses decoded QR symbols
      // (decodedCodesRef), NOT RaptorQ decoded_symbols — those jump whole blocks
      // and sit at 0 most of the time, exactly why Android uses decodedCount().
      const receivedNow = p.receivedSymbols
      const decodedNow = decodedCodesRef.current
      const framesNow = framesDecodedRef.current
      const symbolSize = Math.max(1, p.symbolSize)
      if (p.complete) {
        p.decodePerSec = 0
        p.recentWireBps = 0
        p.avgCodesPerFrame = 0
        rateSamplesRef.current = []
      } else if (receivedNow > 0 || decodedNow > 0) {
        const samples = rateSamplesRef.current
        samples.push({ tMs: nowMs, decoded: decodedNow, receivedSymbols: receivedNow, frames: framesNow })
        while (samples.length > 1 && nowMs - samples[0].tMs > RATE_WINDOW_MS) {
          samples.shift()
        }
        if (samples.length >= 2) {
          const oldest = samples[0]
          const newest = samples[samples.length - 1]
          const dt = newest.tMs - oldest.tMs
          if (dt >= RATE_MIN_DT_MS) {
            p.decodePerSec = Math.max(
              0,
              Math.floor(((newest.decoded - oldest.decoded) * 1000) / dt)
            )
            const dSym = Math.max(0, newest.receivedSymbols - oldest.receivedSymbols)
            p.recentWireBps = Math.max(0, Math.floor((dSym * symbolSize * 1000) / dt))
            // Avg decoded codes per frame over the SAME 3s window (Δcodes/Δframes),
            // so it reflects the recent per-frame rate, not the whole session.
            const dFrames = newest.frames - oldest.frames
            p.avgCodesPerFrame = dFrames > 0
              ? Math.max(0, (newest.decoded - oldest.decoded) / dFrames)
              : 0
          }
        } else {
          // Window collapsed after a stall — don't show a stale rate.
          p.decodePerSec = 0
          p.recentWireBps = 0
          p.avgCodesPerFrame = 0
        }
      }

      // Transfer timer starts on first confirmed total.
      if (p.totalSymbols > 0 && transferStartMsRef.current === 0) {
        transferStartMsRef.current = nowMs
      }
      p.transferElapsedMs =
        transferStartMsRef.current > 0 ? nowMs - transferStartMsRef.current : 0

      // Derived progress bar + status text.
      p.progressPct = computePct(
        p.complete,
        p.metaConfirmed,
        p.totalSymbols,
        p.metaConfirmed ? p.usefulSymbols : p.receivedSymbols
      )
      p.statusText = computeStatusText(
        p.complete,
        p.metaConfirmed,
        p.totalSymbols,
        p.metaConfirmed ? Math.min(p.usefulSymbols, p.totalSymbols) : p.receivedSymbols,
        p.decodedBlocks,
        p.progressPct,
        p.legacyPeerFrames
      )
      const elapsedForHint = p.transferElapsedMs > 0
        ? p.transferElapsedMs
        : scanStartMsRef.current > 0
          ? Math.max(0, Date.now() - scanStartMsRef.current)
          : 0
      p.hint = !p.complete ? receiveHint(
        p.storage, p.totalBlocks, elapsedForHint, p.decodePerSec,
        p.recentWireBps / symbolSize, p.framesDropped / Math.max(1, p.framesSeen + p.framesDropped),
        sourceRef.current === "video" ? 0 : captureFpsRef.current
      ) : ""
      return p
    })
  }, [])

  /** Initialize both workers and wire up their message handlers. */
  const initWorkers = useCallback(async (): Promise<boolean> => {
    // Re-init (e.g. "再接收一次") must terminate the previous pool + receive
    // worker, or every retry leaks N qr workers (zxing WASM) + a receive worker.
    workersReadyRef.current = false
    for (const w of qrWorkersRef.current) w?.terminate()
    qrWorkersRef.current = []
    adjustPool.current = null
    qrBusyRef.current = []
    recvWorkerRef.current?.terminate()
    for (const yw of yWorkersRef.current) yw.terminate()
    yWorkersRef.current = []
    yInFlightSlotsRef.current = new Set()
    yFallbackRef.current = false
    yFailStreakRef.current = 0
    ingestBacklog.reset()
    decoderBuffers.current = []
    fastYDisabledRef.current = typeof VideoFrame === "undefined"
    fastYFailStreakRef.current = 0

    // Init-phase fail-fast: a worker SCRIPT load failure (404 / CSP / parse
    // error / WASM eval refusal) fires the Worker "error" EVENT, not a
    // message. Waiting for the cold-start timeout to surface a bare
    // "超时" line hides the real reason (issue #15); reject the barrier the
    // moment any of the three worker kinds reports one. The no-op catch
    // marks the promise handled so an error arriving AFTER init settled can
    // never become an unhandled rejection.
    let initSettled = false
    let reportInitFail: ((message: string) => void) | null = null
    const initFail = new Promise<never>((_, reject) => {
      reportInitFail = (message: string) => reject(new Error(message))
    })
    initFail.catch(() => {})
    const failInit = (message: string): void => {
      if (!initSettled) reportInitFail?.(message)
    }

    // Y-plane extraction worker (OffscreenCanvas): keeps the ~8 MB readback +
    // 2M-pixel RGBA→Y loop off the main thread. Replies are forwarded straight
    // into the reserved qr-pool slot; unsupported engines (or repeated
    // failures) fall back to the legacy main-thread extractor in captureLoop.
    const ySupported =
      typeof createImageBitmap === "function" &&
      typeof OffscreenCanvas !== "undefined"
    if (ySupported) {
      const yPoolCount = Math.min(4, Math.max(1, Math.ceil(QR_WORKER_POOL / 2)))
      const isPoolBacklogged = () => {
        const busy = qrBusyRef.current
        let active = 0
        for (let b = 0; b < busy.length; b++) if (busy[b]) active++
        return active >= Math.max(2, qrWorkersRef.current.length - 1)
      }
      for (let yi = 0; yi < yPoolCount; yi++) {
        const yworker = createYPlaneWorker()
        yWorkersRef.current.push(yworker)
        yworker.addEventListener("message", (e: MessageEvent) => {
          const d = e.data
          if (!d || (d.type !== "yplane" && d.type !== "yerror")) return
          if (
            !yWorkersRef.current.includes(yworker) ||
            typeof d.jobId !== "number" ||
            d.jobId !== jobIdRef.current ||
            typeof d.qrSlot !== "number" ||
            !yInFlightSlotsRef.current.has(d.qrSlot)
          ) return
          yInFlightSlotsRef.current.delete(d.qrSlot)
          if (d.type === "yerror") {
            qrBusyRef.current[d.qrSlot] = false
            framesDroppedRef.current += 1
            if (++yFailStreakRef.current >= 10) {
              yFallbackRef.current = true
              dbg("[yplane] extraction keeps failing — falling back to main-thread path")
            }
            return
          }
          if (!scanningActiveRef.current || stageRef.current !== "scanning") {
            qrBusyRef.current[d.qrSlot] = false
            return
          }
          const qr = qrWorkersRef.current[d.qrSlot]
          if (!qr) {
            qrBusyRef.current[d.qrSlot] = false
            return
          }
          yFailStreakRef.current = 0
          const shared = sharedHintsRef.current
          const needsHints = shared && (workerHintVersionRef.current[d.qrSlot] ?? 0) !== shared.version
          if (needsHints) workerHintVersionRef.current[d.qrSlot] = shared.version
          qr.postMessage(
            {
              type: "decode",
              width: d.width,
              height: d.height,
              format: "Y",
              yPlane: d.yPlane,
              jobId: jobIdRef.current,
              isCropped: d.isCropped === true,
              backlogged: isPoolBacklogged(),
              sharedHints: needsHints ? shared.hints : undefined,
            },
            [d.yPlane.buffer]
          )
        })
        yworker.addEventListener("error", (ev: ErrorEvent) => {
          if (!yWorkersRef.current.includes(yworker)) return
          if (!initSettled) {
            failInit(`Y 平面提取 worker 加载失败：${ev.message || "未知错误"}`)
            return
          }
          yWorkersRef.current = yWorkersRef.current.filter((w) => w !== yworker)
          yworker.terminate()
          if (yWorkersRef.current.length === 0) {
            dbg(`[yplane] WORKER ERROR: ${ev.message || ""} — falling back to main-thread extraction`)
            yFallbackRef.current = true
            for (const slot of yInFlightSlotsRef.current) {
              qrBusyRef.current[slot] = false
            }
            yInFlightSlotsRef.current = new Set()
          }
        })
        yworker.addEventListener("messageerror", (ev) => {
          if (!yWorkersRef.current.includes(yworker)) return
          dbg(`[yplane] MESSAGE ERROR: ${String(ev.data || "")}`)
          for (const slot of yInFlightSlotsRef.current) {
            qrBusyRef.current[slot] = false
          }
          yInFlightSlotsRef.current = new Set()
        })
      }
    } else {
      dbg("[yplane] OffscreenCanvas/ImageBitmap unavailable — main-thread extraction")
    }

    // Receive worker (single; ingest stays serialized).
    const recv = createReceiveWorker()
    recvWorkerRef.current = recv
    let receiveWorkerFailed = false
    const failReceivePipeline = (message: string): void => {
      if (recvWorkerRef.current !== recv || receiveWorkerFailed) return
      receiveWorkerFailed = true
      dbg(`[recv] FATAL: ${message}`)
      scanningActiveRef.current = false
      assemblingRef.current = false
      setError(message)
      stageRef.current = "error"
      setStage("error")
      teardown()
      terminateWorkers()
    }

    const recvReady = new Promise<void>((resolve, reject) => {
      const h = (e: MessageEvent) => {
        if (e.data?.type === "ready" || e.data?.type === "init_ok") {
          recv.removeEventListener("message", h)
          resolve()
        } else if (e.data?.type === "error") {
          recv.removeEventListener("message", h)
          reject(new Error(e.data?.message || "receive worker 初始化失败"))
        }
      }
      recv.addEventListener("message", h)
      // A module-level load failure (404 / CSP / parse error) fires the
      // Worker "error" EVENT, not a message — without this the barrier below
      // would hang forever on a stage that never reports anything.
      const onFatal = (ev: ErrorEvent) => {
        recv.removeEventListener("message", h)
        reject(new Error(`receive worker 加载失败: ${ev.message || "未知错误"}`))
      }
      recv.addEventListener("error", onFatal)
    })
    // QR decode worker pool: N independent zxing workers → parallel frame decode.
    //
    // Each slot is created & wired by `spawnQrWorker(i)`. On a worker-level
    // "error" event (abnormal termination: uncaught exception, OOM,
    // module-load failure) the dead worker is **replaced** with a
    // fresh one and re-initialized — merely clearing the busy flag would let
    // captureLoop redispatch a frame to a dead worker that never replies,
    // permanently wedging that slot; repeated crashes would then shrink the
    // effective pool to 0 and capture stalls. Replacing keeps the pool at full
    // size and degrades only the few frames lost around each crash.
    const qrWorkers = qrWorkersRef.current
    const qrAbandoned: boolean[] = []
    const demand = new DecodeDemand()
    const sendBatch = (frames: Uint8Array[]) => {
      recv.postMessage(
        { type: "ingest", frames, jobId: jobIdRef.current },
        frames.map(p => p.buffer as ArrayBuffer)
      )
    }
    let resolveFirstQrReady: () => void = () => undefined
    const firstQrReady = new Promise<void>((resolve) => {
      resolveFirstQrReady = resolve
    })
    // Consecutive fatal failures per slot without an intervening "ready".
    // If the worker script/wasm can't load at all, every replacement dies
    // instantly — without a cap that becomes an infinite respawn loop.
    const qrSpawnFails: number[] = new Array(QR_WORKER_POOL).fill(0)
    const spawnQrWorker = (i: number): void => {
      const qr = createQrWorker()
      qrWorkers[i] = qr
      qrAbandoned[i] = false
      // Held busy until this worker reports ready, so captureLoop never
      // dispatches a frame to a not-yet-initialized (replacement) worker.
      qrBusyRef.current[i] = true

      qr.addEventListener("message", (e: MessageEvent) => {
        const d = e.data
        if (!d || qrWorkersRef.current[i] !== qr) return
        // A terminated worker can have a reply queued while a reset creates a
        // replacement in the same slot. Never let that stale reply clear the
        // new worker's busy flag or forward old symbols into the new session.
        if (typeof d.jobId === "number" && d.jobId !== jobIdRef.current) return
        if (d.type === "ready") {
          qrBusyRef.current[i] = false
          qrSpawnFails[i] = 0
          qrAbandoned[i] = false
          resolveFirstQrReady()
          dbg(`[qr#${i}] READY ✓`)
          return
        }
        if (d.type === "decoded") {
          qrBusyRef.current[i] = false
          if (!scanningActiveRef.current || stageRef.current !== "scanning") return
          if (d.copyFailed) {
            // The browser may expose VideoFrame yet reject a WASM destination.
            fastYDisabledRef.current = true
            framesDroppedRef.current++
          } else if (d.direct) {
            fastYFailStreakRef.current = 0
          }
          if (d.recycled instanceof ArrayBuffer) decoderBuffers.current[i] = d.recycled
          if (d.needFullFrame) {
            // Force the very next capture tick to read back an uncropped full frame.
            yCropFrameSeqRef.current = 19
          }
          if (!d.isCropped && Array.isArray(d.tracked)) {
            if (d.tracked.length >= 4 && d.tracked.length % 4 === 0) {
              const cur = sharedHintsRef.current
              if (!cur || d.tracked.length >= cur.hints.length || d.fullScan === true) {
                const nextVer = (cur?.version ?? 0) + 1
                sharedHintsRef.current = { version: nextVer, hints: d.tracked as number[] }
                workerHintVersionRef.current[i] = nextVer
              }
            }
            const ov = overlayCanvasRef.current
            const vid = videoRef.current
            if (ov && vid && vid.videoWidth > 0 && vid.videoHeight > 0) {
              const cw = ov.clientWidth
              const ch = ov.clientHeight
              if (cw > 0 && ch > 0) {
                if (ov.width !== cw || ov.height !== ch) {
                  ov.width = cw
                  ov.height = ch
                }
                const octx = ov.getContext("2d")
                if (octx) {
                  octx.clearRect(0, 0, cw, ch)
                  const boxes = d.tracked as number[]
                  if (boxes.length >= 4) {
                    const isContain = sourceRef.current !== "camera"
                    const scale = isContain
                      ? Math.min(cw / vid.videoWidth, ch / vid.videoHeight)
                      : Math.max(cw / vid.videoWidth, ch / vid.videoHeight)
                    const ox = (cw - vid.videoWidth * scale) / 2
                    const oy = (ch - vid.videoHeight * scale) / 2
                    octx.strokeStyle = "#22c55e"
                    octx.lineWidth = 2
                    for (let k = 0; k + 3 < boxes.length; k += 4) {
                      const x = ox + boxes[k] * scale
                      const y = oy + boxes[k + 1] * scale
                      const bw = (boxes[k + 2] - boxes[k]) * scale
                      const bh = (boxes[k + 3] - boxes[k + 1]) * scale
                      octx.strokeRect(x, y, bw, bh)
                    }
                  }
                }
              }
            }
          }
          const n = Array.isArray(d.payloads) ? d.payloads.length : 0
          if (n > 0) {
            framesDecodedRef.current += 1
            decodedCodesRef.current += n
            // 采样日志：每 10 帧打一次，避免刷屏
            if (framesDecodedRef.current % 10 === 1) {
              dbg(`[qr#${i}] decoded #${framesDecodedRef.current}: ${n} payload(s)`)
            }
            if (!ingestBacklog.offer(d.payloads, sendBatch)) framesDroppedRef.current++
          }
        } else if (d.type === "error") {
          qrBusyRef.current[i] = false
          dbg(`[qr#${i}] decode error: ${d.message}`)
          // Init failures carry no job id. During startup fail fast with the real
          // reason (#15) instead of burning 4 respawns + a 30s timeout; at runtime
          // replace the unusable worker slot cleanly.
          if (d.jobId === undefined) {
            if (!initSettled) {
              failInit(d.message || "解码器初始化失败")
              return
            }
            onSlotDeath(d.message || "decoder init failed")
          }
        }
      })

      // Per-worker fatal error: replace the dead worker so the slot keeps
      // working. Guard against double-replacement (the same worker firing
      // "error" more than once) by checking it is still the live one.
      // If the crash happens before the initial init
      // barrier completes, the replacement's "ready" must still resolve the
      // barrier; if it happens at runtime, the resolver is already resolved and
      // re-resolving is a harmless no-op. More than 3 consecutive deaths
      // without a ready means the worker assets themselves are broken — stop
      // respawning (or the loop burns CPU forever) and fail the barrier.
      const onSlotDeath = (reason: string): void => {
        if (qrWorkersRef.current[i] !== qr) return
        qrSpawnFails[i] += 1
        qr.terminate()
        if (qrSpawnFails[i] > 3) {
          qrAbandoned[i] = true
          dbg(`[qr#${i}] giving up after ${qrSpawnFails[i]} consecutive failures (${reason})`)
          qrBusyRef.current[i] = true
          if (qrAbandoned.every(Boolean)) {
            failReceivePipeline("所有二维码解码 worker 均已停止，请刷新页面重试")
          }
          return
        }
        dbg(`[qr#${i}] replacing dead worker (${reason})...`)
        spawnQrWorker(i)
      }
      qr.addEventListener("error", (ev) => {
        dbg(`[qr#${i}] WORKER ERROR: ${ev.message || ""} @${ev.filename}:${ev.lineno}`)
        if (!initSettled) {
          // Load failure during init: fail fast with the real reason instead
          // of respawning into the same broken asset or burning the timer.
          failInit(`二维码解码 worker 加载失败：${ev.message || "未知错误"}`)
          return
        }
        onSlotDeath(ev.message || "worker error")
      })
      // A reply whose structured-clone deserialization failed never arrives:
      // leaving the slot busy wedges it forever (effective pool -1 per
      // occurrence), and the worker's state after the failed deserialization
      // is unknown — so recover exactly like the fatal "error" event:
      // terminate + replace (the replacement holds its slot busy until it
      // reports ready, so captureLoop never dispatches to it prematurely).
      qr.addEventListener("messageerror", (ev) => {
        dbg(`[qr#${i}] MESSAGE ERROR: ${String(ev.data || "")}`)
        onSlotDeath("message error")
      })
      // Kick off this worker's initialization. Sending here (rather than in the
      // caller) guarantees both the initial pool and error-path replacements
      // always get their init — forgetting it leaves the slot busy forever and
      // the init barrier times out.
      qr.postMessage({ type: "init" })
    }

    for (let k = 0; k < Math.min(8, QR_WORKER_POOL); k++) {
      spawnQrWorker(k)
    }
    adjustPool.current = (now) => {
      const busy = qrBusyRef.current
      const resize = demand.resize(now, busy, QR_WORKER_POOL)
      if (resize === 1) {
        const index = busy.length
        try {
          spawnQrWorker(index)
        } catch (error) {
          qrWorkers[index]?.terminate()
          qrWorkers.length = busy.length = qrAbandoned.length = index
          // Extra capacity is optional. The original lock remains usable.
          dbg(`[qr] could not add a decode slot: ${String(error)}`)
        }
      } else if (resize === -1) {
        qrWorkers.pop()?.terminate()
        busy.pop()
        qrAbandoned.pop()
        decoderBuffers.current.length = busy.length
      }
    }

    // 捕获 worker 级错误（脚本解析失败 / 未捕获异常 / message 反序列化失败）
    recv.addEventListener("error", (ev) => {
      failReceivePipeline(
        `接收 worker 异常退出：${ev.message || "未知错误"}，请重新开始接收`
      )
    })
    recv.addEventListener("messageerror", () => {
      failReceivePipeline("接收 worker 消息损坏，请重新开始接收")
    })

    // (The AF2 receive worker decompresses chunks inside the Rust WASM
    // instance — no zstd WASM preload message exists anymore.)
    jobIdRef.current += 1
    recv.postMessage({ type: "init", jobId: jobIdRef.current })
    // (Each qr worker's `init` was already sent by `spawnQrWorker`.)
    dbg(`[init] init sent to receive worker + ${qrWorkers.length} qr workers; waiting for ready...`)
    try {
      // A worker that never reports (hangs during wasm init) must not wedge
      // the stage at "scanning" with no capture loop and no error. 30 s
      // covers slow wasm/OPFS cold starts on low-end devices; the barrier
      // needs only the receive worker + the FIRST qr slot — the rest of the
      // pool completes in the background. Worker-level error events reject
      // via initFail long before this timer fires.
      let initTimerId: ReturnType<typeof setTimeout> | null = null
      const timeout = new Promise<never>((_, reject) => {
        initTimerId = setTimeout(
          () =>
            reject(
              new Error(
                "worker 初始化超时（30 秒）。排查建议：关闭 Edge「设置 → 隐私 → 增强安全性模式」；" +
                  "检查企业策略/安全软件是否禁用了 WASM 或 Blob Worker；改用最新版 Chrome / Edge；" +
                  "按 F12 打开控制台查看具体错误。"
              )
            ),
          30_000
        )
      })
      const recvLogged = recvReady.then(() => dbg("[init] receive worker READY ✓"))
      recvLogged.catch(() => {})
      const firstQrLogged = firstQrReady.then(() =>
        dbg("[init] first qr worker READY ✓ — 开始取帧，按需增加解码线程")
      )
      firstQrLogged.catch(() => {})
      try {
        await Promise.race([
          Promise.all([recvLogged, firstQrLogged]),
          initFail,
          timeout,
        ])
      } finally {
        if (initTimerId !== null) clearTimeout(initTimerId)
      }
      initSettled = true
    } catch (e) {
      initSettled = true
      dbg(`[init] FAILED: ${e instanceof Error ? e.message : String(e)}`)
      setError(
        `Worker 初始化失败：${e instanceof Error ? e.message : String(e)}。刷新重试；若反复出现请按 F12 查看控制台错误。`
      )
      setStage("error")
      stageRef.current = "error"
      return false
    }
    dbg(`[init] receive worker + ${qrWorkers.length} qr workers READY ✓`)
    // (Each qr worker's decoded/error forwarding + fatal-error replacement is
    // already wired inside `spawnQrWorker` above.)

    // Wire receive worker → UI (status / meta / result / error).
    recv.addEventListener("message", (e: MessageEvent) => {
      if (recvWorkerRef.current !== recv || receiveWorkerFailed) return
      const d = e.data
      if (!d) return
      if (d.jobId !== undefined && d.jobId !== jobIdRef.current) return // stale
      if (d.type === "ingest_ack") {
        ingestBacklog.acknowledge(sendBatch)
        return
      }
      if (d.type === "status") {
        if (d.complete && !assemblingRef.current) {
          assemblingRef.current = true
          ingestBacklog.reset()
          dbg("[recv] COMPLETE → assemble")
          stageRef.current = "recovering"
          setStage((s) => (s === "scanning" ? "recovering" : s))
          recv.postMessage({ type: "assemble", jobId: jobIdRef.current })
          // Watchdog: multi-GiB assemblies legitimately take a while (hash +
          // decompress + materialize), but past ~60 s the user deserves to
          // know it is still working instead of staring at a frozen bar.
          clearAssembleWatchdog()
          assembleWatchdogRef.current = window.setTimeout(() => {
            assembleWatchdogRef.current = null
            if (!assemblingRef.current || stageRef.current !== "recovering") return
            dbg("[assemble] watchdog: still assembling after 60s")
            setProgress((p) => ({
              ...p,
              statusText: "仍在校验/组装数据（大文件可能需要数分钟），请勿关闭页面…",
            }))
          }, 60_000)
        }
        if (activeTransferIdRef.current && d.snapshot?.durable &&
          (d.snapshot?.storage?.checkpoint_bytes || d.snapshot?.decodedBlocks)) {
          // Throttle: status arrives per ingest batch (tens per second) and
          // recordPartialTransfer does a full localStorage parse+stringify of
          // the whole history array each call — at batch rate that stalls the
          // frame loop once the history holds a large item.
          const now = Date.now()
          if (now - lastPartialRecordRef.current >= 1000) {
            lastPartialRecordRef.current = now
            recordPartialTransfer(
              activeTransferIdRef.current,
              activeNameRef.current,
              activeTotalSizeRef.current,
              activeEntryCountRef.current,
              Number(d.snapshot?.decodedBlocks) || 0,
              Number(d.snapshot?.totalBlocks) || activeChunkCountRef.current,
              activeEntryCountRef.current > 1 ? "bundle" : "file"
            )
          }
        }
        applyStatus(d as Record<string, unknown>)
      } else if (d.type === "meta") {
        const m = (d.meta || d) as {
          fileName?: string
          fileSize?: number
          originalSize?: number
          compressedSize?: number
          compressedSizeKnown?: boolean
          rootId?: string
          transferIdHex?: string
          totalRawSize?: number
          entryCount?: number
          chunkCount?: number
        } | null
        const sz = m?.totalRawSize ?? m?.fileSize ?? m?.originalSize
        const tid = m?.transferIdHex || ""
        const fn = m?.fileName
        if (fn) activeNameRef.current = fn
        if (sz) activeTotalSizeRef.current = sz
        if (m?.entryCount) activeEntryCountRef.current = m.entryCount
        if (m?.chunkCount) activeChunkCountRef.current = m.chunkCount
        if (tid) activeTransferIdRef.current = tid
        setProgress((p) => ({
          ...p,
          fileName: fn ?? p.fileName,
          fileSize: sz ?? p.fileSize,
          compressedSize: m?.compressedSize ?? p.compressedSize,
          compressedSizeKnown: m?.compressedSizeKnown ?? p.compressedSizeKnown,
        }))
      } else if (d.type === "warn") {
        dbg(`[recv] warn: ${d.message}`)
      } else if (d.type === "resupply") {
        // Assembly found only local spill corruption/missing chunks. The
        // worker kept the session + good OPFS chunks and invalidated the bad
        // indices, so resume scanning instead of entering the fatal error path
        // (whose Reset button intentionally destroys resume state).
        dbg(`[recv] resupply: ${d.message}`)
        clearAssembleWatchdog()
        assemblingRef.current = false
        stageRef.current = "scanning"
        setStage("scanning")
        setError(null)
        setProgress((p) => ({ ...p, statusText: d.message || "等待损坏分块重供…" }))
        // The existing capture loop may have returned while stage=recovering;
        // explicitly kick one new frame now that scanning is re-armed.
        scheduleNextFrame()
      } else if (d.type === "relock") {
        // The Rust receiver re-locked onto a different transfer: drop the
        // previous transfer's name/progress display until the new manifest
        // arrives (otherwise the UI keeps showing stale data with no hint).
        dbg("[recv] relocked to a new transfer")
        activeTransferIdRef.current = ""
        activeNameRef.current = ""
        activeTotalSizeRef.current = 0
        activeEntryCountRef.current = 1
        sharedHintsRef.current = null
        workerHintVersionRef.current = []
        setProgress((p) => ({
          ...initialProgress(),
          statusText: "检测到新传输，已切换…",
        }))
      } else if (d.type === "result") {
        dbg(`[recv] RESULT: ${d.recovered?.kind}`)
        const rec = d.recovered as Recovered
        const kind = rec?.kind || "file"
        const name =
          kind === "text"
            ? (rec as { name?: string }).name || "文字消息.txt"
            : kind === "file"
            ? (rec as { name: string }).name || activeNameRef.current || "received_file"
            : activeNameRef.current || "多文件传输包"
        setResult({
          recovered: rec,
          name,
        })
        // Result state now owns the Blob/text payload. Only after this point
        // may the worker delete its crash-resume journal and release (but not
        // unlink) the lazy OPFS backing.
        recv.postMessage({ type: "result_ack", jobId: jobIdRef.current })
        const tid = activeTransferIdRef.current
        const textContent = kind === "text" ? (rec as { text: string }).text : undefined
        recordCompletedTransfer(
          tid,
          name,
          activeTotalSizeRef.current,
          activeEntryCountRef.current,
          kind,
          textContent
        )
        assemblingRef.current = false
        stageRef.current = "done"
        clearAssembleWatchdog()
        setStage("done")
        teardown()
      } else if (d.type === "error") {
        const message = typeof d.message === "string" ? d.message : "接收失败"
        dbg(`[recv] error: ${message}`)
        clearAssembleWatchdog()
        assemblingRef.current = false
        stageRef.current = "error"
        setStage("error")
        teardown()
        if (message.includes("AF2_STORAGE_FATAL")) {
          // Storage fatalities are opaque without the origin's quota state —
          // append the live storage.estimate() when the engine exposes it.
          void (async () => {
            let hint = formatStorageFatalMessage(message)
            try {
              hint += formatStorageQuotaHint(await navigator.storage?.estimate?.())
            } catch {
              /* estimate is best-effort */
            }
            setError(hint)
          })()
        } else {
          setError(message)
        }
      }
    })
    workersReadyRef.current = true
    return true
  }, [teardown, terminateWorkers, dbg, applyStatus, clearAssembleWatchdog])

  /** The per-frame capture + decode loop (driven by requestVideoFrameCallback). */
  const captureLoop = useCallback(() => {
    framePendingRef.current = false
    if (!scanningActiveRef.current || pausedRef.current) return // a previous session's loop must die
    // Capture fps: count captureLoop runs in a 1s sliding window.
    const fpsNow = performance.now()
    const ft = frameTimesRef.current
    ft.push(fpsNow)
    while (ft.length > 0 && fpsNow - ft[0] > 1000) ft.shift()
    if (captureFpsRef.current !== ft.length) captureFpsRef.current = ft.length
    const video = videoRef.current
    const canvas = canvasRef.current
    const qrWorkers = qrWorkersRef.current
    if (!video || !canvas || qrWorkers.length === 0) return
    if (stageRef.current !== "scanning") return

    const srcW = video.videoWidth
    const srcH = video.videoHeight
    if (srcW === 0 || srcH === 0) {
      rafRef.current = requestAnimationFrame(captureLoop)
      return
    }
    // Pick the first free qr worker for parallel frame decode. If all are busy
    // (decoding previous frames), drop this frame (back-pressure) — the pool
    // keeps N frames in flight across cores, so this is far less lossy than a
    // single worker.
    if (ingestBacklog.full) {
      framesDroppedRef.current++
      scheduleNextFrame()
      return
    }
    adjustPool.current?.(fpsNow)
    const freeIdx = qrBusyRef.current.indexOf(false)
    if (freeIdx === -1) {
      framesDroppedRef.current += 1
      scheduleNextFrame()
      return
    }
    // Never downscale (keep QR cells large & crisp). DECODE_MAX_WIDTH is a
    // safety cap only for absurd cameras (>0 enables it); default 0 = native.
    const w = DECODE_MAX_WIDTH > 0 && DECODE_MAX_WIDTH < srcW
      ? Math.max(1, Math.round(srcW * (DECODE_MAX_WIDTH / srcW)))
      : srcW
    const h = w === srcW ? srcH : Math.max(1, Math.round(srcH * (w / srcW)))
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    // 首帧打一次日志，确认取帧尺寸正常（只打一次，避免静默扫描时刷屏）
    if (!firstFrameLoggedRef.current) {
      firstFrameLoggedRef.current = true
      dbg(
        `[capture] first frame: ${srcW}×${srcH} → decode ${w}×${h} ` +
          `(pool=${qrWorkers.length}, backend=fast Y)`
      )
    }
    const poolBacklogged = qrBusyRef.current.filter(Boolean).length >= Math.max(2, qrWorkers.length - 1)
    qrBusyRef.current[freeIdx] = true
    const reuse = decoderBuffers.current[freeIdx]
    decoderBuffers.current[freeIdx] = undefined
    const jobId = jobIdRef.current
    // The busy array this slot belongs to — a mid-flight reset swaps
    // qrBusyRef to a fresh array; releasing via the captured reference can
    // then only touch the (garbage) old one, never the new session's slots.
    const busyArr = qrBusyRef.current
    // 7 Hz is plenty for two integer counters; a setProgress per capture tick
    // (~30-60/s) re-rendered the whole page every frame and competed with the
    // capture/decode pipeline for main-thread time.
    const now = performance.now()
    if (now - lastFrameCountersTsRef.current >= UI_COUNTER_INTERVAL_MS) {
      lastFrameCountersTsRef.current = now
      const scanElapsed = scanStartMsRef.current > 0 ? Math.max(0, Date.now() - scanStartMsRef.current) : 0
      setProgress((p) => {
        const next: ProgressInfo = {
          ...p,
          framesSeen: framesDecodedRef.current,
          framesDropped: framesDroppedRef.current,
          captureFps: captureFpsRef.current,
          decodeWorkers: qrWorkersRef.current.length,
        }
        if (!p.complete && !p.totalSymbols && scanElapsed >= 3500) {
          next.hint = receiveHint(
            p.storage, p.totalBlocks, scanElapsed, p.decodePerSec,
            0, p.framesDropped / Math.max(1, next.framesSeen + next.framesDropped),
            sourceRef.current === "video" ? 0 : captureFpsRef.current
          )
        }
        return next
      })
    }

    // Transfer ownership to the idle worker. Its copyTo target is the FAST
    // input allocation itself. Never read pixels outside the visible image.
    if (!fastYDisabledRef.current && w === srcW && h === srcH) {
      let frame: VideoFrame | undefined
      try {
        frame = new VideoFrame(video)
        const visible = frame.visibleRect
        const fmt = frame.format
        if (visible?.width === w && visible.height === h &&
            (fmt === "I420" || fmt === "NV12" || fmt === "I420A" ||
             fmt === "RGBA" || fmt === "RGBX" || fmt === "BGRA" || fmt === "BGRX")) {
          const shared = sharedHintsRef.current
          const needsHints = shared && (workerHintVersionRef.current[freeIdx] ?? 0) !== shared.version
          if (needsHints) workerHintVersionRef.current[freeIdx] = shared.version
          qrWorkers[freeIdx].postMessage(
            {
              type: "decode",
              frame,
              width: w,
              height: h,
              jobId,
              backlogged: poolBacklogged,
              sharedHints: needsHints ? shared.hints : undefined,
            },
            [frame]
          )
          scheduleNextFrame()
          return
        }
      } catch {
        // Unsupported VideoFrame transfer. Decode this same frame below.
      } finally {
        frame?.close()
      }
      if (++fastYFailStreakRef.current >= 3) fastYDisabledRef.current = true
    }

    // FAST-only Y plane. Preferred path: snapshot the frame as an ImageBitmap
    // (the pixel copy happens off-thread) and hand it to the yplane worker —
    // the RGBA→Y conversion and its ~10 MB/frame allocations stay OFF the
    // main thread (they used to cause periodic GC hitches that stalled the
    // capture loop). Multiple frames may be in flight (one per reserved qr
    // slot), so extraction and the 4-way decode stay pipelined. Legacy
    // main-thread path remains the fallback.
    const yWorkers = yWorkersRef.current
    const yWorker = yWorkers.length > 0 ? yWorkers[freeIdx % yWorkers.length] : null
    if (yWorker && !yFallbackRef.current) {
      yInFlightSlotsRef.current.add(freeIdx)
      createImageBitmap(video)
        .then((bitmap) => {
          if (
            !scanningActiveRef.current ||
            stageRef.current !== "scanning" ||
            jobIdRef.current !== jobId ||
            !yWorkersRef.current.includes(yWorker)
          ) {
            bitmap.close()
            if (yWorkersRef.current.includes(yWorker)) {
              yInFlightSlotsRef.current.delete(freeIdx)
            }
            busyArr[freeIdx] = false
            return
          }
          const buffer = reuse?.byteLength === bitmap.width * bitmap.height ? reuse : undefined
          let crop: { x: number; y: number; w: number; h: number } | undefined
          const shared = sharedHintsRef.current
          const cropSeq = ++yCropFrameSeqRef.current
          // Periodically send an uncropped full frame so full-frame re-locks
          // always see the entire screen; otherwise crop RGBA readback to the
          // locked union bbox + 45% margin.
          if (shared && shared.hints.length >= 4 && cropSeq % 40 !== 0) {
            const hArr = shared.hints
            let minX = bitmap.width
            let minY = bitmap.height
            let maxX = 0
            let maxY = 0
            let maxSide = 0
            for (let k = 0; k < hArr.length; k += 4) {
              minX = Math.min(minX, hArr[k])
              minY = Math.min(minY, hArr[k + 1])
              maxX = Math.max(maxX, hArr[k + 2])
              maxY = Math.max(maxY, hArr[k + 3])
              maxSide = Math.max(maxSide, hArr[k + 2] - hArr[k], hArr[k + 3] - hArr[k + 1])
            }
            const pad = Math.ceil(maxSide * 0.45)
            const cx0 = Math.max(0, minX - pad)
            const cy0 = Math.max(0, minY - pad)
            const cx1 = Math.min(bitmap.width, maxX + pad)
            const cy1 = Math.min(bitmap.height, maxY + pad)
            if (cx1 > cx0 && cy1 > cy0) {
              crop = { x: cx0, y: cy0, w: cx1 - cx0, h: cy1 - cy0 }
            }
          }
          yWorker.postMessage(
            { type: "convert", bitmap, jobId, qrSlot: freeIdx, buffer, crop },
            buffer ? [bitmap, buffer] : [bitmap]
          )
        })
        .catch(() => {
          const ownsCurrentAttempt = yWorkersRef.current.includes(yWorker) && jobIdRef.current === jobId
          if (ownsCurrentAttempt) {
            yInFlightSlotsRef.current.delete(freeIdx)
            framesDroppedRef.current += 1
            if (++yFailStreakRef.current >= 10) {
              yFallbackRef.current = true
              dbg("[yplane] createImageBitmap keeps failing — main-thread path from now on")
            }
          }
          busyArr[freeIdx] = false
        })
      scheduleNextFrame()
      return
    }

    // Legacy synchronous main-thread extraction (unsupported engines or
    // worker failure fallback).
    const yPlane = extractYPlane(video, canvas, w, h, reuse)
    if (!yPlane) {
      // Extraction failed — drop this frame rather than misroute a decode.
      qrBusyRef.current[freeIdx] = false
      framesDroppedRef.current += 1
      scheduleNextFrame()
      return
    }
    qrWorkers[freeIdx].postMessage(
      {
        type: "decode",
        width: w,
        height: h,
        format: "Y",
        yPlane,
        jobId: jobIdRef.current,
        backlogged: poolBacklogged,
      },
      [yPlane.buffer]
    )
    // Each worker's decoded handler (wired in initWorkers) marks it free again
    // and forwards payloads to the receive worker; frame counters refresh on
    // the throttled tick at the top of this loop.
    scheduleNextFrame()
  }, [])

  /** Schedule the next capture via rVFC if available, else rAF. */
  const scheduleNextFrame = useCallback(() => {
    // One in-flight callback at a time: resupply re-arms scanning while the
    // previous chain's last callback may still be pending — scheduling again
    // would run two concurrent capture loops (double decode per frame).
    if (framePendingRef.current) return
    framePendingRef.current = true
    const video = videoRef.current
    if (!video) {
      rafRef.current = requestAnimationFrame(captureLoop)
      return
    }
    // requestVideoFrameCallback fires on actual decoded video frames (best for
    // video). Fall back to rAF where unsupported (older Safari).
    const rvfc = (
      video as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number
      }
    ).requestVideoFrameCallback
    if (typeof rvfc === "function") {
      rvfcRef.current = rvfc.call(video, () => captureLoop())
    } else {
      rafRef.current = requestAnimationFrame(captureLoop)
    }
  }, [captureLoop])

  /** Start scanning: init workers, begin capture loop. */
  const startScanning = useCallback(async () => {
    // An unexpected throw anywhere in the startup chain would otherwise
    // become an unhandled rejection with the UI stuck on a "scanning" stage
    // that never actually starts.
    try {
      stageRef.current = "scanning"
      setStage("scanning")
      setError(null)
      scanningActiveRef.current = true
      framesDecodedRef.current = 0
      framesDroppedRef.current = 0
      decodedCodesRef.current = 0
      rateSamplesRef.current = []
      transferStartMsRef.current = 0
      scanStartMsRef.current = Date.now()
      firstFrameLoggedRef.current = false
      sharedHintsRef.current = null
      workerHintVersionRef.current = []
      yCropFrameSeqRef.current = 0
      setProgress(initialProgress())
      assemblingRef.current = false
      const initialized = await initWorkers()
      if (!initialized) {
        // initWorkers already surfaced its error message + the error stage;
        // stop the camera and kill any workers the failed attempt spawned so
        // no track/worker leaks into the retry.
        scanningActiveRef.current = false
        try {
          teardown()
          terminateWorkers()
        } catch {
          /* best-effort cleanup */
        }
        return false
      }
      // Begin the capture loop on the next frame.
      scheduleNextFrame()
      return true
    } catch (e) {
      dbg(`[startScanning] unexpected error: ${e instanceof Error ? e.message : String(e)}`)
      scanningActiveRef.current = false
      // Surface the error UI before cleanup so a cleanup throw can never wedge
      // the page on "scanning" with a dead preview.
      setError(`启动接收失败：${e instanceof Error ? e.message : String(e)}`)
      stageRef.current = "error"
      setStage("error")
      try {
        teardown()
        terminateWorkers()
      } catch {
        /* best-effort cleanup */
      }
      return false
    }
  }, [initWorkers, scheduleNextFrame, dbg, teardown, terminateWorkers])

  /** Reset to scan again (new session; explicitly discards active checkpoint). */
  const reset = useCallback(() => {
    teardown()
    clearAssembleWatchdog()
    assemblingRef.current = false
    jobIdRef.current += 1
    const abandonedTid = activeTransferIdRef.current
    if (recvWorkerRef.current) {
      recvWorkerRef.current.postMessage({ type: "reset", jobId: jobIdRef.current })
    } else if (abandonedTid) {
      // Receive worker was already terminated/crashed (its exclusive OPFS
      // SyncAccessHandle is already released): remove the checkpoint directly
      // from OPFS so "放弃断点并重新开始" never silently leaves a ghost ledger.
      void (async () => {
        try {
          const dir = await navigator.storage?.getDirectory?.()
          if (!dir) return
          for (const sfx of [".ledger.jsonl", ".partial", ".released", ".afq"]) {
            try {
              await dir.removeEntry(`af2-${abandonedTid}${sfx}`)
            } catch {
              /* absent */
            }
          }
        } catch {
          /* OPFS unavailable (e.g. file:// opaque origin) */
        }
      })()
    }
    rateSamplesRef.current = []
    transferStartMsRef.current = 0
    activeTransferIdRef.current = ""
    activeNameRef.current = ""
    activeTotalSizeRef.current = 0
    activeEntryCountRef.current = 1
    activeChunkCountRef.current = 1
    lastPartialRecordRef.current = 0
    setResult(null)
    setError(null)
    stageRef.current = "camera"
    setStage("camera")
  }, [teardown, clearAssembleWatchdog])

  /**
   * Non-destructive retry from the error screen (e.g. camera unplugged
   * mid-transfer after chunks spilled to OPFS). Tears down media and
   * terminates the workers but deliberately does NOT send { type: "reset" }
   * to the receive worker, so the OPFS `.partial` + `.ledger.jsonl`
   * checkpoint survives: clicking 开始接收 afterwards spawns a fresh worker
   * whose tryResume() re-opens the saved checkpoint instead of discarding
   * it. Explicit abandonment stays on reset().
   */
  const retryPreservingResume = useCallback(() => {
    teardown()
    terminateWorkers()
    clearAssembleWatchdog()
    assemblingRef.current = false
    // Invalidate any reply still queued from the terminated workers.
    jobIdRef.current += 1
    rateSamplesRef.current = []
    transferStartMsRef.current = 0
    framesDecodedRef.current = 0
    framesDroppedRef.current = 0
    decodedCodesRef.current = 0
    setProgress(initialProgress())
    setError(null)
    activeTransferIdRef.current = ""
    activeNameRef.current = ""
    activeTotalSizeRef.current = 0
    activeEntryCountRef.current = 1
    activeChunkCountRef.current = 1
    lastPartialRecordRef.current = 0
    stageRef.current = "camera"
    setStage("camera")
  }, [teardown, terminateWorkers, clearAssembleWatchdog])

  // A video input is a user-selected local Blob. It never requests camera
  // permission and can be decoded on non-secure origins. Replay slower to
  // uncover frames aliased to display refresh on a previous pass.
  const scanVideo = async (file: File) => {
    if (startingRef.current) return
    startingRef.current = true
    try {
      if (!(await startScanning())) return
      const video = videoRef.current
      if (!video || stageRef.current !== "scanning") return
      const url = URL.createObjectURL(file)
      localUrl.current = url
      const fail = () => {
        if (localUrl.current !== url) return
        teardown()
        stageRef.current = "error"
        setError("无法读取录像，请选择浏览器可播放的 MP4 或 WebM 文件。")
        setStage("error")
      }
      video.onerror = fail
      video.onended = () => {
        if (localUrl.current !== url || stageRef.current !== "scanning") return
        if (video.playbackRate <= 0.25) {
          pausedRef.current = true
          setPaused(true)
          recvWorkerRef.current?.postMessage({ type: "flush", jobId: jobIdRef.current })
          return
        }
        video.currentTime = 0
        video.playbackRate *= 0.5
        setVideoRate(video.playbackRate)
        void video.play().catch(fail)
      }
      video.srcObject = null
      video.src = url
      await video.play().catch(fail)
    } finally {
      startingRef.current = false
    }
  }

  useEffect(() => {
    const flush = () => {
      if (stageRef.current === "scanning" && document.hidden) {
        recvWorkerRef.current?.postMessage({ type: "flush", jobId: jobIdRef.current })
      }
    }
    document.addEventListener("visibilitychange", flush)
    return () => document.removeEventListener("visibilitychange", flush)
  }, [])

  const togglePause = () => {
    const video = videoRef.current
    if (!video || !workersReadyRef.current) return
    const hold = !pausedRef.current
    pausedRef.current = hold
    setPaused(hold)
    for (const track of streamRef.current?.getVideoTracks() ?? []) track.enabled = !hold
    if (hold) {
      video.pause()
      recvWorkerRef.current?.postMessage({ type: "flush", jobId: jobIdRef.current })
    } else {
      rateSamplesRef.current = []
      frameTimesRef.current = []
      if (video.ended) video.currentTime = 0
      void video.play().then(scheduleNextFrame).catch(() => {
        pausedRef.current = true
        setPaused(true)
      })
    }
  }

  const saveAndReturn = async () => {
    const worker = recvWorkerRef.current
    if (!worker || saving) return
    if (!pausedRef.current) togglePause()
    setSaving(true)
    const jobId = jobIdRef.current
    await new Promise<void>((resolve) => {
      const finish = () => {
        worker.removeEventListener("message", done)
        window.clearTimeout(timeout)
        resolve()
      }
      const done = (event: MessageEvent) => {
        if (event.data?.type === "flushed" && event.data.jobId === jobId) finish()
      }
      const timeout = window.setTimeout(finish, 5000)
      worker.addEventListener("message", done)
      worker.postMessage({ type: "flush", jobId })
    })
    setSaving(false)
    if (worker === recvWorkerRef.current && stageRef.current === "scanning") retryPreservingResume()
  }

  return (
    <div className="app receive-page">
      <header className="app-header receive-header">
        <div className="app-logo">
          <img src={iconUrl} alt="AirFerry" />
        </div>
        <div className="app-title">
          <h1>AirFerry 接收端</h1>
        </div>
        <div className="header-right-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setHistoryOpen(true)}
            title="查看接收历史与断点任务"
            style={{ display: "flex", alignItems: "center", gap: "6px" }}
          >
            <HistoryIcon size={16} />
            <span>历史与断点</span>
          </button>
        </div>
      </header>

      <main className="app-main">
        {storageWarning && (
          <div className="error-banner" role="alert" style={{ marginBottom: 8 }}>
            {storageWarning}
          </div>
        )}
        {pageHidden && (stage === "scanning" || stage === "recovering") && (
          <div className="error-banner" role="status" style={{ marginBottom: 8 }}>
            页面已切换到后台：部分浏览器会节流后台标签页的摄像头与解码管线，传输可能显著变慢甚至中断。请回到本页面保持可见。
          </div>
        )}
        {unavailable && (
          <div className="receive-native-hint" role="note">
            <span className="hint-icon" aria-hidden="true">
              <WarningIcon size={16} />
            </span>
            <span>{unavailable}</span>
          </div>
        )}
        <div className="receive-stage">
          {(stage === "camera" || stage === "scanning" || stage === "recovering") && (
            <div className="camera-area">
              {/* Display capture previews with contain: cover would crop QR
                  codes living at the screen edges (frames are extracted at
                  native videoWidth/Height via canvas, so CSS never affects
                  decoding — this is preview-only). */}
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className={`camera-video${source !== "camera" ? " contain" : ""}`}
              />
              <canvas ref={canvasRef} style={{ display: "none" }} />
              <canvas
                ref={overlayCanvasRef}
                style={{
                  position: "absolute",
                  inset: 0,
                  width: "100%",
                  height: "100%",
                  pointerEvents: "none",
                }}
              />
              {stage === "camera" && (
                <div className="source-select">
                  <button
                    type="button"
                    className={`source-option${source === "camera" ? " selected" : ""}`}
                    disabled={!!unavailable}
                    onClick={() => setSource("camera")}
                  >
                    <span className="source-option-title">摄像头</span>
                    {unavailable && <span className="source-option-desc">此环境不支持实时采集</span>}
                  </button>
                  {displaySupported && window.isSecureContext && (
                    <button
                      type="button"
                      className={`source-option${source === "display" ? " selected" : ""}`}
                      onClick={() => setSource("display")}
                    >
                      <span className="source-option-title">屏幕捕获</span>
                    </button>
                  )}
                  <button type="button"
                    className={source === "video" ? "source-option selected" : "source-option"}
                    onClick={() => setSource("video")}>
                    <span className="source-option-title">本地录像</span>
                  </button>
                </div>
              )}
              {stage === "scanning" && (
                <div className="fps-badge">{paused ? "已暂停" : captureFps + " fps"}
                  {source === "video" && " · " + videoRate + "×"}</div>
              )}
            </div>
          )}

          {stage === "camera" && (
            <div className="receive-actions">
              <input ref={videoFileInput} type="file" hidden accept="video/*"
                onChange={e => { const f = e.target.files?.[0]; if (f) void scanVideo(f) }} />
              <input ref={recordInput} type="file" hidden accept="video/*" capture="environment"
                onChange={e => { const f = e.target.files?.[0]; if (f) void scanVideo(f) }} />
              <button
                onClick={async () => {
                  if (source === "video") { videoFileInput.current?.click(); return }
                  if (startingRef.current) return
                  startingRef.current = true
                  try {
                    if (await startSelectedSource()) await startScanning()
                  } finally {
                    startingRef.current = false
                  }
                }}
                className="btn primary"
              >
                {source === "video" ? "选择视频" : "开始接收"}
              </button>
              {source === "video" && navigator.maxTouchPoints > 0 && (
                <button type="button" className="btn secondary" onClick={() => recordInput.current?.click()}>
                  录制后导入
                </button>
              )}
            </div>
          )}

          {stage === "scanning" && (
            <div className="receive-actions">
              <button type="button" className="btn secondary" onClick={togglePause} disabled={saving}>
                {paused ? "继续接收" : "暂停"}
              </button>
              {progress.durable && (!!progress.storage?.checkpoint_bytes || progress.decodedBlocks > 0)
                ? <button type="button" className="btn secondary" onClick={saveAndReturn} disabled={saving}>
                    {saving ? "保存中…" : "保留断点并返回"}
                  </button>
                : <button type="button" className="btn secondary" onClick={reset}>停止接收</button>}
            </div>
          )}
          {(stage === "scanning" || stage === "recovering") && (
            <ScanProgress progress={progress} />
          )}

          {stage === "done" && result && (
            <ResultView result={result} onReset={reset} />
          )}

          {stage === "error" && (
            <div className="error-area">
              <p className="error-msg">
                <ErrorIcon size={16} />
                <span>{error}</span>
              </p>
              <button onClick={retryPreservingResume} className="btn primary">
                重试
              </button>
              {activeTransferIdRef.current !== "" && (
                <button
                  onClick={reset}
                  className="btn secondary"
                  style={{ marginTop: 8, width: "100%" }}
                  title="删除断点（OPFS .partial + 账本），从零开始接收"
                >
                  放弃断点并重新开始
                </button>
              )}
            </div>
          )}
        </div>
      </main>

      <div style={{ padding: "4px 16px 8px" }}>
        <button
          type="button"
          className="btn secondary btn-sm"
          onClick={() => setDiagOpen((o) => !o)}
          aria-expanded={diagOpen}
          title="最近 200 条关键事件（仅本地记录，零网络上传）"
        >
          {diagOpen ? "收起诊断日志" : "诊断日志"}
        </button>
        {diagOpen && (
          <div
            role="log"
            style={{
              marginTop: 8,
              maxHeight: 220,
              overflowY: "auto",
              background: "rgba(127,127,127,0.12)",
              borderRadius: 8,
              padding: 8,
              fontSize: 12,
              fontFamily: "monospace",
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
            }}
          >
            {diagLogs.length === 0
              ? "暂无事件（仅本地记录，零网络上传）"
              : diagLogs.join("\n")}
          </div>
        )}
      </div>

      <footer className="app-footer">
        <span className="app-footer-hint">AirFerry · 无网文件传输</span>
      </footer>

      <HistoryModal
        isOpen={historyOpen}
        onClose={() => setHistoryOpen(false)}
        protectedTransferId={
          (scanningActiveRef.current || stage === "recovering" || (stage === "done" && !!result))
            ? activeTransferIdRef.current
            : ""
        }
        getProtectedTransferIds={() => {
          const id = activeTransferIdRef.current
          const inUse =
            scanningActiveRef.current ||
            stageRef.current === "recovering" ||
            (stageRef.current === "done" && result !== null)
          return id && inUse ? [id] : []
        }}
      />
    </div>
  )
}



/**
 * The scan-time progress panel. Uses a horizontal bar (not a ring) so the
 * parameter card below stays visible while scanning — a ring crowds it out.
 */
function ScanProgress({
  progress,
}: {
  progress: ProgressInfo
}): React.ReactElement {
  // The total-symbol count is derived from RAW bytes, not a compressed
  // wire size. Reporting it twice was misleading for compressed transfers.
  const sizeStr = progress.fileSize > 0 ? formatSize(progress.fileSize) : ""
  const speedStr =
    progress.recentWireBps > 0 ? formatSize(progress.recentWireBps) + "/s" : ""
  const elapsedStr =
    progress.transferElapsedMs > 0
      ? formatDuration(progress.transferElapsedMs)
      : ""
  const hasMeta = progress.metaConfirmed || progress.totalSymbols > 0

  return (
    <div className="progress-area">
      {/* Horizontal bar + big percentage (visible at a glance). */}
      <div className="progress-header">
        <div className="progress-track-lg">
          <div
            className="progress-bar"
            style={{ width: `${progress.progressPct}%` }}
          />
        </div>
        <div className="progress-pct-lg">{progress.progressPct}%</div>
      </div>

      <div className="scan-state" role="status">
        {progress.statusText}
        {!!progress.storage?.restored_symbols && " · 已恢复 " + progress.storage.restored_symbols + " 个符号"}
        {progress.hint && <div className="scan-advice">{progress.hint}</div>}
      </div>

      {/* Parameter card — always shown; values fill in as meta arrives. */}
      <div className="progress-card">
        {progress.fileName !== "" ? (
          <div className="progress-file-name">{progress.fileName}</div>
        ) : (
          <div className="progress-file-name progress-file-name-placeholder">
            等待识别传输码…
          </div>
        )}
        <div className="progress-row">
          <span className="progress-label">大小</span>
          <span className="progress-value">
            {sizeStr !== "" ? sizeStr : "—"}
          </span>
        </div>
        {progress.totalBlocks > 1 && (
          <div className="progress-row">
            <span className="progress-label">已收分块</span>
            <span className="progress-value">
              {progress.decodedBlocks} / {progress.totalBlocks}
              {progress.firstMissing >= 0 && ` · 首个缺块 ${progress.firstMissing + 1}`}
            </span>
          </div>
        )}
        <div className="progress-row">
          <span className="progress-label">有效进度估算</span>
          <span className="progress-value">
            {hasMeta
              ? `${Math.min(progress.usefulSymbols, progress.totalSymbols)} / ${progress.totalSymbols} 符号`
              : "—"}
          </span>
        </div>
        <div className="progress-row">
          <span className="progress-label">解码速率</span>
          <span className="progress-value">
            {progress.decodePerSec > 0 ? `${progress.decodePerSec} 符号/秒` : "—"}
          </span>
        </div>
        <div className="progress-row">
          <span className="progress-label">每帧码数</span>
          <span className="progress-value">
            {progress.avgCodesPerFrame > 0
              ? `${progress.avgCodesPerFrame.toFixed(1)} 码/帧`
              : "—"}
            {progress.captureFps > 0 && ` · 采集 ${progress.captureFps} fps`}
            {progress.decodeWorkers > 0 && ` · ${progress.decodeWorkers} 线程`}
            {progress.framesDropped > 0 && ` · 丢 ${progress.framesDropped}`}
          </span>
        </div>
        <div className="progress-row">
          <span className="progress-label">用时</span>
          <span className="progress-value">
            {elapsedStr !== ""
              ? speedStr !== ""
                ? `${elapsedStr} @ ${speedStr}`
                : elapsedStr
              : "—"}
          </span>
        </div>
      </div>
    </div>
  )
}

/** Render the recovered payload (text / file / bundle) with save/copy actions. */
function ResultView({
  result,
  onReset,
}: {
  result: ResultInfo
  onReset: () => void
}): React.ReactElement {
  const { recovered } = result
  return (
    <div className="result-area">
      <h2>
        <CheckCircleIcon size={20} /> 接收完成
      </h2>
      <p className="crc-status">
        {/* Every chunk and the manifest were BLAKE3-verified inside the Rust
            receiver before acceptance — that is the verification that ran on
            this path (there is no separate whole-stream CRC). */}
        <CheckIcon size={14} /> 分块完整性校验通过（BLAKE3）
      </p>
      {recovered.kind === "text" && (
        <TextView
          name={result.name}
          text={recovered.text}
          valid={recovered.validUtf8}
        />
      )}
      {recovered.kind === "file" && (
        <FileView
          name={result.name || "received_file"}
          data={recovered.data}
        />
      )}
      {recovered.kind === "bundle" && (
        <BundleView
          title={result.name}
          entries={recovered.entries}
        />
      )}
      <button onClick={onReset} className="btn primary">
        再接收一次
      </button>
    </div>
  )
}

function TextView({
  name,
  text,
  valid,
}: {
  name?: string
  text: string
  valid: boolean
}): React.ReactElement {
  const [copied, setCopied] = useState(false)
  const displayName = name || "文字消息.txt"
  const onCopy = () => {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch(() => {
        // Clipboard permission denied / document not focused — surface it on
        // the button instead of an unhandled rejection.
        setCopied(false)
        alert("复制失败：浏览器未授权剪贴板，请手动选择文本复制。")
      })
  }
  const onSave = () => {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = sanitizeDownloadName(displayName)
    a.click()
    // Firefox cancels the download if the URL is revoked synchronously.
    revokeDownloadUrlLater(url)
  }
  return (
    <div className="text-result">
      <div className="file-result-header" style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px", fontWeight: 600, fontSize: "14px" }}>
        <TextDocIcon size={16} />
        <span className="file-result-name">{displayName}</span>
      </div>
      {!valid && (
        <p className="warn">
          <WarningIcon size={14} /> 文本包含无效 UTF-8，已尽力解码
        </p>
      )}
      {text.length <= 2 * 1024 * 1024 ? (
        <pre className="text-content">{text}</pre>
      ) : (
        <p className="warn">文本过长（{text.length} 字符），未全文渲染</p>
      )}
      <div className="receive-actions">
        <button onClick={onCopy} className="btn">
          {copied ? "已复制" : "复制"}
        </button>
        <button onClick={onSave} className="btn">
          保存为 .txt
        </button>
      </div>
    </div>
  )
}

function FileView({
  name,
  data,
}: {
  name: string
  data: Blob
}): React.ReactElement {
  const onDownload = () => {
    void saveBlobToDisk(name, data)
  }
  const sizeKiB = (data.size / 1024).toFixed(1)
  return (
    <div className="file-result">
      <p>
        <FileIcon size={16} />
        <span className="file-result-name">
          {name}（{sizeKiB} KiB）
        </span>
      </p>
      <button onClick={onDownload} className="btn primary">
        下载
      </button>
    </div>
  )
}

function BundleView({
  title,
  entries,
}: {
  title?: string
  entries: { name: string; data: Blob }[]
}): React.ReactElement {
  const [zipError, setZipError] = useState("")
  const [zipping, setZipping] = useState(false)
  const onDownloadZip = async () => {
    if (zipping) return
    setZipError("")
    setZipping(true)
    let zipBlob: Blob
    try {
      zipBlob = await createZipBlob(entries)
    } catch (e) {
      // createZipBlob streams entry data (CRC pass) — an OPFS-backed entry
      // whose backing file disappeared rejects here. Surface it instead of
      // failing as an unhandled rejection with a silently dead button.
      setZipError(
        `打包失败：${e instanceof Error ? e.message : String(e)}。请尝试逐个下载，或重新接收后再下载。`
      )
      return
    } finally {
      setZipping(false)
    }
    const dateStr = new Date().toISOString().slice(0, 10)
    await saveBlobToDisk(`AirFerry-文件包-${dateStr}.zip`, zipBlob)
  }

  const onDownloadAll = () => {
    for (const e of entries) {
      const url = URL.createObjectURL(e.data)
      const a = document.createElement("a")
      a.href = url
      a.download = sanitizeDownloadName(e.name)
      a.click()
      revokeDownloadUrlLater(url)
    }
  }

  return (
    <div className="bundle-result">
      <div className="file-result-header" style={{ display: "flex", alignItems: "center", gap: "8px", fontWeight: 600, fontSize: "14px" }}>
        <PackageIcon size={16} />
        <span className="file-result-name">{title || `多文件传输包（${entries.length} 个文件）`}</span>
      </div>
      <ul className="bundle-list">
        {entries.map((e, i) => {
          const onDownload = () => {
            const url = URL.createObjectURL(e.data)
            const a = document.createElement("a")
            a.href = url
            a.download = sanitizeDownloadName(e.name)
            a.click()
            revokeDownloadUrlLater(url)
          }
          return (
            <li key={i}>
              <span>
                {e.name}（{(e.data.size / 1024).toFixed(1)} KiB）
              </span>
              <button onClick={onDownload} className="btn btn-sm">
                下载
              </button>
            </li>
          )
        })}
      </ul>
      <div className="bundle-actions" style={{ display: "flex", gap: "10px", marginTop: "6px" }}>
        <button onClick={onDownloadZip} disabled={zipping} className="btn primary" style={{ flex: 2 }}>
          {zipping ? "打包中…" : "打包下载 (.zip)"}
        </button>
        <button onClick={onDownloadAll} className="btn" style={{ flex: 1 }}>
          逐个下载
        </button>
      </div>
      {zipError ? (
        <p className="bundle-zip-error" style={{ color: "#d33", fontSize: "12px", marginTop: "6px" }}>
          {zipError}
        </p>
      ) : null}
    </div>
  )
}

export default ReceivePage
