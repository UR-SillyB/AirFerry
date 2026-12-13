import assert from "node:assert/strict"
import test from "node:test"

import {
  DiagnosticLog, cameraUnavailableReason, receiveHint,
  TERMINAL_CAMERA_ERROR_NAMES,
  computeQrPoolSize,
  describeCameraError,
  formatStorageFatalMessage,
  formatStorageQuotaHint,
  isTerminalCameraError,
} from "../src/lib/receiver-diagnostics.ts"

// ---------------------------------------------------------------------------
// Camera error taxonomy (ported from the v1.2.10 receiver diagnostics fix)
// ---------------------------------------------------------------------------

test("terminal camera errors stop the constraint-relaxation ladder", () => {
  assert.deepEqual(
    [...TERMINAL_CAMERA_ERROR_NAMES].sort(),
    ["AbortError", "NotAllowedError", "NotReadableError", "SecurityError"].sort()
  )
  for (const name of ["NotAllowedError", "NotReadableError", "SecurityError", "AbortError"]) {
    assert.equal(isTerminalCameraError(new DOMException("x", name)), true, name)
  }
  // Constraint-class errors DO justify relaxing the constraints and retrying.
  assert.equal(isTerminalCameraError(new DOMException("x", "OverconstrainedError")), false)
  assert.equal(isTerminalCameraError(new DOMException("x", "NotFoundError")), false)
  assert.equal(isTerminalCameraError(new Error("plain")), false)
  assert.equal(isTerminalCameraError("string"), false)
})

test("describeCameraError gives per-name actionable guidance", () => {
  const denied = describeCameraError(new DOMException("denied", "NotAllowedError"), true)
  assert.match(denied, /权限被拒绝/)
  assert.match(denied, /macOS：系统设置 → 隐私与安全性 → 摄像头/)
  assert.match(denied, /Windows：设置 → 隐私和安全性 → 摄像头/)

  const unreadable = describeCameraError(new DOMException("busy", "NotReadableError"), true)
  assert.match(unreadable, /摄像头无法启动/)
  assert.match(unreadable, /占用/)
  assert.match(unreadable, /屏幕捕获/)

  const missing = describeCameraError(new DOMException("gone", "NotFoundError"), true)
  assert.match(missing, /未检测到可用摄像头/)

  const over = describeCameraError(new DOMException("nope", "OverconstrainedError"), true)
  assert.match(over, /约束/)

  const security = describeCameraError(new DOMException("no", "SecurityError"), true)
  assert.match(security, /安全策略/)

  const fallback = describeCameraError(new Error("boom"), true)
  assert.match(fallback, /boom/)
})

test("describeCameraError only advises HTTPS on a genuinely insecure origin", () => {
  // Chromium treats file:// as a secure context — the single-file build must
  // NOT be told to "use HTTPS" (the old unconditional wording misled it).
  const secure = describeCameraError(new DOMException("denied", "NotAllowedError"), true)
  assert.doesNotMatch(secure, /HTTPS/)
  const insecure = describeCameraError(new DOMException("denied", "NotAllowedError"), false)
  assert.match(insecure, /HTTPS/)
  // Default: reads window when available; never throws in bare Node.
  assert.doesNotThrow(() => describeCameraError(new Error("x")))
})

// ---------------------------------------------------------------------------
// Adaptive QR worker pool
// ---------------------------------------------------------------------------

test("computeQrPoolSize: Math.min(4, Math.max(1, cores - 1)) policy", () => {
  // The shipped formula is Math.min(4, Math.max(1, (hc || 4) - 1)): single-
  // core devices keep 1 slot, the 4-code sender mode caps the pool at 4.
  assert.equal(computeQrPoolSize(1), 1)
  assert.equal(computeQrPoolSize(2), 1)
  assert.equal(computeQrPoolSize(4), 3)
  assert.equal(computeQrPoolSize(8), 4)
  assert.equal(computeQrPoolSize(16), 4)
  // Unknown/invalid core counts fall back to the historical default of 4.
  assert.equal(computeQrPoolSize(undefined), 3)
  assert.equal(computeQrPoolSize(0), 3)
  assert.equal(computeQrPoolSize(NaN), 3)
  assert.equal(computeQrPoolSize(Infinity), 3)
})

