#!/usr/bin/env node
/**
 * Release artifact verification gate（产物内容级门禁）.
 *
 * ⚠️ 前置条件：本脚本只做「打包 + 校验」，不编译任何产物。运行前必须先完成
 * 构建，否则会在对应检查处失败并提示：
 *   ./scripts/build-all.sh all                 # 一键全量构建（sender/web/scanner）
 *   cd apps/web && npm ci && npm run wasm && npm run build:all
 *                                              # 仅 web 各目标（扩展×4 + 网页×2 + 单文件版×2，
 *                                              #  build:all 已包含 build:receiver:standalone）
 *   cd apps/scanner && ./gradlew :app:assembleRelease
 *                                              # 仅 Android release APK（APK 16 KiB 门禁用）
 *
 * Verifies all published artifacts match project invariants:
 *   - version across all files matches Cargo.toml (delegates to version.mjs)
 *   - release upload list does NOT contain private keys (*.pem, *.keystore)
 *   - required web/extension artifacts are actually present in dist/
 *   - extension manifests carry the current version; Firefox gecko.id is a
 *     valid email and firefox-mv2 strict_min_version >= 114.0
 *   - extension JS bundles embed the SHA-256 hex of the CURRENT
 *     apps/web/wasm-pkg/transfer_engine_bg.wasm（防 P0-1：陈旧/被换 WASM 回归）
 *     and carry NO receiver-only payload (airferry_zxing.js/.wasm, SOURCE.sha256)
 *   - receiver build references the real hashed airferry_zxing-*.wasm under
 *     assets/（2.0 经 Vite import 打包），而非过时的根目录/public/ 拷贝
 *   - sender web zip excludes receiver-only assets (airferry_zxing.* / SOURCE.sha256)
 *   - standalone sender/receiver HTML are self-contained (no external
 *     <script src=) and carry their inlined payload markers, and inline
 *     exactly one/two WASM payloads (base64 magic "AGFzbQE" occurrence count:
 *     sender === 1, receiver === 2 —— 重复内联即膨胀，缺失即漏 payload)
 *   - every APK in dist/ carries lib/arm64-v8a/libtransfer_engine.so and
 *     lib/arm64-v8a/libairferry_zxing.so, and EVERY native .so entry under
 *     lib/ (third-party included, e.g. CameraX 的
 *     libimage_processing_util_jni.so) has ELF64 PT_LOAD segments all
 *     aligned to >= 16384（16 KiB 页对齐门禁：Android 15+ 16 KiB 设备拒绝
 *     dlopen 4 KiB 对齐的 .so，表现为扫码端完全扫不出码；只查自有两库
 *     不够——任何一个 4 KiB 对齐的第三方 .so 同样 UnsatisfiedLinkError）
 *   - signed CRX/APK artifacts are required whenever their signing/build
 *     inputs are present (or AIRFERRY_REQUIRE_SIGNED_RELEASE=1)
 *
 * Any failure exits non-zero. This gate must never swallow errors: a failed
 * sub-check is a failed gate, not a "skipped safely".
 *
 * Usage:
 *   node scripts/verify-dist.mjs
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, existsSync, statSync, readdirSync } from "node:fs"
import { inflateRawSync } from "node:zlib"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { readApkManifestVersion } from "./apk-manifest.mjs"

const BUILD_HINT =
  "  提示：本脚本不编译产物——请先构建（如 ./scripts/build-all.sh all，" +
  "或 cd apps/web && npm run build:all；APK 需 cd apps/scanner && ./gradlew :app:assembleRelease），再重跑门禁"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const version = execFileSync(process.execPath, ["scripts/version.mjs", "print"], {
  cwd: root,
  encoding: "utf8",
}).trim()

function requireFile(filePath, label, minBytes = 1) {
  if (!existsSync(filePath)) {
    console.error(`✗ ${label} missing: ${filePath}`)
    console.error(BUILD_HINT)
    process.exit(1)
  }
  const size = statSync(filePath).size
  if (size < minBytes) {
    console.error(`✗ ${label} is unexpectedly small (${size} bytes): ${filePath}`)
    process.exit(1)
  }
  return filePath
}

function hasBash() {
  if (process.platform !== "win32") return true
  try {
    execFileSync("bash", ["--version"], { cwd: root, stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

function runBuildAll(target, options = {}) {
  const isWin = process.platform === "win32"
  const bin = isWin ? "bash" : "./scripts/build-all.sh"
  const args = isWin ? ["./scripts/build-all.sh", target] : [target]
  return execFileSync(bin, args, {
    cwd: root,
    encoding: "utf8",
    ...options,
  })
}

console.log("▶ 1. Version gate check")
// Delegate to the real gate (root Cargo.toml [workspace.package].version is
// the single source of truth; version.mjs checks every declared mirror site).
try {
  execFileSync(process.execPath, ["scripts/version.mjs", "check"], {
    cwd: root,
    encoding: "utf8",
    stdio: "inherit",
  })
} catch {
  console.error("✗ version gate failed (see output above)")
  process.exit(1)
}

console.log("▶ 2. Security gate check (release upload set)")
// Mirror build-all.sh's release_upload_list filter in Node so this safety gate
// is also runnable on Windows hosts that do not have Git Bash installed.
const distDir = path.join(root, "dist")
const versionRe = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const releaseName = new RegExp(`^airferry-.*-v${versionRe}\\.(?:apk|zip|crx|xpi|html)$`)
const uploadFiles = existsSync(distDir)
  ? readdirSync(distDir).filter((name) => releaseName.test(name)).sort()
  : []
// Signing inputs belong in AIRFERRY_SIGNING_DIR (default .airferry-signing),
// never beside release artifacts. Fail closed on all common private-key forms.
const secretFile = /\.(?:pem|key|keystore|jks|p12|pfx)$/i
function findSecretFiles(dir, prefix = "") {
  if (!existsSync(dir)) return []
  const hits = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name)
    if (entry.isDirectory()) hits.push(...findSecretFiles(path.join(dir, entry.name), relative))
    else if (secretFile.test(entry.name)) hits.push(relative)
  }
  return hits
}
const unexpectedSecretFiles = findSecretFiles(distDir)
if (unexpectedSecretFiles.length > 0) {
  console.error(`✗ CRITICAL: unexpected secret/key file(s) in dist/: ${unexpectedSecretFiles.join(", ")}`)
  console.error("  签名输入必须位于 AIRFERRY_SIGNING_DIR（默认 .airferry-signing/），绝不允许出现在 dist/（含符号链接）。")
  process.exit(1)
}
const secretUploadHits = uploadFiles.filter(
  (name) => secretFile.test(name)
)
if (secretUploadHits.length > 0) {
  console.error(`✗ CRITICAL: secret/key file(s) in release upload set: ${secretUploadHits.join(", ")}`)
  process.exit(1)
}
console.log("   dist contains no private-key material; release upload list is safe")

console.log("▶ 3. Package current build to dist/")
// verify-dist is intentionally self-sufficient: CI historically invoked this
// gate before a separate `build-all.sh dist`, which meant it could not verify
// the files that would actually be uploaded. Pack first, then inspect exactly
// that artifact set. The later CI packaging step is harmless/idempotent.
if (hasBash()) {
  try {
    const out = runBuildAll("dist", { stdio: ["ignore", "pipe", "pipe"] })
    if (out.trim()) console.log(out.trim())
  } catch (e) {
    const detail = (e.stderr || e.stdout || e.message || e).toString()
    console.error(`✗ packaging dist failed:\n${detail}`)
    console.error(BUILD_HINT)
    process.exit(1)
  }
} else {
  console.log("   Git Bash not available on Windows; verifying the existing dist/ artifact set")
}

console.log("▶ 4. Packaged artifact completeness check")
const dist = path.join(root, "dist")
const requiredDist = [
  [`airferry-sender-chrome-mv3-v${version}.zip`, "Chrome MV3 zip"],
  [`airferry-sender-chrome-mv2-v${version}.zip`, "Chrome MV2 zip"],
  [`airferry-sender-firefox-mv3-v${version}.xpi`, "Firefox MV3 xpi"],
  [`airferry-sender-firefox-mv2-v${version}.xpi`, "Firefox MV2 xpi"],
  [`airferry-sender-web-v${version}.zip`, "Web sender zip"],
  [`airferry-receiver-web-v${version}.zip`, "Web receiver zip"],
  [`airferry-sender-web-standalone-v${version}.html`, "Standalone sender HTML"],
  [`airferry-receiver-web-standalone-v${version}.html`, "Standalone receiver HTML"],
]
for (const [name, label] of requiredDist) {
  requireFile(path.join(dist, name), label, 64)
}

const signingDir = process.env.AIRFERRY_SIGNING_DIR || path.join(root, ".airferry-signing")
const signingKey = path.join(signingDir, "airferry-extension.pem")
const requireSigned = process.env.AIRFERRY_REQUIRE_SIGNED_RELEASE === "1" || existsSync(signingKey)
if (requireSigned) {
  requireFile(path.join(dist, `airferry-sender-chrome-mv3-v${version}.crx`), "signed Chrome MV3 CRX", 64)
  requireFile(path.join(dist, `airferry-sender-chrome-mv2-v${version}.crx`), "signed Chrome MV2 CRX", 64)
}

const releaseApk = path.join(root, "apps/scanner/app/build/outputs/apk/release/app-release.apk")
if (existsSync(releaseApk)) {
  requireFile(path.join(dist, `airferry-receiver-android-arm64-v${version}.apk`), "release Android APK", 1024)
}
console.log("   packaged artifact set is complete")

console.log("▶ 5. Extension manifest check")
// gecko.id 必须是 email 格式（Firefox 对 extension id 的硬性要求）；
// firefox-mv2 的 strict_min_version 不得低于 114.0（MV2 支持基线）。
const emailRe = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/
for (const target of ["chrome-mv3-prod", "chrome-mv2-prod", "firefox-mv3-prod", "firefox-mv2-prod"]) {
  const manifestPath = path.join(root, "apps/web/build", target, "manifest.json")
  requireFile(manifestPath, `${target} manifest`, 16)
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  if (manifest.version !== version) {
    console.error(`✗ ${target} manifest version mismatch: ${manifest.version} != ${version}`)
    process.exit(1)
  }
  if (target.startsWith("firefox-")) {
    const gecko = manifest.browser_specific_settings?.gecko
    if (!gecko || typeof gecko.id !== "string" || !emailRe.test(gecko.id)) {
      console.error(
        `✗ ${target}: browser_specific_settings.gecko.id 缺失或不是 email 格式: ${JSON.stringify(gecko?.id ?? null)}`
      )
      process.exit(1)
    }
    if (target === "firefox-mv2-prod") {
      const minVersion = Number.parseFloat(gecko.strict_min_version)
      if (!Number.isFinite(minVersion) || minVersion < 114.0) {
        console.error(
          `✗ firefox-mv2-prod: gecko.strict_min_version 必须 >= 114.0（实际: ${gecko.strict_min_version}）`
        )
        process.exit(1)
      }
    }
  }
}
console.log("   extension manifests match current version (Firefox gecko.id/strict_min_version ok)")

console.log("▶ 6. Extension bundle WASM fingerprint & payload hygiene check")
// P0-1 门禁：扩展 JS bundle 必须内嵌当前 wasm-pkg/transfer_engine_bg.wasm 的
// 64 位 SHA-256 hex（build-ext.cjs 经 __WASM_TRANSFER_ENGINE_SHA256__ define
// 注入）。缺失即意味着 bundle 打进了陈旧/被替换的 WASM——发布即事故。
const wasmPkgFile = path.join(root, "apps/web/wasm-pkg/transfer_engine_bg.wasm")
requireFile(wasmPkgFile, "wasm-pkg transfer_engine_bg.wasm", 1024)
const wasmSha256Hex = createHash("sha256").update(readFileSync(wasmPkgFile)).digest("hex")
// 接收端专用资产：发送端扩展构建（options 页）绝不应带入。
const receiverOnlyPayloads = ["airferry_zxing.js", "airferry_zxing.wasm", "SOURCE.sha256"]
function walkFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(p))
    else out.push(p)
  }
  return out
}
for (const target of ["chrome-mv3-prod", "chrome-mv2-prod", "firefox-mv3-prod", "firefox-mv2-prod"]) {
  const dir = path.join(root, "apps/web/build", target)
  if (!existsSync(dir)) {
    console.error(`✗ ${target} build directory missing: ${dir}`)
    console.error(BUILD_HINT)
    process.exit(1)
  }
  const files = walkFiles(dir)
  const jsFiles = files.filter((f) => f.endsWith(".js"))
  if (jsFiles.length === 0) {
    console.error(`✗ ${target}: no JS bundle found under ${dir}`)
    process.exit(1)
  }
  let fingerprintHit = false
  for (const f of jsFiles) {
    if (readFileSync(f, "utf8").includes(wasmSha256Hex)) {
      fingerprintHit = true
      break
    }
  }
  if (!fingerprintHit) {
    console.error(
      `✗ ${target}: JS bundle 未内嵌当前 transfer_engine WASM 的 SHA-256（${wasmSha256Hex.slice(0, 16)}…）——疑似 P0-1 陈旧 WASM 回归；请重跑 cd apps/web && npm run build:ext`
    )
    process.exit(1)
  }
  for (const f of files) {
    const base = path.basename(f)
    if (receiverOnlyPayloads.includes(base)) {
      console.error(`✗ ${target}: 接收端专用资产泄漏进扩展构建: ${path.relative(root, f)}`)
      process.exit(1)
    }
    if (/\.(?:js|json|html|css|mjs)$/.test(base)) {
      const text = readFileSync(f, "utf8")
      for (const banned of receiverOnlyPayloads) {
        if (text.includes(banned)) {
          console.error(
            `✗ ${target}: ${path.relative(root, f)} 引用了接收端专用资产 "${banned}"（发送端扩展构建不得包含）`
          )
          process.exit(1)
        }
      }
    }
  }
}
console.log("   extension bundles embed the current WASM fingerprint and carry no receiver-only payload")

/**
 * Minimal ZIP reader: central-directory walk + stored/deflate entry extraction.
 * Enough to assert what an uploaded artifact actually contains (and to read
 * APK native libs for the ELF alignment gate) without an unzip binary.
 * Throws on malformed input / ZIP64 / unsupported compression methods.
 */
