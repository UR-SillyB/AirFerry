/**
 * Pure receiver diagnostics helpers — no DOM/React dependencies so the
 * camera-error taxonomy, the QR pool sizing policy and the diagnostic ring
 * buffer stay unit-testable under `node --test` (see
 * test/receiver-diagnostics.test.mjs).
 */

/**
 * Camera error names that constraint relaxation can NOT fix. Retrying with
 * looser constraints after any of these re-triggers the permission prompt
 * (the user sees the request up to three times for one click) or burns the
 * whole attempt ladder on a device state that no constraint can change.
 * Ported from the v1.2.10 receiver fix ("摄像头权限只请求一次").
 */
export const TERMINAL_CAMERA_ERROR_NAMES: ReadonlySet<string> = new Set([
  "NotAllowedError",
  "NotReadableError",
  "SecurityError",
  "AbortError",
])

/** True when relaxing the getUserMedia constraints cannot resolve `e`. */
export function isTerminalCameraError(e: unknown): boolean {
  const name = e instanceof DOMException ? e.name : ""
  return TERMINAL_CAMERA_ERROR_NAMES.has(name)
}

/**
 * Translate a getUserMedia failure into an actionable hint.
 *
 * Chromium treats `file://` as a secure context (the single-file build is
 * double-click runnable), so the "use HTTPS/localhost" advice must ONLY
 * appear on a genuinely insecure origin — the old unconditional wording
 * misled single-file users into hunting for a TLS server that was never
 * the problem. The most common NotReadableError is in reality another
 * program holding the camera or an OS-level privacy switch, not the page
 * protocol.
 *
 * `isSecureContext` may be injected by tests; when omitted it is read from
 * `window` when available.
 */
export function describeCameraError(e: unknown, isSecureContext?: boolean): string {
  const raw = e instanceof Error ? e.message : String(e)
  const name = e instanceof DOMException ? e.name : ""
  const secure =
    isSecureContext ?? (typeof window !== "undefined" ? window.isSecureContext : true)
  const insecureSuffix = secure
    ? ""
    : "当前页面不是安全上下文，请改用 HTTPS / localhost 打开（Chromium 下 file:// 双击打开即可）。"
  switch (name) {
    case "NotAllowedError":
      return (
        "无法访问摄像头：权限被拒绝。请在浏览器地址栏的摄像头图标里允许本页面访问；" +
        "若浏览器已允许仍失败，请检查系统层是否允许该浏览器使用摄像头" +
        "（macOS：系统设置 → 隐私与安全性 → 摄像头；Windows：设置 → 隐私和安全性 → 摄像头）。" +
        insecureSuffix
      )
    case "NotFoundError":
      return "无法访问摄像头：未检测到可用摄像头。请确认设备已连接并已启用。"
    case "NotReadableError":
      return (
        `无法访问摄像头：摄像头无法启动（${raw}）。常见原因：` +
        "① 摄像头被其他程序占用（会议/直播/相机软件）；" +
        "② 系统层禁用了浏览器的摄像头权限——macOS：系统设置 → 隐私与安全性 → 摄像头，勾选当前浏览器；" +
        "Windows：设置 → 隐私和安全性 → 摄像头，允许应用访问。也可以改用「屏幕捕获」接收。" +
        insecureSuffix
      )
    case "OverconstrainedError":
      return (
        `无法访问摄像头：摄像头不满足请求的分辨率/帧率约束（${raw}）。` +
        "页面已自动降级约束重试；若仍失败请更换摄像头、关闭占用程序或改用「屏幕捕获」。" +
        insecureSuffix
      )
    case "SecurityError":
      return (
        "无法访问摄像头：浏览器安全策略阻止了访问。请检查企业策略/安全软件是否禁用了 " +
        "getUserMedia 或 Blob Worker，或改用最新版 Chrome / Edge。" +
        insecureSuffix
      )
    default:
      return `无法访问摄像头：${raw}。请确认已授予摄像头权限。${insecureSuffix}`
  }
}

/**
 * QR decode pool size from the device's logical core count. Each worker owns
 * a ZXing WASM instance; more workers than cores only adds memory +
 * scheduling overhead. 2-core devices get 2 slots (the old fixed 4 wedged
 * them), high-core devices cap at 4 (the 4-code sender mode).
 */
