/** Page 3: live QR video stream playback (AF2 automatic playlist). */
import { useState } from "react"
import { QrStream } from "@/components/QrStream"
import type { QrPlayback, QrStreamStats } from "@/lib/qr-playback"
import { WEB_CHUNK_BYTES, type TransferConfig } from "@/types"
import { useScreenWakeLock } from "@/lib/use-screen-wake-lock"

interface Props {
  playback: QrPlayback
  config: TransferConfig
  totalBytes: number
  chunkRawSize?: number
  onStop: () => void
}

function formatDuration(seconds: number): string {
  if (!isFinite(seconds) || seconds <= 0) return "—"
  const s = Math.ceil(seconds)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  if (m < 60) return `${m}m ${rem}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

export function PlayPage({
  playback,
  config,
  totalBytes,
  chunkRawSize = WEB_CHUNK_BYTES,
  onStop,
}: Props) {
  const [stats, setStats] = useState<QrStreamStats>(() => playback.stats())
  const [error, setError] = useState<string | null>(null)
  // Playback is a long optical session: hold a screen wake lock while the
  // page is mounted and warn when the tab goes to background (browsers
  // throttle hidden tabs' rAF, which would stall the QR stream).
  const { pageHidden } = useScreenWakeLock(true)

  // Count source-window progress only. Wire bytes include control frames,
  // padding and repairs, and can exceed the file size long before the wrap.
  const position = stats.firstPassBytes
  const supplementing = stats.epoch > 1
  const progressPct = Math.min(99, Math.floor(position * 100 / Math.max(1, totalBytes)))
  const etaSeconds = position > 0
    ? (totalBytes - position) * stats.elapsedMs / (1000 * position)
    : 0
  const chunkCount = Math.ceil(totalBytes / Math.max(1, chunkRawSize))

  return (
    <div className="page">
      <h2>正在播放</h2>
      <p className="page-desc">
        {config.codeMode === "qr" ? "标准二维码" : "AFgrid"} · 每屏 {config.multiQr} 码
        {config.multiQr === 6 ? " · 6码建议横屏扫码效果更好" : ""}
      </p>

      {pageHidden && (
        <p className="error" role="status">
          页面已切换到后台：浏览器会节流后台标签页的动画帧，光码播放可能暂停或显著变慢。请回到本页面保持可见。
        </p>
      )}
      {error && <p className="error">{error}</p>}

      <QrStream
        playback={playback}
        fps={config.fps}
        brightness={config.brightness}
        autoOptimize={config.autoOptimize}
        multiQr={config.multiQr}
        codeMode={config.codeMode}
        quietZone={config.quietZone}
        ditherJitter={config.ditherJitter}
        onStop={onStop}
        onStats={setStats}
        onError={(e) => setError(e.message)}
      />

      {stats.frames > 0 && chunkCount > 1 && (
        <div className="hint">
          第 {stats.epoch} 轮 · {stats.chunkIndex < 0 ? "同步文件清单" : `正在播放第 ${stats.chunkIndex + 1} / ${chunkCount} 块`}
        </div>
      )}
      {stats.frames > 0 && (
        <div className="stats-bar">
          <div className="stat-item">
            <div className="stat-value">{stats.symbolsPerSecond ? stats.symbolsPerSecond.toFixed(0) : "—"}</div>
            <div className="stat-label">符号/秒</div>
          </div>
          <div className="stat-item">
            <div className="stat-value">{stats.throughputBps ? (stats.throughputBps / 1024).toFixed(1) : "—"}</div>
            <div className="stat-label">线路 KiB/s</div>
          </div>
          <div className="stat-item">
            <div className="stat-value">
              {supplementing ? "补码中" : `${progressPct.toFixed(0)}%`}
            </div>
            <div className="stat-label">首轮进度</div>
          </div>
          <div className="stat-item">
            <div className="stat-value">{supplementing ? "持续中" : formatDuration(etaSeconds)}</div>
            <div className="stat-label">首轮剩余</div>
          </div>
        </div>
      )}
    </div>
  )
}