function readZip(file) {
  const buf = readFileSync(file)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error(`no end-of-central-directory record in ${file}`)
  const count = buf.readUInt16LE(eocd + 10)
  if (count === 0xffff) throw new Error(`ZIP64 central directory not supported by checker: ${file}`)
  let offset = buf.readUInt32LE(eocd + 16)
  const entries = new Map()
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`bad central-directory header at ${offset} in ${file}`)
    }
    const method = buf.readUInt16LE(offset + 10)
    const csize = buf.readUInt32LE(offset + 20)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localHeaderOffset = buf.readUInt32LE(offset + 42)
    const name = buf.toString("utf8", offset + 46, offset + 46 + nameLen)
    entries.set(name, { method, csize, localHeaderOffset })
    offset += 46 + nameLen + extraLen + commentLen
  }
  return { buf, entries }
}

/** Entry names of a classic (non-ZIP64) zip file. Throws on malformed input. */
function listZipEntries(file) {
  return [...readZip(file).entries.keys()]
}

/** Extract one zip entry (stored or deflate). Returns null when absent. */
function readZipEntry(file, zip, name) {
  const meta = zip.entries.get(name)
  if (!meta) return null
  const { buf } = zip
  if (buf.readUInt32LE(meta.localHeaderOffset) !== 0x04034b50) {
    throw new Error(`bad local header for ${name} in ${file}`)
  }
  const nameLen = buf.readUInt16LE(meta.localHeaderOffset + 26)
  const extraLen = buf.readUInt16LE(meta.localHeaderOffset + 28)
  const start = meta.localHeaderOffset + 30 + nameLen + extraLen
  const raw = buf.subarray(start, start + meta.csize)
  if (meta.method === 0) return Buffer.from(raw)
  if (meta.method === 8) return inflateRawSync(raw)
  throw new Error(`unsupported ZIP compression method ${meta.method} for ${name} in ${file}`)
}

