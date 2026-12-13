#!/usr/bin/env node
/**
 * AF2 四端互操作检查运行器（计划 F1 矩阵的执行载体）。
 *
 * 跑通四端各自的测试套件 + 版本门禁，输出互操作矩阵状态表：
 *   Rust 核心（协议语义 + golden vectors 全量往返，唯一权威）
 *   Web    （类型检查 + 单测：golden 帧头级断言）
 *   Android（单测：golden 帧头级 + 宿主崩溃间隙）
 *   Windows（单测：golden 帧头级 + 宿主崩溃间隙）
 *
 * 任一端失败退出码非零。物理链路（摄像头/采集卡/屏幕捕获 → QR 解码）
 * 无法在 CI 自动化，见 docs/interop-matrix.md 的人工验收清单。
 *
 * Usage: node scripts/check-interop.mjs
 */
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const isWin = process.platform === "win32"

const results = []

function run(name, cmd, args, opts = {}) {
  const start = Date.now()
  try {
    // Windows cannot exec .cmd/.bat files directly through execFileSync.
    // Route those wrappers through cmd.exe while keeping native executables
    // (cargo/node/dotnet) shell-free on every platform.
    const needsCmd = isWin && /\.(?:cmd|bat)$/i.test(cmd)
    const actualCmd = needsCmd ? (process.env.ComSpec || "cmd.exe") : cmd
    const actualArgs = needsCmd ? ["/d", "/s", "/c", cmd, ...args] : args
    execFileSync(actualCmd, actualArgs, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    })
    results.push({ name, ok: true, ms: Date.now() - start, detail: "" })
  } catch (e) {
    results.push({
      name,
      ok: false,
      ms: Date.now() - start,
      detail: (e.stderr || e.stdout || e.message || "").toString().split("\n").slice(-4).join("\n"),
    })
  }
}

console.log("▶ AF2 四端互操作矩阵检查\n")

run("Rust 核心 + golden vectors", "cargo", ["test", "--workspace"], { timeout: 600000 })
// 跨端绑定各自的 feature 组合必须独立绿：cffi 是 Windows DLL 入口，jni 是
// Android 入口（lib.rs 内 jni 模块门控 target_os="android"，非 Android 主机
// 上此步验证 feature 组合可编译/可测试，防 feature 漂移）。
run("Rust cffi feature 测试", "cargo", ["test", "-p", "transfer-engine", "--features", "cffi"], { timeout: 600000 })
run("Rust jni feature 测试", "cargo", ["test", "-p", "transfer-engine", "--features", "jni"], { timeout: 600000 })
run("Rust clippy 门禁", "cargo", ["clippy", "--workspace", "--all-targets", "--", "-D", "warnings"], { timeout: 600000 })
run("Web 类型检查", isWin ? "npm.cmd" : "npm", ["--prefix", "apps/web", "run", "typecheck"], { timeout: 300000 })
run("Web 单测（golden 帧头）", isWin ? "npm.cmd" : "npm", ["--prefix", "apps/web", "test"], { timeout: 300000 })
run(
  "Android 单测",
  isWin ? path.join(root, "apps/scanner/gradlew.bat") : "apps/scanner/gradlew",
  ["--project-dir", "apps/scanner", ":app:testDebugUnitTest"],
  { timeout: 600000 }
)

// .NET SDK probe: the real binary may exist at /usr/local/share/dotnet/dotnet
// without being on PATH (common on arm64 macOS); resolve the usable spelling
// first so the probe and the test run use the same binary — otherwise a
// PATH-missing dotnet turns a legitimate SKIP into a FAIL.
let dotnetBin = null
for (const candidate of ["dotnet", "/usr/local/share/dotnet/dotnet"]) {
  try {
    const sdkList = execFileSync(candidate, ["--list-sdks"], { cwd: root, encoding: "utf8" })
    if (sdkList.trim().length > 0) {
      dotnetBin = candidate
      break
    }
  } catch {}
}
if (dotnetBin) {
  // A newer SDK can compile the net8.0 test project even when that machine no
  // longer has the exact .NET 8 runtime installed.  Permit the test host to
  // use a newer major runtime explicitly; without this, an SDK-only probe
  // reports a false matrix failure before a single test starts.
  run("Windows 单测", dotnetBin, ["test", "apps/windows/AirFerry.Windows.Tests"], {
    timeout: 600000,
    env: {
      ...process.env,
      DOTNET_ROLL_FORWARD: process.env.DOTNET_ROLL_FORWARD || "Major",
    },
  })
} else {
  results.push({ name: "Windows 单测", ok: null, ms: 0, detail: ".NET SDK 不可用，跳过（CI windows-latest 覆盖）" })
}
run("版本门禁", "node", ["scripts/version.mjs", "check"], { timeout: 120000 })

// 终端表格按「东亚显示宽度」对齐：CJK 全角字符在终端占 2 列，String.padEnd
// 按 UTF-16 码元计数会把含中文的列撑歪。这里按码点计算显示宽度再补空格。
function isEastAsiaWide(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals Supplement … CJK Symbols
    (cp >= 0x3041 && cp <= 0x33ff) || // Kana … CJK Compatibility
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0xa000 && cp <= 0xa4cf) || // Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK Compatibility Forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Extension B+
  )
}
function displayWidth(str) {
  let width = 0
  for (const ch of str) {
    width += isEastAsiaWide(ch.codePointAt(0)) ? 2 : 1
  }
  return width
}
function padDisplay(str, width) {
  return str + " ".repeat(Math.max(0, width - displayWidth(str)))
}

const NAME_W = Math.max(24, ...results.map((r) => displayWidth(r.name)))
const TIME_W = Math.max(5, ...results.map((r) => String(r.ms).length))
const hline = (left, mid, right) =>
  `${left}${"─".repeat(NAME_W + 2)}${mid}${"─".repeat(8)}${mid}${"─".repeat(TIME_W + 5)}${right}`

console.log(hline("┌", "┬", "┐"))
console.log(
  `│ ${padDisplay("端 / 门禁", NAME_W)} │ ${padDisplay("状态", 6)} │ ${padDisplay("耗时", TIME_W)} ms │`
)
console.log(hline("├", "┼", "┤"))
let allOk = true
for (const r of results) {
  const status = r.ok === true ? "PASS" : r.ok === null ? "SKIP" : "FAIL"
  if (r.ok === false) allOk = false
  console.log(
    `│ ${padDisplay(r.name, NAME_W)} │ ${status.padEnd(6)} │ ${String(r.ms).padStart(TIME_W)} ms │`
  )
  if (r.ok === false) {
    console.log(`│  └─ ${r.detail.replace(/\n/g, "\n│     ").slice(0, 200)}`)
  }
}
console.log(hline("└", "┴", "┘"))
console.log(
  allOk
    ? "\n✅ 互操作矩阵全绿：线格式四端一致（golden vectors + 协议语义由 Rust 权威覆盖）。\n   物理链路验收见 docs/interop-matrix.md。"
    : "\n❌ 存在失败项，矩阵未通过。"
)
process.exit(allOk ? 0 : 1)