export function computeQrPoolSize(hardwareConcurrency?: number): number {
  const cores =
    typeof hardwareConcurrency === "number" && Number.isFinite(hardwareConcurrency) && hardwareConcurrency >= 1
      ? hardwareConcurrency
      : 4
  return Math.min(4, Math.max(1, cores - 1))
}

/**
 * Bounded ring buffer of recent receiver events for the (collapsed-by-
 * default) diagnostic drawer. Strictly local — nothing here is logged,
 * stored remotely, or transmitted.
 */
export class DiagnosticLog {
  private entries: string[] = []
  private readonly capacity: number

  constructor(capacity = 200) {
    this.capacity = Math.max(1, Math.floor(capacity))
  }

  push(message: string): void {
    const now = new Date()
    const ts = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`
    this.entries.push(`${ts} ${message}`)
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity)
    }
  }

  /** Snapshot copy — safe to hand to React state. */
  toArray(): string[] {
    return this.entries.slice()
  }

  get size(): number {
    return this.entries.length
  }
}

/** Strip internal worker/storage-fatal prefixes before showing to the user. */
export function formatStorageFatalMessage(message: string): string {
  return message.replace(/^(?:帧处理失败:\s*)?AF2_STORAGE_FATAL:\s*/, "")
}

/** Human-readable remaining-quota hint for AF2_STORAGE_FATAL errors. */
export function formatStorageQuotaHint(
  estimate: { quota?: number; usage?: number } | null | undefined
): string {
  if (!estimate || typeof estimate.quota !== "number") return ""
  const quota = estimate.quota
  const usage = typeof estimate.usage === "number" ? estimate.usage : 0
  const free = Math.max(0, quota - usage)
  const fmt = (bytes: number): string => {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GiB`
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)} MiB`
    return `${(bytes / 1024).toFixed(0)} KiB`
  }
  return `（站点存储配额约 ${fmt(quota)}，剩余约 ${fmt(free)}）`
}
export function cameraUnavailableReason(secure: boolean, hasCameraApi: boolean): string {
  if (!secure) {
    return "此页面无法实时调用摄像头。请在本机 localhost、HTTPS 或支持本地文件的 Chrome / Edge 中打开，也可直接导入录像。"
  }
  return hasCameraApi ? "" : "浏览器未提供摄像头接口，请检查浏览器策略，或导入录像。"
}

export interface ReceiveStorageStats {
  checkpoint_bytes: number
  scratch_bytes: number
  restored_symbols: number
  storage_faults: number
  evictions: number
  observed_sender_chunk?: number
  sender_epoch?: number
  sender_chunks_remaining?: number
}

export function receiveHint(
  stats: ReceiveStorageStats | undefined,
  blocks: number,
  elapsedMs: number,
  decodedPerSec: number,
  novelPerSec: number,
  droppedFraction: number,
  fps: number
): string {
  if (stats && (stats.storage_faults || stats.evictions)) {
    return "部分解码缓存已丢失，建议释放空间，并从首个缺块开始补播。"
  }
  if (stats && blocks > 4 && !stats.scratch_bytes) {
    return "临时缓存不可用，建议每次补播少量缺块或选择强恢复档。"
  }
  if (elapsedMs < 3500) return ""
  if (droppedFraction > 0.2) return "解码跟不上画面，建议降低发送帧率或每帧码数。"
  if (blocks === 0 && fps > 0 && decodedPerSec < 1) {
    return "已捕获画面但尚未识别到 AF2 码：请让全部二维码完整入镜、对焦清晰并避开屏幕反光。"
  }
  if (decodedPerSec >= 15 && novelPerSec < decodedPerSec * 0.08) {
    return "多数码已收过，请跳到首个缺块补播并保持所有码可见。"
  }
  if (fps > 0 && fps < 18) return "采集帧率较低，请提高环境亮度，或降低发送帧率。"
  if (fps >= 18 && decodedPerSec < 3) return "画面在更新但识别率低，请对焦、避开反光或切换稳定档。"
  if (stats?.sender_epoch && stats.sender_epoch > 0 && stats.observed_sender_chunk != null && blocks > 1) {
    return `发送端第 ${stats.sender_epoch + 1} 轮补发（当前第 ${stats.observed_sender_chunk + 1} 块），保持对准等待自动补齐。`
  }
  return ""
}