/**
 * Pure-Node ELF64 parser: minimum alignment across all PT_LOAD segments.
 * Android 15+ 16 KiB-page 设备的内核拒绝 dlopen 只有 4 KiB 对齐 LOAD 段的
 * .so（UnsatisfiedLinkError → 所有 QR 解码静默失败），发布门禁必须拦得住。
 */
function elf64MinLoadAlign(data, label) {
  if (data.length < 64 || data.toString("latin1", 0, 4) !== "\x7fELF") {
    throw new Error(`${label}: not an ELF file`)
  }
  if (data[4] !== 2) throw new Error(`${label}: not ELF64 (EI_CLASS=${data[4]})`)
  if (data[5] !== 1) throw new Error(`${label}: not little-endian (EI_DATA=${data[5]})`)
  const phoff = Number(data.readBigUInt64LE(32))
  const phentsize = data.readUInt16LE(54)
  const phnum = data.readUInt16LE(56)
  if (phentsize < 56) throw new Error(`${label}: invalid ELF64 program-header size ${phentsize}`)
  let minAlign = Infinity
  let loadCount = 0
  for (let i = 0; i < phnum; i++) {
    const ph = phoff + i * phentsize
    if (ph + 56 > data.length) throw new Error(`${label}: program header ${i} out of bounds`)
    if (data.readUInt32LE(ph) !== 1) continue // PT_LOAD only
    const align = Number(data.readBigUInt64LE(ph + 48))
    if (align < minAlign) minAlign = align
    loadCount++
  }
  if (loadCount === 0) throw new Error(`${label}: ELF has no PT_LOAD segments`)
  return minAlign
}

