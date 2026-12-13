/** Post-playback transfer statistics (file size, sent frames, fps, throughput, ETA). */
import type { QrStreamStats } from "@/lib/qr-playback"

interface Props {
  stats: QrStreamStats
  fileSize: number
  onClose: () => void
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${(n / 1024 / 1024).toFixed(1)} MiB`
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000)
  const m = Math.floor(s / 60)
  return `${m}m ${s % 60}s`
}

export function StatsPage({ stats, fileSize, onClose }: Props) {
  const remainingBytes = Math.max(0, fileSize - stats.firstPassBytes)
  const etaMs = stats.firstPassBytes > 0
    ? remainingBytes * stats.elapsedMs / stats.firstPassBytes
    : null

  return (
    <div className="page">
      <h2>传输统计</h2>
      <table className="kv">
        <tbody>
          <tr>
            <td>文件大小</td>
            <td>{formatBytes(fileSize)}</td>
          </tr>
          <tr>
            <td>已发送字节</td>
            <td>{formatBytes(stats.bytes)}</td>
          </tr>
          <tr>
            <td>已显示光码</td>
            <td>{stats.frames}</td>
          </tr>
          <tr>
            <td>播放帧率</td>
            <td>{stats.fps ? `${stats.fps.toFixed(1)} FPS` : "—"}</td>
          </tr>
          <tr>
            <td>每秒光码</td>
            <td>{stats.symbolsPerSecond ? stats.symbolsPerSecond.toFixed(1) : "—"}</td>
          </tr>
          <tr>
            <td>线路速率</td>
            <td>{stats.throughputBps ? `${(stats.throughputBps / 1024).toFixed(1)} KiB/s` : "—"}</td>
          </tr>
          <tr>
            <td>已用时</td>
            <td>{formatDuration(stats.elapsedMs)}</td>
          </tr>
          <tr>
            <td>预计剩余</td>
            <td>{etaMs != null ? formatDuration(etaMs) : "—"}</td>
          </tr>
        </tbody>
      </table>
      <button type="button" className="btn primary page-cta" onClick={onClose}>
        完成
      </button>
    </div>
  )
}
