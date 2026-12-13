/**
 * AirFerry options / sender page (AF2 protocol).
 *
 * Route: select (with settings modal/page) → play → stats.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import {
  type CompressPhase,
  type Page,
  type PendingItem,
  type TransferConfig,
  type PlaybackStart,
  recommendedChunkBytes,
  loadConfig,
  saveConfig,
} from "@/types"
import { FileSelectPage } from "@/pages/FileSelectPage"
import { SettingsPage } from "@/pages/SettingsPage"
import { PlayPage } from "@/pages/PlayPage"
import { StatsPage } from "@/pages/StatsPage"
import {
  deleteCachedManifest,
  getCachedManifest,
  putCachedManifest,
} from "@/lib/sender-cache"
import { createQrPlayback, type QrPlayback } from "@/lib/qr-playback"
import { SettingsIcon } from "@/components/icons"
import type { PreparedEntry } from "@/workers/compress.worker"
import { itemsToFiles } from "@/lib/sender-path"
import { createPrepareProgressGate, type PrepareProgress } from "@/lib/prepare-progress"
import "@/assets/app.css"

const iconUrl = new URL("../assets/icon.png", import.meta.url).href

function createCompressWorker(): Worker {
  const g = globalThis as {
    __WORKER_CODE__?: string
    __AIRFERRY_STANDALONE__?: boolean
    __WASM_TRANSFER_ENGINE__?: string
  }
  if (typeof g !== "undefined" && g.__WORKER_CODE__) {
    // Standalone (file://) mode: the worker is a CLASSIC Blob worker, so it
    // cannot fetch a sibling .wasm. Prepend the gate flag and re-expose the
    // SAME base64 wasm constant the page already holds (the HTML carries it
    // exactly once), so the worker's ensureWasm() goes straight
    // base64 → init(buffer) with zero fetches.
    const parts: string[] = []
    if (g.__AIRFERRY_STANDALONE__) {
      parts.push("globalThis.__AIRFERRY_STANDALONE__=true;")
      if (g.__WASM_TRANSFER_ENGINE__) {
        parts.push(
          `globalThis.__WASM_TRANSFER_ENGINE__=${JSON.stringify(g.__WASM_TRANSFER_ENGINE__)};`
        )
      }
    }
    parts.push(g.__WORKER_CODE__)
    const blob = new Blob([parts.join("\n")], { type: "text/javascript" })
    const url = URL.createObjectURL(blob)
    try {
      return new Worker(url)
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  return new Worker(new URL("./workers/compress.worker.ts", import.meta.url), {
    type: "module",
  })
}

interface PreparedPayload {
  entries: PreparedEntry[]
  totalBytes: number
  cached: boolean
}

interface PrepareJob {
  id: number
  items: PendingItem[]
  config: TransferConfig
  start: PlaybackStart
  chunkRawSize: number
  bypassCache: boolean
  cachedManifestHex?: string
  prepared?: PreparedPayload
}

export interface AppState {
  page: Page
  /** Page the settings screen was opened from; closing settings returns here. */
  settingsFrom: Page | null
  items: PendingItem[]
  totalBytes: number
  playback: QrPlayback | null
  config: TransferConfig
  initializing: boolean
  compressPhase: CompressPhase | null
  prepareProgress: PrepareProgress | null
  error: string | null
}