// Recompute after packaging (the pre-package uploadFiles list may be stale),
// then inspect every ZIP-based upload for accidentally bundled key material.
// Checking only dist/'s top-level filenames misses a private key copied into a
// web/extension/publish tree and subsequently hidden inside the archive.
const packagedUploads = readdirSync(dist).filter((name) => releaseName.test(name)).sort()
for (const name of packagedUploads.filter((name) => /\.(?:zip|xpi|apk)$/i.test(name))) {
  try {
    const secretEntries = listZipEntries(path.join(dist, name)).filter((entry) =>
      secretFile.test(entry)
    )
    if (secretEntries.length > 0) {
      console.error(`✗ CRITICAL: ${name} contains private-key file(s): ${secretEntries.join(", ")}`)
      process.exit(1)
    }
  } catch (e) {
    console.error(`✗ release archive is unreadable (${name}): ${e.message}`)
    process.exit(1)
  }
}
console.log("   packaged archives contain no private-key filenames")

console.log("▶ 7. Receiver FAST ZXing payload check (Vite-bundled assets, not stale copies)")
try {
  execFileSync(
    process.execPath,
    ["scripts/fastzxing-fingerprint.mjs", "check", "apps/web/src/fastzxing"],
    { cwd: root, stdio: "inherit" }
  )
} catch {
  console.error("✗ FAST ZXing artifact does not match the checked-in decoder source")
  process.exit(1)
}
const receiverDist = path.join(root, "apps/web/dist-receiver")
requireFile(path.join(receiverDist, "receiver.html"), "receiver.html", 64)
// 陈旧布局门禁：v1 管线曾把 public/ 的 airferry_zxing.* / SOURCE.sha256 原样
// 拷进产物根目录；2.0 经 Vite import 打包（hashed 进 assets/）。根目录出现
// 这些拷贝说明旧管线残留（白白多带数 MB 且可能加载错后端），直接拒绝。
for (const stale of ["airferry_zxing.js", "airferry_zxing.wasm", "SOURCE.sha256"]) {
  if (existsSync(path.join(receiverDist, stale))) {
    console.error(
      `✗ stale receiver-only copy at dist-receiver/${stale} — 2.0 的 FAST ZXing 经 Vite import 打包进 assets/；请重跑 cd apps/web && npm run build:receiver（prepare-wasm 会清理 public/ 陈旧拷贝）`
    )
    process.exit(1)
  }
}
// 实际被 import 的 airferry_zxing-*.wasm 必须存在于 assets/（而非根目录拷贝）。
const assetsDir = path.join(receiverDist, "assets")
if (!existsSync(assetsDir)) {
  console.error(`✗ dist-receiver/assets/ missing: ${assetsDir}`)
  console.error(BUILD_HINT)
  process.exit(1)
}
const zxingWasmRefRe = /airferry_zxing-[A-Za-z0-9_-]+\.wasm/g
const referencedWasm = new Set()
let decoderEntrySeen = false
for (const f of readdirSync(assetsDir)) {
  if (!f.endsWith(".js")) continue
  const text = readFileSync(path.join(assetsDir, f), "utf8")
  for (const m of text.matchAll(zxingWasmRefRe)) referencedWasm.add(m[0])
  if (text.includes("_airferry_wasm_decode_multi_y")) decoderEntrySeen = true
}
if (referencedWasm.size === 0) {
  console.error("✗ dist-receiver/assets/*.js 未发现任何 airferry_zxing-*.wasm import——接收端构建没有打包 FAST ZXing 后端")
  process.exit(1)
}
if (!decoderEntrySeen) {
  console.error("✗ dist-receiver/assets JS 未暴露 _airferry_wasm_decode_multi_y（FAST ZXing 解码入口）")
  process.exit(1)
}
for (const name of referencedWasm) {
  requireFile(path.join(assetsDir, name), `bundled FAST ZXing wasm ${name}`, 64 * 1024)
}
// …and the artifact actually uploaded: the receiver zip must carry the same
// hashed payload inside it (a build-tree check alone would false-pass on a
// divergent pack).
const receiverZip = path.join(dist, `airferry-receiver-web-v${version}.zip`)
let receiverZipEntries
try {
  receiverZipEntries = listZipEntries(receiverZip)
} catch (e) {
  console.error(`✗ receiver-web zip is unreadable: ${e.message}`)
  process.exit(1)
}
for (const name of referencedWasm) {
  if (!receiverZipEntries.some((n) => n === name || n.endsWith(`/assets/${name}`) || n === `assets/${name}`)) {
    console.error(`✗ receiver-web zip does not contain the bundled FAST ZXing asset assets/${name}`)
    process.exit(1)
  }
}
console.log(`   FAST ZXing payload bundled (assets/: ${[...referencedWasm].join(", ")}) and present in receiver zip`)

