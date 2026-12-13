/** Shared types for the sender app. */
import profiles from "../../../core/qr-protocol/profiles.json" with { type: "json" }

export type Page = "select" | "settings" | "play" | "stats"
export type CompressPhase = "reading" | "done" | "error"

/**
 * One row on the select-page pending list.
 *  - file: a real File from drag/browse
 *  - text: user-composed message; content kept as string so a lone text item
 *    becomes a single UTF8_TEXT manifest entry (receiver copy/share UI).
 *    When mixed with other items it is materialised as a named .txt FILE
 *    entry in the same AF2 Manifest.
 */
export type PendingItem =
  | {
      id: string
      kind: "file"
      file: File
      /**
       * Sender-resolved AF2 path (directory picks / drop walks carry
       * hierarchy). Kept as a sibling field because a `webkitRelativePath`
       * own-property override on the File is lost when the File is cloned
       * into the compress worker.
       */
      path?: string
    }
  | { id: string; kind: "text"; name: string; content: string }

export type CodeMode = "qr" | "afgrid"

export interface TransferConfig {
  redundancyPct: number
  fps: number
  symbolSize: number
  brightness: number
  autoOptimize: boolean
  /**
   * Number of optical codes rendered per screen frame (1..=16).
   * 6 (3×2) is the default; 1, 4 (2×2), 8 (4×2), 9 (3×3),
   * 12 (4×3), or 16 (4×4) are also available.
   */
  multiQr: number
  /**
   * Optical code format on the sender:
   * - "qr": standard ISO QR code for compatibility
   * - "afgrid": default AF-Grid v1 (+16.6% capacity at same module size,
   *   RS(255,239) ECC). Receivers auto-detect both with zero toggle.
   */
  codeMode: CodeMode
  /**
   * Optional quiet-zone override in modules (0 = automatic: 2 multi / 4 single;
   * 6 recommended for remote desktop / VM to resist H.264 DCT ringing).
   */
  quietZone: number
  /**
   * Sub-pixel dithering: randomly shift each QR code by ±1px per frame to
   * break moiré patterns between the QR module grid and the camera sensor.
   * Off by default — can cause flicker on remote-desktop / certain camera
   * setups. Negligible ratio impact when on, zero risk to decode.
   */
  ditherJitter: boolean
}

export type ScenarioPreset = keyof typeof profiles

const labels: Record<ScenarioPreset, string> = {
  phone: "手机扫码（默认）",
  stable: "手持稳定",
  recovery: "遮挡补偿",
  remote: "远程桌面",
  capture: "采集卡极速",
  qr: "标准二维码",
}

function profile(id: ScenarioPreset) {
  const p = profiles[id]
  const codeMode: CodeMode = p.codeMode === "afgrid" ? "afgrid" : "qr"
  return { ...p, codeMode, ditherJitter: false }
}

export const SCENARIO_PRESETS = (Object.keys(labels) as ScenarioPreset[]).map(id => {
  const patch = profile(id)
  const { codeMode, multiQr, symbolSize, fps, redundancyPct } = patch
  return {
    id, label: labels[id], patch,
    blurb: `${codeMode === "afgrid" ? "AFGrid" : "QR"} · ${multiQr} 码 · ${symbolSize} B · ${fps} FPS · ${redundancyPct}% 冗余`,
  }
})

/**
 * Speed presets bundle a (symbolSize, fps) pair into a single user-facing
 * choice. Larger symbols pack more payload per frame (the QR header carries
 * symbol_size, so the receiver auto-adapts), but produce a denser QR that's
 * harder for a phone camera to resolve — so each step up also assumes a cleaner
 * scanning setup.
 *
 * fps = 0 means "match every visible display refresh". Advancing more than
 * once between paints only discards optical symbols and inflates statistics.
 */
export type SpeedPreset =
  | "stable"
  | "fast"
  | "extreme"
  | "aggressive"
  | "v27"
  | "afgrid125"
  | "turbo"
  | "max"

/** AF2 protocol wire capacity for total raw content (4 TiB, §6/§15). */
export const AF2_MAX_ORIGINAL_BYTES = 4 * 1024 * 1024 * 1024 * 1024

/** Default cap matches the smallest receiver. A native receiver must be
 * explicitly selected for each larger transfer. Never persist this choice. */
export const MAX_ORIGINAL_BYTES = 8 * 1024 * 1024 * 1024
export const MAX_ORIGINAL_MIB = MAX_ORIGINAL_BYTES / (1024 * 1024)

export const WEB_CHUNK_BYTES = 8 * 1024 * 1024
export type ReceiverTarget = "universal" | "android" | "windows"
export interface PlaybackStart {
  firstChunk: number
  target: ReceiverTarget
  /** Per-playback protection only. Never saved over the user's settings. */
  redundancyPct?: number
}

export function sendLimitBytes(target: ReceiverTarget = "universal"): number {
  switch (target) {
    case "android": return 16 * 1024 ** 3
    case "windows": return 128 * 1024 ** 3
    default: return MAX_ORIGINAL_BYTES
  }
}

export function recommendedChunkBytes(totalRawBytes: number): number {
  if (totalRawBytes <= 4 * 1024 * 1024) return 1024 * 1024
  if (totalRawBytes <= 32 * 1024 * 1024) return 2 * 1024 * 1024
  if (totalRawBytes <= 256 * 1024 * 1024) return 4 * 1024 * 1024
  return WEB_CHUNK_BYTES
}