// ---------------------------------------------------------------------------
// Diagnostic ring buffer
// ---------------------------------------------------------------------------

test("DiagnosticLog keeps the most recent 200 events in order", () => {
  const log = new DiagnosticLog(200)
  for (let i = 0; i < 500; i++) log.push(`event-${i}`)
  assert.equal(log.size, 200)
  const all = log.toArray()
  assert.equal(all.length, 200)
  assert.match(all[0], /event-300$/)
  assert.match(all[199], /event-499$/)
  // toArray is a snapshot copy — mutating it must not corrupt the buffer.
  all.push("injected")
  assert.equal(log.size, 200)
})

test("DiagnosticLog timestamps entries and survives capacity 1", () => {
  const log = new DiagnosticLog(1)
  log.push("a")
  log.push("b")
  const all = log.toArray()
  assert.equal(all.length, 1)
  assert.match(all[0], /^\d{2}:\d{2}:\d{2} b$/)
})

// ---------------------------------------------------------------------------
// Storage quota hint
// ---------------------------------------------------------------------------

test("formatStorageFatalMessage strips internal worker/fatal prefixes", () => {
  assert.equal(
    formatStorageFatalMessage("帧处理失败: AF2_STORAGE_FATAL: OPFS 存储空间不足"),
    "OPFS 存储空间不足"
  )
  assert.equal(
    formatStorageFatalMessage("AF2_STORAGE_FATAL: 浏览器存储配额不足"),
    "浏览器存储配额不足"
  )
  assert.equal(formatStorageFatalMessage("普通错误"), "普通错误")
})

test("formatStorageQuotaHint renders free quota or nothing", () => {
  assert.equal(formatStorageQuotaHint(null), "")
  assert.equal(formatStorageQuotaHint(undefined), "")
  assert.equal(formatStorageQuotaHint({}), "")
  const hint = formatStorageQuotaHint({ quota: 3 * 1024 * 1024 * 1024, usage: 1024 * 1024 * 1024 })
  assert.match(hint, /配额约 3\.0 GiB/)
  assert.match(hint, /剩余约 2\.0 GiB/)
  // usage > quota clamps to zero instead of printing a negative free space
  assert.match(formatStorageQuotaHint({ quota: 1024, usage: 4096 }), /剩余约 0 KiB/)
})
test("non-secure pages offer local video while secure local files can request the camera", () => {
  assert.match(cameraUnavailableReason(false, false), /localhost.*导入录像/)
  assert.match(cameraUnavailableReason(true, false), /策略/)
  assert.equal(cameraUnavailableReason(true, true), "")
})

test("diagnose cache, queue, duplicates and optical slowdown separately", () => {
  const hint = (...args) => receiveHint(undefined, 8, 4500, ...args)
  assert.match(hint(30, 29, 0.4, 60), /解码跟不上/)
  assert.match(hint(45, 1, 0, 60), /缺块/)
  assert.match(hint(1, 1, 0, 30), /对焦/)
  assert.match(hint(10, 9, 0, 10), /帧率较低/)
  assert.equal(hint(40, 38, 0.03, 60), "")
  assert.match(receiveHint({ evictions: 1 }, 12, 8000, 10, 9, 0, 30), /缓存已丢失/)
  assert.match(receiveHint(undefined, 0, 4500, 0, 0, 0, 30), /尚未识别到 AF2 码/)
  assert.match(receiveHint({ scratch_bytes: 1024, sender_epoch: 1, observed_sender_chunk: 2 }, 5, 5000, 40, 38, 0, 60), /第 2 轮补发.*第 3 块/)
})