console.log("▶ 8. Sender web zip payload hygiene check")
// 发送端 zip 不得携带接收端专用资产（airferry_zxing.* 或 SOURCE.sha256）：
// 它们只被接收端 receiver.html 的 qr-decode worker 使用。
const senderZip = path.join(dist, `airferry-sender-web-v${version}.zip`)
let senderZipEntries
try {
  senderZipEntries = listZipEntries(senderZip)
} catch (e) {
  console.error(`✗ sender-web zip is unreadable: ${e.message}`)
  process.exit(1)
}
for (const entry of senderZipEntries) {
  const base = entry.split("/").pop()
  if (base.startsWith("airferry_zxing") || base === "SOURCE.sha256") {
    console.error(`✗ sender-web zip contains receiver-only payload: ${entry}`)
    process.exit(1)
  }
}
console.log("   sender web zip carries no receiver-only payload (airferry_zxing.* / SOURCE.sha256)")

console.log("▶ 9. Standalone HTML check (sender + receiver)")
// Two independent conditions per document: the payload markers are present, and
// the page is self-contained (no external <script src=...> — everything inline).
// Note: `__AIRFERRY_STANDALONE__` legitimately survives as a runtime global
// flag (`globalThis.__AIRFERRY_STANDALONE__ = true`), so its presence is NOT
// a substitution failure. The __WASM_TRANSFER_ENGINE__ / __WORKER_CODE__ /
// __*_WORKER_CODE__ globals likewise survive as runtime assignment sites.
//
// WASM 魔数防膨胀："AGFzbQE" 是 WASM 头（\0asm + version 1）的 base64 前缀，
// 每个内联的 .wasm 负载恰好贡献一次。新单文件管线要求每个二进制负载全文
// 档只内联一份：发送端 = 1（transfer_engine，页面与 Blob worker 共享同一份
// __WASM_TRANSFER_ENGINE__）；接收端 = 2（transfer_engine + FAST ZXing）。
// 计数多于期望 = 同一 WASM 被重复内联（单文件体积无谓膨胀）；少于期望 =
// 有负载根本没打进来。
const WASM_MAGIC = "AGFzbQE"
function countWasmMagic(doc) {
  return doc.split(WASM_MAGIC).length - 1
}
const senderStandaloneChecks = [
  ["build tree", path.join(root, "apps/web/dist-standalone/index.html")],
  ["uploaded artifact", path.join(dist, `airferry-sender-web-standalone-v${version}.html`)],
]
const senderMarkers = ["AirFerry", "__WASM_TRANSFER_ENGINE__", "__WORKER_CODE__"]
for (const [label, file] of senderStandaloneChecks) {
  requireFile(file, `standalone sender HTML (${label})`, 1024)
  const doc = readFileSync(file, "utf8")
  if (doc.includes("<script src=")) {
    console.error(`✗ standalone sender HTML (${label}) is not self-contained: external <script src= found`)
    process.exit(1)
  }
  for (const marker of senderMarkers) {
    if (!doc.includes(marker)) {
      console.error(`✗ standalone sender HTML (${label}) missing inlined payload marker: ${marker}`)
      process.exit(1)
    }
  }
  const wasmCopies = countWasmMagic(doc)
  if (wasmCopies !== 1) {
    console.error(
      `✗ standalone sender HTML (${label}): WASM 魔数 "${WASM_MAGIC}" 出现 ${wasmCopies} 次（期望恰好 1）——${
        wasmCopies > 1 ? "同一 WASM 被重复内联，单文件体积膨胀" : "transfer_engine WASM 负载缺失"
      }`
    )
    process.exit(1)
  }
}
const receiverStandaloneChecks = [
  ["build tree", path.join(root, "apps/web/dist-receiver-standalone/index.html")],
  ["uploaded artifact", path.join(dist, `airferry-receiver-web-standalone-v${version}.html`)],
]
const receiverMarkers = [
  "__WASM_TRANSFER_ENGINE__",
  "_airferry_wasm_decode_multi_y",
  "__ZXING_FAST_WASM__",
  "__RECEIVE_WORKER_CODE__",
  "__QR_WORKER_CODE__",
]
for (const [label, file] of receiverStandaloneChecks) {
  requireFile(file, `standalone receiver HTML (${label})`, 1024)
  const doc = readFileSync(file, "utf8")
  if (doc.includes("<script src=")) {
    console.error(`✗ standalone receiver HTML (${label}) is not self-contained: external <script src= found`)
    process.exit(1)
  }
  for (const marker of receiverMarkers) {
    if (!doc.includes(marker)) {
      console.error(`✗ standalone receiver HTML (${label}) missing inlined payload marker: ${marker}`)
      process.exit(1)
    }
  }
  const wasmCopies = countWasmMagic(doc)
  if (wasmCopies !== 2) {
    console.error(
      `✗ standalone receiver HTML (${label}): WASM 魔数 "${WASM_MAGIC}" 出现 ${wasmCopies} 次（期望恰好 2：transfer_engine + FAST ZXing）——${
        wasmCopies > 2 ? "同一 WASM 被重复内联，单文件体积膨胀" : "有 WASM 负载缺失"
      }`
    )
    process.exit(1)
  }
}
console.log("   standalone HTML ok (sender + receiver; build tree + uploaded artifacts; wasm payload count 1/2)")

