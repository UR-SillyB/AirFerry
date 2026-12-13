/**
 * Prepare WASM assets for the web builds.
 *
 *  1. `apps/web/wasm-pkg/` — the single scalar Rust WASM produced by
 *     `wasm-pack` (wasm-bindgen 0.2.92, Chrome 87 → current).
 *
 *  2. FAST ZXing-C++ backend integrity check (`src/fastzxing/airferry_zxing.js`
 *     + `.wasm`). The 2.0 receiver imports these through Vite
 *     (`@/fastzxing/...` + `?url`), so they are BUNDLED — they are NOT copied
 *     into `public/` anymore. The old public/ copies were v1 leftovers that
 *     silently polluted every dist/ (sender), dist-receiver/ and extension
 *     build with ~megabytes of unused receiver payload; stale ones found in
 *     public/ are removed here.
 *
 * Run via `predev`/`prebuild`. Idempotent.
 *
 * `--sender-only`: pure sender targets (sender page, sender standalone build,
 * browser-extension bundles) never import FAST ZXing, so the receiver-only
 * fingerprint/file checks are skipped — sender builds must not require the
 * Emscripten-produced receiver artifacts. The wasm-pkg verification and the
 * stale public/ cleanup always run in both modes.
 */
const fs = require("fs")
const path = require("path")
const { execFileSync } = require("child_process")

const senderOnly = process.argv.includes("--sender-only")

const webRoot = path.resolve(__dirname, "..")
const wasmPkgDir = path.join(webRoot, "wasm-pkg")
const wasmPkgGlue = path.join(wasmPkgDir, "transfer_engine.js")
const wasmPkgBinary = path.join(wasmPkgDir, "transfer_engine_bg.wasm")

if (!fs.existsSync(wasmPkgGlue) || !fs.existsSync(wasmPkgBinary)) {
  console.error(
    "\n✖ wasm-pkg/ is incomplete. Build it first with: " +
      "cd apps/web && npm install && npm run wasm\n"
  )
  process.exit(1)
}
console.log("[prepare-wasm] wasm-pkg verified")

const fastFiles = ["airferry_zxing.js", "airferry_zxing.wasm", "SOURCE.sha256"]
const fastzxingDir = path.join(webRoot, "src", "fastzxing")

if (!senderOnly) {
  // Verify the self-compiled FAST ZXing-C++ backend fingerprint (src/fastzxing/).
  // Produced by scripts/build-fastzxing.sh; consumed by the QR decode worker
  // through Vite imports — never copied to public/.
  try {
    execFileSync(
      process.execPath,
      [path.resolve(webRoot, "../../scripts/fastzxing-fingerprint.mjs"), "check", fastzxingDir],
      { stdio: "inherit" }
    )
  } catch {
    process.exit(1)
  }
  for (const f of fastFiles) {
    if (!fs.existsSync(path.join(fastzxingDir, f))) {
      console.error(
        `\n✖ FAST ZXing backend missing: ${f}. ` +
          "The web receiver is FAST-only. " +
          "Run scripts/build-fastzxing.sh (requires Emscripten 3.1.64; artifacts are cached).\n"
      )
      process.exit(1)
    }
  }
} else {
  console.log("[prepare-wasm] sender-only: skipping FAST ZXing receiver checks")
}

// Remove stale v1-era copies from public/: nothing consumes them anymore and
// Vite's publicDir copy would ship them into sender/receiver/extension dists.
const publicDir = path.join(webRoot, "public")
let staleRemoved = false
for (const f of fastFiles) {
  const stale = path.join(publicDir, f)
  if (fs.existsSync(stale)) {
    try {
      fs.unlinkSync(stale)
      staleRemoved = true
    } catch {
      /* best-effort */
    }
  }
}
if (staleRemoved) {
  console.log("[prepare-wasm] removed stale public/airferry_zxing.* copies (now bundled via src/fastzxing)")
}

console.log("[prepare-wasm] ready")
