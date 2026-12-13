/**
 * Settings page: transfer parameters (redundancy, fps, symbol size, brightness).
 * Opened from the header gear; changes persist to localStorage immediately and
 * apply to the next playback (fps / brightness / multi-QR / dither also affect
 * any stream already playing).
 */
import { ChevronLeftIcon } from "@/components/icons"
import { MAX_MULTI_QR, SCENARIO_PRESETS, SPEED_PRESETS, presetForSymbolSize, type CodeMode, type TransferConfig } from "@/types"

interface Props {
  config: TransferConfig
  onChange: (patch: Partial<TransferConfig>) => void
  onBack: () => void
}

const MULTI_QR_PRESETS = [1, 4, 6, 8, 9, 12, 15, 16, 18]

export function SettingsPage({ config, onChange, onBack }: Props) {
  const active = SCENARIO_PRESETS.find(({ patch }) =>
    (Object.keys(patch) as (keyof typeof patch)[]).every(k => patch[k] === config[k]))
  const isPresetCount = MULTI_QR_PRESETS.includes(config.multiQr)
  return (
    <div className="page">
      <div className="settings-top">
        <button type="button" className="btn secondary btn-sm" onClick={onBack}>
          <ChevronLeftIcon size={16} /> 返回
        </button>
      </div>
      <h2>传输设置</h2>

      <div className="field">
        <label>一键场景优化</label>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "4px" }}>
          {SCENARIO_PRESETS.map((sc) => (
            <button
              key={sc.id}
              type="button"
              className="btn secondary btn-sm"
              title={sc.blurb}
              aria-pressed={active?.id === sc.id}
              onClick={() => onChange(sc.patch)}
            >
              {sc.label}
            </button>
          ))}
        </div>
      </div>

      <div className="field">
        <label>光码类型</label>
        <select
          value={config.codeMode}
          onChange={(e) => {
            const nextMode: CodeMode = e.target.value === "afgrid" ? "afgrid" : "qr"
            onChange({
              codeMode: nextMode,
              // Preserve the same 125-module density when switching carriers.
              ...(config.symbolSize === 1680 && nextMode === "qr" ? { symbolSize: 1440 } : {}),
            })
          }}
        >
          <option value="qr">标准二维码</option>
          <option value="afgrid">AFgrid（默认）</option>
        </select>
        {config.codeMode === "afgrid" && (
          <p className="hint">{config.multiQr >= 12 && config.symbolSize === 2400
            ? "已启用高密度模式，使用 25 个内部校正点。请使用支持高密度模式的接收端。"
            : "当前为普通密度。选择每屏至少 12 码和 2400 B 即可自动启用高密度模式。"}</p>
        )}
      </div>

      <div className="field">
        <div className="field-label">
          <span>冗余率 <span className="muted">(5%–50%)</span></span>
          <span className="field-value">{config.redundancyPct}%</span>
        </div>
        <input
          type="range"
          min={5}
          max={50}
          step={5}
          value={config.redundancyPct}
          onChange={(e) => onChange({ redundancyPct: Number(e.target.value) })}
        />
      </div>

      <div className="field">
        <label>速度档位</label>
        <select
          value={presetForSymbolSize(config.symbolSize)?.id ?? "custom"}
          onChange={(e) => {
            const preset = SPEED_PRESETS.find((p) => p.id === e.target.value)
            if (preset) {
              onChange({ symbolSize: preset.symbolSize, fps: preset.fps,
                ...(preset.id === "afgrid125" ? { codeMode: "afgrid" } : {}) })
            }
          }}
        >
          {SPEED_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
          {!presetForSymbolSize(config.symbolSize) && (
            <option value="custom">自定义（{config.symbolSize}B）</option>
          )}
        </select>
      </div>

      <div className="field">
        <label>帧率</label>
        <select
          value={config.fps}
          onChange={(e) => onChange({ fps: Number(e.target.value) })}
        >
          <option value={15}>15 FPS</option>
          <option value={18}>18 FPS</option>
          <option value={20}>20 FPS</option>
          <option value={30}>30 FPS</option>
          <option value={45}>45 FPS</option>
          <option value={60}>60 FPS（默认）</option>
          <option value={90}>90 FPS</option>
          <option value={120}>120 FPS</option>
          <option value={0}>跟随屏幕刷新</option>
        </select>
      </div>

      <div className="field">
        <label>同屏码数</label>
        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          <select
            style={{ flex: 1 }}
            value={isPresetCount ? config.multiQr : "custom"}
            onChange={(e) => {
              if (e.target.value === "custom") return
              const v = Math.min(MAX_MULTI_QR, Math.max(1, Number(e.target.value)))
              onChange({ multiQr: v })
            }}
          >
            <option value={1}>1 码</option>
            <option value={4}>4 码（2×2）</option>
            <option value={6}>6 码（3×2，默认）</option>
            <option value={8}>8 码（4×2）</option>
            <option value={9}>9 码（3×3）</option>
            <option value={12}>12 码（4×3）</option>
            <option value={15}>15 码（5×3 · 宽屏推荐）</option>
            <option value={16}>16 码（宽屏 6×3 / 4×4）</option>
            <option value={18}>18 码（6×3 · 满屏极限）</option>
            {!isPresetCount && <option value="custom">自定义（{config.multiQr} 码）</option>}
          </select>
          <input
            type="number"
            min={1}
            max={MAX_MULTI_QR}
            value={config.multiQr}
            aria-label="自定义同屏码数"
            style={{ width: "72px" }}
            onChange={(e) => {
              const n = Math.round(Number(e.target.value))
              if (Number.isFinite(n) && n >= 1 && n <= MAX_MULTI_QR) {
                onChange({ multiQr: n })
              }
            }}
          />
        </div>
        {config.multiQr === 6 && (
          <p className="hint">6码建议横屏扫码效果更好</p>
        )}
        {config.multiQr === 15 && (
          <p className="hint">15码（5×3）全屏可铺满 16:9 / 16:10 屏幕，建议横屏扫码</p>
        )}
        {config.multiQr >= 16 && (
          <p className="hint">{config.multiQr}码建议开启全屏播放并横屏扫码（需两端均升级至最新解码内核）</p>
        )}
      </div>

      <div className="field">
        <label>静默区白边</label>
        <select
          value={config.quietZone}
          onChange={(e) => onChange({ quietZone: Number(e.target.value) })}
        >
          <option value={0}>自动</option>
          <option value={3}>3 格</option>
          <option value={4}>4 格</option>
          <option value={6}>6 格</option>
        </select>
      </div>

      <div className="field">
        <div className="field-label">
          <span>亮度</span>
          <span className="field-value">{config.brightness.toFixed(2)}x</span>
        </div>
        <input
          type="range"
          min={1}
          max={1.5}
          step={0.05}
          value={config.brightness}
          onChange={(e) => onChange({ brightness: Number(e.target.value) })}
        />
      </div>

      <div className="field">
        <label className="field-check">
          <input
            type="checkbox"
            checked={config.autoOptimize}
            onChange={(e) => onChange({ autoOptimize: e.target.checked })}
          />
          自动优化亮度 / 对比度 / 边距
        </label>
      </div>

      <div className="field">
        <label className="field-check">
          <input
            type="checkbox"
            checked={config.ditherJitter}
            onChange={(e) => onChange({ ditherJitter: e.target.checked })}
          />
          亚像素抖动
        </label>
      </div>
    </div>
  )
}