console.log("▶ 10. APK internal version & 16 KiB page-alignment gate (AndroidManifest.xml + ALL lib/*/*.so)")
// dist/ 中存在 .apk 时：
//   (a) 解析 APK 内部二进制 AndroidManifest.xml，核对 versionName 与 versionCode
//       与当前 Cargo.toml / scripts/version.mjs 完全一致——防止旧 APK 仅靠改名蒙混过关；
//   (b) APK 内全部 lib/<abi>/*.so 条目——自有 libtransfer_engine.so / libairferry_zxing.so
//       （必须在位）以及 CameraX 等第三方预编译库（如 libimage_processing_util_jni.so）——
//       的所有 PT_LOAD 段必须 p_align >= 16384。
const expectedVersionCode = Number.parseInt(
  execFileSync(process.execPath, ["scripts/version.mjs", "print-code"], {
    cwd: root,
    encoding: "utf8",
  }).trim(),
  10
)
const APK_MIN_ALIGN = 16384
const APK_REQUIRED_LIBS = [
  "lib/arm64-v8a/libtransfer_engine.so",
  "lib/arm64-v8a/libairferry_zxing.so",
]
const APK_NATIVE_LIB_RE = /^lib\/[^/]+\/[^/]+\.so$/
const apkFiles = existsSync(dist)
  ? readdirSync(dist).filter((name) => name.toLowerCase().endsWith(".apk")).sort()
  : []