export default function App() {
  useEffect(() => {
    document.title = "AirFerry · 无网文件传输"
  }, [])

  const [state, setState] = useState<AppState>({
    page: "select",
    settingsFrom: null,
    items: [],
    totalBytes: 0,
    playback: null,
    config: loadConfig(),
    initializing: false,
    compressPhase: null,
    prepareProgress: null,
    error: null,
  })

  const epoch = useRef(0)
  const jobRef = useRef<PrepareJob | null>(null)
  const workerRef = useRef<Worker | null>(null)
  const restartWorkerRef = useRef<() => void>(() => undefined)
  const stopWorkerRef = useRef<() => void>(() => undefined)
  const ownedPlayback = useRef<QrPlayback | null>(null)
  const lastStart = useRef<PlaybackStart>({ target: "universal", firstChunk: 0 })
  const progressGate = useRef(createPrepareProgressGate())

  const cancelPlayback = useCallback(() => {
    jobRef.current = null
    ownedPlayback.current?.dispose()
    ownedPlayback.current = null
  }, [])

  const beginPrepare = useCallback((
    items: PendingItem[],
    config: TransferConfig,
    start: PlaybackStart,
    bypassCache = false
  ) => {
    const worker = workerRef.current
    if (!worker) {
      setState((s) => ({
        ...s, initializing: false, compressPhase: null, prepareProgress: null,
        error: s.error ?? "文件处理线程尚未就绪，请重试",
      }))
      return
    }

    const rawTotal = items.reduce(
      (sum, item) => sum + (item.kind === "file"
        ? item.file.size : new TextEncoder().encode(item.content).length),
      0
    )
    const chunkRawSize = recommendedChunkBytes(rawTotal)
    const job: PrepareJob = { id: ++epoch.current, items, config, start, chunkRawSize, bypassCache }
    jobRef.current = job
    lastStart.current = start
    setState((s) => ({
      ...s,
      page: "select",
      playback: null,
      totalBytes: 0,
      initializing: false,
      compressPhase: "reading",
      prepareProgress: null,
      error: null,
    }))

    // Reuse the same codec policy during preparation and every later chunk read.
    const channelBps = Math.round(
      config.symbolSize * (config.fps || 60) * Math.max(1, config.multiQr || 1)
    )
    const forceFull = rawTotal <= chunkRawSize
    const encodeParams = { channelBps, forceFull, chunkRawSize, ...start }
    if (items.length === 1 && items[0].kind === "text") {
      worker.postMessage({ jobId: job.id, text: items[0].content, name: items[0].name, encodeParams })
    } else {
      worker.postMessage({ jobId: job.id, files: itemsToFiles(items), encodeParams })
    }
  }, [])

  useEffect(() => {
    let worker: Worker | null = null
    let encoderWorker: Worker | null = null

    const handler = ({ data: msg }: MessageEvent) => {
      const job = jobRef.current
      const instance = worker
      if (!job || !instance || msg?.jobId !== job.id || typeof msg.phase !== "string") return

      if (msg.phase === "error") {
        cancelPlayback()
        setState((s) => ({
          ...s, initializing: false, compressPhase: null, prepareProgress: null,
          error: msg.message || "文件准备失败",
        }))
        return
      }

      if (msg.phase === "probe") {
        // The metadata-only probe lets a resend skip the content hash pass.
        if (job.bypassCache) {
          instance.postMessage({ type: "prepareContinue", jobId: job.id, useCache: false })
          return
        }
        const entries: PreparedEntry[] = msg.entries
        void (async () => {
          const cached = await getCachedManifest(entries, job.chunkRawSize).catch(() => null)
          if (jobRef.current !== job || worker !== instance) return
          job.cachedManifestHex = cached?.chunkRawSize === job.chunkRawSize
            ? cached.manifestHex : undefined
          instance.postMessage({
            type: "prepareContinue", jobId: job.id, useCache: job.cachedManifestHex !== undefined,
          })
        })()
        return
      }

      if (msg.phase === "progress") {
        const progress = progressGate.current(msg, job.id, job.id)
        if (progress) setState((s) => ({ ...s, prepareProgress: progress }))
        return
      }

      if (msg.phase === "done") {
        job.prepared = { entries: msg.entries, totalBytes: msg.totalBytes, cached: msg.cached === true }
        setState((s) => ({
          ...s, initializing: true, compressPhase: null, prepareProgress: null, error: null,
        }))
        instance.postMessage({
          type: "startPlayback",
          jobId: job.id,
          symbolSize: job.config.symbolSize,
          redundancyPct: job.start.redundancyPct ?? job.config.redundancyPct,
          codeMode: job.config.codeMode,
          cachedManifestHex: job.prepared.cached ? job.cachedManifestHex : undefined,
        })
        return
      }

      if (msg.phase === "playbackReady" && job.prepared) {
        const { entries, totalBytes } = job.prepared
        const playback = createQrPlayback(instance, job.id)
        ownedPlayback.current = playback
        setState((s) => ({ ...s, playback, totalBytes, page: "play", initializing: false }))
        if (typeof msg.manifestHex === "string") {
          void putCachedManifest(entries, msg.manifestHex, job.chunkRawSize).catch(() => undefined)
          job.prepared = undefined
        }
        return
      }

      if (msg.phase === "playbackError") {
        const message = String(msg.message)
        const changed = msg.kind === "stage" && /hash mismatch|disagree with the manifest/i.test(message)
        const prepared = job.prepared
        if ((changed || msg.kind === "cache") && prepared?.cached && !job.bypassCache) {
          // A cache hit can be stale even when a file kept its size and mtime.
          // Retry once with a fresh read and replace the stale manifest.
          ownedPlayback.current?.dispose()
          ownedPlayback.current = null
          setState((s) => ({
            ...s, playback: null, page: "select", initializing: true, error: null,
          }))
          void (async () => {
            await deleteCachedManifest(prepared.entries, job.chunkRawSize).catch(() => undefined)
            if (jobRef.current !== job || worker !== instance) return
            beginPrepare(job.items, job.config, job.start, true)
          })()
          return
        }
        cancelPlayback()
        let error = `编码器错误：${message}`
        if (changed) error = "源文件内容已发生变化，请重新选择并发送"
        else if (msg.kind === "stage") error = `分块准备失败，请重新发送。${message}`
        setState((s) => ({
          ...s, playback: null, page: "select", initializing: false, error,
        }))
      }
    }

    const failWorker = (message: string) => {
      const playing = ownedPlayback.current !== null
      cancelPlayback()
      stopWorker()
      setState((s) => ({
        ...s,
        playback: null,
        page: playing ? "select" : s.page,
        initializing: false,
        compressPhase: null,
        prepareProgress: null,
        error: `文件处理线程错误，请重新发送。${message}`,
      }))
    }
    const errorHandler = (e: ErrorEvent) => {
      e.preventDefault()
      failWorker(e.message)
    }
    const messageErrorHandler = () => failWorker("无法解析 Worker 消息")
    const stopWorker = () => {
      worker?.removeEventListener("message", handler)
      worker?.removeEventListener("error", errorHandler)
      worker?.removeEventListener("messageerror", messageErrorHandler)
      worker?.terminate()
      worker = null
      workerRef.current = null
      encoderWorker?.terminate()
      encoderWorker = null
    }
    const startWorker = () => {
      stopWorker()
      try {
        worker = createCompressWorker()
        workerRef.current = worker
        worker.addEventListener("message", handler)
        worker.addEventListener("error", errorHandler)
        worker.addEventListener("messageerror", messageErrorHandler)
        // Dedicated sibling worker for off-thread chunk compression so multi-second
        // WASM xz/zstd runs never block 60/120fps QR rendering on the playback thread.
        if (typeof MessageChannel !== "undefined") {
          try {
            encoderWorker = createCompressWorker()
            const channel = new MessageChannel()
            encoderWorker.addEventListener("error", () => {
              // Helper worker crashed/OOM'd: tell playback worker to release
              // pending encodes and fall back to inline encoding instead of hanging.
              worker?.postMessage({ type: "detachEncoderPort" })
              encoderWorker?.terminate()
              encoderWorker = null
            })
            worker.postMessage({ type: "attachEncoderPort", port: channel.port1 }, [channel.port1])
            encoderWorker.postMessage({ type: "encoderRole", port: channel.port2 }, [channel.port2])
          } catch {
            encoderWorker?.terminate()
            encoderWorker = null
          }
        }
      } catch (error) {
        failWorker(String(error))
      }
    }
    restartWorkerRef.current = startWorker
    stopWorkerRef.current = stopWorker
    startWorker()
    return () => {
      restartWorkerRef.current = () => undefined
      stopWorkerRef.current = () => undefined
      cancelPlayback()
      stopWorker()
    }
  }, [beginPrepare, cancelPlayback])

  const onItemsChange = useCallback((items: PendingItem[]) => {
    const wasActive = jobRef.current !== null
    cancelPlayback()
    if (wasActive) stopWorkerRef.current()
    setState((s) => ({
      ...s, items, totalBytes: 0, playback: null, initializing: false,
      compressPhase: null, prepareProgress: null, error: null,
    }))
  }, [cancelPlayback])

  const onPlay = useCallback((start: PlaybackStart = { target: "universal", firstChunk: 0 }) => {
    if (state.items.length === 0 || state.compressPhase != null || state.initializing) return
    const wasActive = jobRef.current !== null
    cancelPlayback()
    if (wasActive || !workerRef.current) restartWorkerRef.current()
    beginPrepare(state.items, state.config, start)
  }, [state.items, state.compressPhase, state.initializing, state.config, cancelPlayback, beginPrepare])

  const updateConfig = useCallback(
    (patch: Partial<TransferConfig>) =>
      setState((s) => {
        const next = { ...s.config, ...patch }
        saveConfig(next)
        return { ...s, config: next }
      }),
    []
  )

  const stopPlayback = useCallback(() => {
    // Terminate outstanding work and release the worker's WASM and chunk cache.
    // The disposed playback object retains the last presented statistics.
    cancelPlayback()
    stopWorkerRef.current()
    setState((s) => ({ ...s, page: "stats", initializing: false, error: null }))
  }, [cancelPlayback])

  const settingsEncoderSnapRef = useRef<{
    codeMode: TransferConfig["codeMode"]
    symbolSize: number
    redundancyPct: number
  } | null>(null)

  const openSettings = useCallback(() => {
    if (jobRef.current && !ownedPlayback.current) return
    ownedPlayback.current?.pause()
    setState((s) => {
      settingsEncoderSnapRef.current =
        s.page === "play"
          ? {
              codeMode: s.config.codeMode,
              symbolSize: s.config.symbolSize,
              redundancyPct: s.config.redundancyPct,
            }
          : null
      return { ...s, settingsFrom: s.page, page: "settings" }
    })
  }, [])

  const closeSettings = useCallback(() => {
    const snap = settingsEncoderSnapRef.current
    settingsEncoderSnapRef.current = null
    const needRestart =
      state.settingsFrom === "play" &&
      snap !== null &&
      (snap.codeMode !== state.config.codeMode ||
        snap.symbolSize !== state.config.symbolSize ||
        snap.redundancyPct !== state.config.redundancyPct)
    if (needRestart && state.items.length > 0) {
      cancelPlayback()
      restartWorkerRef.current()
      setState((s) => ({ ...s, settingsFrom: null, page: "select" }))
      beginPrepare(state.items, state.config, lastStart.current)
      return
    }
    setState((s) => ({ ...s, page: s.settingsFrom ?? "select", settingsFrom: null }))
  }, [state.settingsFrom, state.config, state.items, cancelPlayback, beginPrepare])

  const closeStats = useCallback(() => {
    const wasActive = jobRef.current !== null
    cancelPlayback()
    if (wasActive) stopWorkerRef.current()
    setState((s) => ({
      ...s, playback: null, totalBytes: 0, page: "select", initializing: false, error: null,
    }))
  }, [cancelPlayback])

  const busyLabel =
    state.compressPhase === "reading"
      ? state.prepareProgress
        ? `正在准备文件… ${state.prepareProgress.done}/${state.prepareProgress.total} 块（${Math.floor(state.prepareProgress.done / state.prepareProgress.total * 100)}%）`
        : "正在读取文件…"
      : state.initializing
      ? "正在准备编码…"
      : null

  // Navigation away from playback pauses the queue; returning resumes it.
  // The stop button releases the worker and replay prepares a fresh session.
  const stepsBusy = state.compressPhase != null || state.initializing
  const canPlay = state.playback != null
  const gotoSelect = () => {
    if (stepsBusy || state.page === "select") return
    ownedPlayback.current?.pause()
    setState((s) => ({ ...s, page: "select" }))
  }
  const gotoPlay = () => {
    if (stepsBusy || !canPlay || state.page === "play") return
    if (!ownedPlayback.current) {
      onPlay(lastStart.current)
      return
    }
    setState((s) => ({ ...s, page: "play" }))
  }
  const gotoStats = () => {
    if (stepsBusy || state.playback == null || state.page === "stats") return
    ownedPlayback.current?.pause()
    setState((s) => ({ ...s, page: "stats" }))
  }

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-logo">
          <img src={iconUrl} alt="AirFerry" />
        </div>
        <div className="app-title">
          <h1>AirFerry</h1>
        </div>
        {state.page !== "settings" && (
          <button
            type="button"
            disabled={stepsBusy}
            className="btn secondary btn-sm settings-btn"
            onClick={openSettings}
            title="传输设置"
          >
            <SettingsIcon size={16} />
            <span>设置</span>
          </button>
        )}
      </header>
      {state.page !== "settings" && (
        <div className="steps">
          <div
            className={`step ${state.page === "select" ? "active" : state.playback ? "done" : ""} ${
              stepsBusy || state.page === "select" ? "disabled" : ""
            }`}
            onClick={gotoSelect}
            role="button"
            aria-disabled={stepsBusy || state.page === "select"}
            title="返回选择文件"
          >
            <span className="step-dot">1</span>
            <span className="step-label">选择文件</span>
          </div>
          <div className="step-line" />
          <div
            className={`step ${state.page === "play" ? "active" : state.page === "stats" ? "done" : ""} ${
              stepsBusy || !canPlay || state.page === "play" ? "disabled" : ""
            }`}
            onClick={gotoPlay}
            role="button"
            aria-disabled={stepsBusy || !canPlay || state.page === "play"}
            title={canPlay ? "返回播放传输" : "尚未准备传输"}
          >
            <span className="step-dot">2</span>
            <span className="step-label">播放传输</span>
          </div>
          <div className="step-line" />
          <div
            className={`step ${state.page === "stats" ? "active" : ""} ${
              stepsBusy || state.playback == null || state.page === "stats" ? "disabled" : ""
            }`}
            onClick={gotoStats}
            role="button"
            aria-disabled={stepsBusy || state.playback == null || state.page === "stats"}
            title={state.playback ? "查看传输统计" : "尚未开始传输"}
          >
            <span className="step-dot">3</span>
            <span className="step-label">传输统计</span>
          </div>
        </div>
      )}
      <main className="app-main">
        {state.error && (
          <div className="error-banner" role="alert">
            {state.error}
          </div>
        )}
        {state.page === "select" && (
          <FileSelectPage
            worker={workerRef.current}
            items={state.items}
            onItemsChange={onItemsChange}
            onPlay={onPlay}
            config={state.config}
            busyLabel={busyLabel}
          />
        )}
        {state.page === "settings" && (
          <SettingsPage
            config={state.config}
            onChange={updateConfig}
            onBack={closeSettings}
          />
        )}
        {state.page === "play" && state.playback && (
          <PlayPage
            playback={state.playback}
            config={state.config}
            totalBytes={state.totalBytes}
            onStop={stopPlayback}
          />
        )}
        {state.page === "stats" && state.playback && (
          <StatsPage
            stats={state.playback.stats()}
            fileSize={state.totalBytes}
            onClose={closeStats}
          />
        )}
      </main>
    </div>
  )
}