export function validPlaybackStart(
  bytes: number,
  start: PlaybackStart,
  chunkBytes = WEB_CHUNK_BYTES,
): boolean {
  return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= sendLimitBytes(start.target) &&
    (start.redundancyPct === undefined || (Number.isInteger(start.redundancyPct) &&
      start.redundancyPct >= 5 && start.redundancyPct <= 50)) &&
    Number.isInteger(start.firstChunk) && start.firstChunk >= 0 &&
    start.firstChunk < Math.ceil(bytes / chunkBytes)
}

export const LARGE_TRANSFER_BYTES = 256 * 1024 * 1024

export interface SpeedPresetDef {
  id: SpeedPreset
  label: string
  symbolSize: number
  /** Recommended fps used when the user picks this preset (0 = unlimited). */
  fps: number
  blurb: string
}

export const SPEED_PRESETS: SpeedPresetDef[] = [
  {
    id: "stable",
    label: "稳定（560B）",
    symbolSize: 560,
    fps: 45,
    blurb: "V16 紧凑满载（含完整 CRC-32），抗模糊/远程桌面最稳",
  },
  {
    id: "fast",
    label: "高速（896B）",
    symbolSize: 896,
    fps: 60,
    blurb: "V21",
  },
  {
    id: "extreme",
    label: "极限（1064B）",
    symbolSize: 1064,
    fps: 60,
    blurb: "V23 紧凑满载",
  },
  {
    id: "aggressive",
    label: "经典（1400B）",
    symbolSize: 1400,
    fps: 60,
    blurb: "V27（AF2 协议，需 v2.0 接收端）",
  },
  {
    id: "v27",
    label: "紧凑（1440B）",
    symbolSize: 1440,
    fps: 60,
    blurb: "V27 紧凑满载（20B 帧头含完整 CRC-32），同码点大小吞吐最高",
  },
  {
    id: "afgrid125",
    label: "AFGrid 满载（1680B，默认）",
    symbolSize: 1680,
    fps: 60,
    blurb: "AF-Grid 125×125 满载（RS(255,239) 抗噪，同 V27 密度 +16.6% 速率）",
  },
  {
    id: "turbo",
    label: "极速（1928B）",
    symbolSize: 1928,
    fps: 60,
    blurb: "V32 紧凑满载，码密度极高",
  },
  {
    id: "max",
    label: "极限（2400B）",
    symbolSize: 2400,
    fps: 60,
    blurb: "采集卡内录，需较高分辨率",
  },
]

/** Find the preset whose symbolSize matches, or null for a custom value. */
export function presetForSymbolSize(symbolSize: number): SpeedPresetDef | null {
  return SPEED_PRESETS.find((p) => p.symbolSize === symbolSize) ?? null
}

export const DEFAULT_CONFIG: TransferConfig = {
  ...profile("phone"),
  brightness: 1.0,
  autoOptimize: true,
}

/** localStorage key under which the sender's transfer config is persisted. */
const CONFIG_STORAGE_KEY = "airferry.config"

/**
 * Load a saved config from localStorage, falling back to [DEFAULT_CONFIG] when
 * nothing is stored (or a field is missing after a version upgrade). The config
 * is the set of user-adjustable transfer params (redundancy, fps, symbol size,
 * brightness, auto-optimize, multi-QR); persisting it means the user does not
 * have to re-tune them on every transfer.
 */
export function loadConfig(): TransferConfig {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_CONFIG }
    const saved = JSON.parse(raw) as Partial<TransferConfig>
    // Merge over the defaults so a new field added in a later version picks up
    // its default instead of leaking through as undefined.
    return normalizeConfig({ ...DEFAULT_CONFIG, codeMode: "qr", ...saved })
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

/**
 * Persist the config to localStorage. Silently ignores write failures (e.g.
 * private mode / quota) — the in-memory config still drives the current
 * transfer; only the "remember for next time" guarantee is lost.
 */
export function saveConfig(config: TransferConfig): void {
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(normalizeConfig(config)))
  } catch {
    /* ignore storage failures */
  }
}

/** Reject malformed/stale localStorage values before they reach Rust/WASM. */
export function normalizeConfig(config: TransferConfig): TransferConfig {
  const integer = (value: number, fallback: number, min: number, max: number) =>
    Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback
  const redundancyPct = integer(config.redundancyPct, DEFAULT_CONFIG.redundancyPct, 5, 50)
  const fps = integer(config.fps, DEFAULT_CONFIG.fps, 0, 240)
  // SPEC §5/§12: 256 ≤ T ≤ 2400. Values below 256 pass 8-alignment checks but
  // fail Rust Sender::build — clamp here so bad stored configs fall back to
  // the default instead of surfacing as "encoder init failed" later.
  const rawSymbol = integer(config.symbolSize, DEFAULT_CONFIG.symbolSize, 256, 2400)
  const symbolSize = rawSymbol % 8 === 0 ? rawSymbol : DEFAULT_CONFIG.symbolSize
  const brightness = Number.isFinite(config.brightness)
    ? Math.min(1.5, Math.max(1, config.brightness))
    : DEFAULT_CONFIG.brightness
  const quietZone = integer(config.quietZone, DEFAULT_CONFIG.quietZone, 0, 8)
  const codeMode: CodeMode = config.codeMode === "afgrid" ? "afgrid" : "qr"
  return {
    redundancyPct,
    fps,
    symbolSize,
    brightness,
    autoOptimize: config.autoOptimize === true,
    multiQr: integer(config.multiQr, DEFAULT_CONFIG.multiQr, 1, 16),
    codeMode,
    quietZone,
    ditherJitter: config.ditherJitter === true,
  }
}