if (apkFiles.length === 0) {
  console.log("   no APK in dist/; alignment gate has nothing to check (build one via ./scripts/build-all.sh scanner if an APK release is expected)")
}
for (const apkName of apkFiles) {
  const apkPath = path.join(dist, apkName)
  let manifestVer
  try {
    manifestVer = readApkManifestVersion(apkPath)
  } catch (e) {
    console.error(`✗ ${apkName}: failed to read AndroidManifest.xml version: ${e.message}`)
    process.exit(1)
  }
  if (manifestVer.versionName !== version || manifestVer.versionCode !== expectedVersionCode) {
    console.error(
      `✗ ${apkName}: APK 内部 AndroidManifest.xml 版本不匹配——` +
        `实测 versionName="${manifestVer.versionName}" / versionCode=${manifestVer.versionCode}，` +
        `期望 versionName="${version}" / versionCode=${expectedVersionCode}（疑似未重新构建 Release APK）`
    )
    process.exit(1)
  }
  console.log(
    `   ${apkName} AndroidManifest.xml: versionName="${manifestVer.versionName}", versionCode=${manifestVer.versionCode} (matches v${version})`
  )
  let zip
  try {
    zip = readZip(apkPath)
  } catch (e) {
    console.error(`✗ ${apkName} is unreadable: ${e.message}`)
    process.exit(1)
  }
  // 自有两库必须在位：缺失说明打包链路断了，对齐门禁也无从谈起。
  for (const lib of APK_REQUIRED_LIBS) {
    if (!zip.entries.has(lib)) {
      console.error(`✗ ${apkName} missing native lib ${lib}（16 KiB 页对齐门禁无法运行；APK 缺原生库本身即不可发布）`)
      process.exit(1)
    }
  }
  const nativeLibs = [...zip.entries.keys()].filter((name) => APK_NATIVE_LIB_RE.test(name)).sort()
  if (nativeLibs.length === 0) {
    console.error(`✗ ${apkName}: no lib/*/*.so entries found — APK 打包链路异常`)
    process.exit(1)
  }
  for (const lib of nativeLibs) {
    let data
    try {
      data = readZipEntry(apkPath, zip, lib)
    } catch (e) {
      console.error(`✗ ${apkName}: cannot extract ${lib}: ${e.message}`)
      process.exit(1)
    }
    let minAlign
    try {
      minAlign = elf64MinLoadAlign(data, `${apkName} :: ${lib}`)
    } catch (e) {
      console.error(`✗ ${e.message}`)
      process.exit(1)
    }
    if (minAlign < APK_MIN_ALIGN) {
      console.error(
        `✗ ${apkName} ${lib}: 最小 PT_LOAD p_align = ${minAlign} < ${APK_MIN_ALIGN}（16 KiB）——Android 15+ 16 KiB 页设备会拒绝加载（UnsatisfiedLinkError → 扫码全灭）。自有库请检查 compileRustJni 的 RUSTFLAGS（-C link-args=-Wl,-z,max-page-size=16384）与 cpp/CMakeLists.txt 的 add_link_options；第三方库请升级到官方声明 16 KiB 对齐的版本（如 CameraX ≥ 1.4.1）`
      )
      process.exit(1)
    }
    console.log(`   ${apkName} ${lib}: all PT_LOAD p_align >= ${APK_MIN_ALIGN} (min ${minAlign})`)
  }
}

console.log("✅ All dist verification checks passed.")