/**
 * Post-build: inline the Vite standalone-receiver output into a single
 * self-contained `index.html` that runs when double-clicked under `file://`.
 *
 * Input  (dist-receiver-standalone/):
 *   index.js                          — IIFE main bundle (receiver UI)
 *   *.css                             — styles
 *   assets/receive.worker-*.js        — receive worker chunk
 *   assets/qr-decode.worker-*.js      — QR decode worker chunk
 *   assets/yplane.worker-*.js         — Y-plane extraction worker chunk
 * Input  (repo):
 *   wasm-pkg/transfer_engine_bg.wasm  — inlined into the receive worker
 *   src/fastzxing/airferry_zxing.js   — FAST ZXing glue (inlined into the QR worker)
 *   src/fastzxing/airferry_zxing.wasm — FAST ZXing wasm (base64, QR worker)
 *   public/favicon-receiver.png       — data-URL favicon
 *
 * Output (dist-receiver-standalone/index.html):
 *   One HTML file with:
 *     globalThis.__AIRFERRY_STANDALONE__   = true
 *     globalThis.__RECEIVE_WORKER_CODE__   = "<receive worker + wasm prelude>"
 *     globalThis.__QR_WORKER_CODE__        = "<qr worker + zxing prelude>"
 *     globalThis.__YPLANE_WORKER_CODE__    = "<yplane worker>"
 *   Each binary asset appears EXACTLY ONCE in the document: the transfer
 *   engine wasm base64 lives only inside __RECEIVE_WORKER_CODE__, the FAST
 *   ZXing glue/wasm only inside __QR_WORKER_CODE__ (2.0 is FAST-only — there
 *   is no zxing_reader/wasm-zstd/lzma payload anymore).
 *
 * Worker loading: ReceivePage starts these strings as CLASSIC Blob workers
 * (IIFE chunks). Chrome 158+ rejects `{ type: "module" }` Blob workers under
 * `file://` ("Refused to cross-origin redirects of the top-level worker
 * script"), whereas classic Blob workers work across Chrome 87–158+ under
 * `file://`; the workers never fetch a sibling file.
 *
 * Safety gates: every worker chunk must parse as a CLASSIC script (`vm.Script`:
 * a stray top-level import/export or `import.meta` would SyntaxError inside a
 * classic Blob worker); the emitted HTML is asserted self-contained; dead
 * `data:application/wasm;base64,...` literals (Vite's ?url / Emscripten
 * locateFile fallbacks, unreachable under file:// where the
 * __WASM_TRANSFER_ENGINE__ / __ZXING_FAST_WASM__ globals always win) are
 * stripped, and the final HTML must carry EXACTLY TWO wasm magic copies
 * (AGFzbQE): transfer_engine + FAST ZXing. See stripDeadWasmDataUrls().
 */
const fs = require("fs")
const path = require("path")
const vm = require("vm")

const root = path.resolve(__dirname, "..")
const outDir = path.join(root, "dist-receiver-standalone")
const assetsDir = path.join(outDir, "assets")

function fail(message) {
  console.error(`\n✖ ${message}\n`)
  process.exit(1)
}

// Vite inlines every wasm reference that is unreachable under file:// — the
// wasm-bindgen glue's `new URL('..._bg.wasm', import.meta.url)` fallback,
// loader.ts's `?url` fetch fallback and the Emscripten locateFile fallback —
// into dead `data:application/wasm;base64,...` literals baked into the main
// bundle and the worker chunks (~1.3 MB / ~1.1 MB of base64 each; the
// 2nd-round audit found the 7.6 MB HTML carrying 6 copies). Standalone ALWAYS
// initializes from the single __WASM_TRANSFER_ENGINE__ / __ZXING_FAST_WASM__
// prelude payloads, so these literals can never execute: replace each quoted
// literal with "" (valid JS) so the document carries exactly two wasm copies.
const WASM_DATA_URL_LITERAL = /["']data:application\/wasm;base64,[A-Za-z0-9+/=]+["']/g

function stripDeadWasmDataUrls(code, label) {
  const name = typeof label === "string" ? label : path.basename(label)
  const stripped = code.replace(WASM_DATA_URL_LITERAL, '""')
  if (/data:application\/wasm;base64/.test(stripped)) {
    fail(
      `Dead wasm data-URL literal survived stripping in ${name} — the ` +
        "dedup regex no longer matches Vite's emitted form; fix " +
        "WASM_DATA_URL_LITERAL before shipping (duplicate wasm would " +
        "bloat the single-file HTML)."
    )
  }
  return stripped
}

function findOne(dir, pattern, label) {
  const name = fs.existsSync(dir)
    ? fs.readdirSync(dir).find((entry) => pattern.test(entry))
    : undefined
  if (!name) fail(`Missing ${label} in ${path.relative(root, dir)}`)
  return path.join(dir, name)
}

const mainJs = path.join(outDir, "index.js")
if (!fs.existsSync(mainJs)) {
  fail(
    'Missing dist-receiver-standalone/index.js — run "vite build --config vite.receiver-standalone.config.ts" first.'
  )
}
const cssFile = findOne(outDir, /\.css$/, "main CSS")
const receiveWorker = findOne(assetsDir, /^receive\.worker-.*\.js$/, "receive worker chunk")
const qrWorker = findOne(assetsDir, /^qr-decode\.worker-.*\.js$/, "QR worker chunk")
const yplaneWorker = findOne(assetsDir, /^yplane\.worker-.*\.js$/, "yplane worker chunk")

const transferWasm = path.join(root, "wasm-pkg", "transfer_engine_bg.wasm")
if (!fs.existsSync(transferWasm)) {
  fail("Missing apps/web/wasm-pkg/transfer_engine_bg.wasm — run prepare-wasm.cjs first.")
}
const fastJs = path.join(root, "src", "fastzxing", "airferry_zxing.js")
const fastWasm = path.join(root, "src", "fastzxing", "airferry_zxing.wasm")
for (const f of [fastJs, fastWasm]) {
  if (!fs.existsSync(f)) {
    fail(
      `Missing ${path.relative(root, f)} — the 2.0 receiver is FAST-only. ` +
        "Run scripts/build-fastzxing.sh (Emscripten 3.1.64; artifacts are cached)."
    )
  }
}
const favicon = path.join(root, "public", "favicon-receiver.png")

function sanitizeWorkerChunk(file) {
  // Replace any Vite/Emscripten `import.meta.url` expressions with a literal
  // string so the classic Blob worker parses cleanly under file://.
  const raw = fs.readFileSync(file, "utf8").replace(/import\.meta\.url/g, '"blob:standalone"')
  return stripDeadWasmDataUrls(raw, file)
}

const receiveRaw = sanitizeWorkerChunk(receiveWorker)
const qrRaw = sanitizeWorkerChunk(qrWorker)
const yplaneRaw = sanitizeWorkerChunk(yplaneWorker)

/** Real parser gate: every worker chunk must parse as a CLASSIC script
 * (`vm.Script`). Any stray top-level `import`/`export` or `import.meta`
 * would SyntaxError inside the classic Blob worker under file://. */
function assertParsesAsClassicScript(label, code) {
  try {
    // eslint-disable-next-line no-new
    new vm.Script(code, { filename: `${label}.worker.js` })
  } catch (err) {
    fail(
      `${label} worker chunk is not classic-script parseable (${err.message}). ` +
        "A top-level import/export or import.meta leaked into the worker chunk — " +
        "check vite.receiver-standalone.config.ts (worker.format: 'iife')."
    )
  }
}

for (const [label, code] of [
  ["receive", receiveRaw],
  ["qr-decode", qrRaw],
  ["yplane", yplaneRaw],
]) {
  assertParsesAsClassicScript(label, code)
}
if (!qrRaw.includes("_airferry_wasm_decode_multi_y")) {
  fail(
    "qr-decode worker chunk does not contain bundled FAST ZXing glue (_airferry_wasm_decode_multi_y)."
  )
}

const b64 = (file) => fs.readFileSync(file).toString("base64")

const transferWasmB64 = b64(transferWasm)
const fastWasmB64 = b64(fastWasm)

// The worker preludes are evaluated before the bundled classic IIFE worker
// code. Each binary asset is materialized exactly once across the whole HTML.
const receiveCode = [
  "globalThis.__AIRFERRY_STANDALONE__=true;",
  `globalThis.__WASM_TRANSFER_ENGINE__=${JSON.stringify(transferWasmB64)};`,
  receiveRaw,
].join("\n")

const qrCode = [
  "globalThis.__AIRFERRY_STANDALONE__=true;",
  `globalThis.__ZXING_FAST_WASM__=${JSON.stringify(fastWasmB64)};`,
  qrRaw,
].join("\n")

const yplaneCode = ["globalThis.__AIRFERRY_STANDALONE__=true;", yplaneRaw].join("\n")

const mainJsCode = stripDeadWasmDataUrls(fs.readFileSync(mainJs, "utf8"), "index.js")
const cssCode = fs.readFileSync(cssFile, "utf8")
const faviconTag = fs.existsSync(favicon)
  ? `<link rel="icon" type="image/png" href="data:image/png;base64,${b64(favicon)}">`
  : ""

function escapeForInlineScript(code) {
  return code.replace(/<\/script>/gi, "<\\/script>").replace(/<!--/g, "<\\!--")
}

const prelude = [
  // Keep bundled deps that reference process.env from throwing under file://.
  `globalThis.process=globalThis.process||{env:{NODE_ENV:"production"}};`,
  `globalThis.__AIRFERRY_STANDALONE__=true;`,
  `globalThis.__RECEIVE_WORKER_CODE__=${JSON.stringify(receiveCode)};`,
  `globalThis.__QR_WORKER_CODE__=${JSON.stringify(qrCode)};`,
  `globalThis.__YPLANE_WORKER_CODE__=${JSON.stringify(yplaneCode)};`,
].join("\n")

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="description" content="用摄像头或屏幕捕获扫描 AirFerry 二维码视频流，无网接收文件。单文件版，双击即可运行（Chrome / Edge）。">
${faviconTag}
<title>AirFerry 接收端 · 单文件版</title>
<style>
${cssCode}
</style>
</head>
<body>
<div id="root"></div>
<script>
${escapeForInlineScript(prelude)}
${escapeForInlineScript(mainJsCode)}
</script>
</body>
</html>
`

// Output self-check: the deliverable must be truly self-contained and carry
// every inlined asset exactly where the runtime expects it.
if (/<script[^>]+\bsrc\s*=/i.test(html)) {
  fail("Self-check failed: emitted HTML contains an external <script src=> reference")
}
for (const marker of [
  "__RECEIVE_WORKER_CODE__",
  "__QR_WORKER_CODE__",
  "__YPLANE_WORKER_CODE__",
  "_airferry_wasm_decode_multi_y",
  "__ZXING_FAST_WASM__",
]) {
  if (!html.includes(marker)) {
    fail(`Self-check failed: emitted HTML lacks ${marker}`)
  }
}
// NOTE: the payload sits inside the JSON-encoded __RECEIVE_WORKER_CODE__
// string, so its quotes appear backslash-escaped in the HTML.
if (!/__WASM_TRANSFER_ENGINE__=\\?"[A-Za-z0-9+/=]{1024,}/.test(html)) {
  fail(
    "Self-check failed: emitted HTML lacks a non-empty __WASM_TRANSFER_ENGINE__ base64 payload"
  )
}
// The base64 payload must appear exactly ONCE (no duplicated wasm copy).
const wasmCopies = html.match(/__WASM_TRANSFER_ENGINE__=/g)?.length ?? 0
if (wasmCopies !== 1) {
  fail(`Self-check failed: __WASM_TRANSFER_ENGINE__ appears ${wasmCopies} times (expected 1)`)
}
// Hard dedup gate (2nd-round audit): the receiver HTML must carry EXACTLY
// TWO wasm copies — the prelude's __WASM_TRANSFER_ENGINE__ (transfer engine)
// and __ZXING_FAST_WASM__ (FAST ZXing). AGFzbQE is the base64 encoding of
// the wasm magic (\0asm\x01); anything above 2 means a dead
// data:application/wasm base64 literal leaked back into a bundle/worker.
const wasmMagicCopies = (html.match(/AGFzbQE/g) || []).length
if (wasmMagicCopies !== 2) {
  fail(
    `Self-check failed: final HTML contains ${wasmMagicCopies} wasm copies ` +
      "(AGFzbQE magic), expected exactly 2 (transfer_engine + FAST ZXing) — " +
      "dead data:application/wasm base64 literals leaked into a " +
      "bundle/worker chunk."
  )
}

const outHtml = path.join(outDir, "index.html")
fs.writeFileSync(outHtml, html)

// Remove intermediates so the directory holds the single deliverable.
for (const f of [mainJs, cssFile, path.join(outDir, "SOURCE.sha256")]) {
  try {
    fs.unlinkSync(f)
  } catch {
    /* already absent */
  }
}
for (const f of [
  "airferry_zxing.js",
  "airferry_zxing.wasm",
  "favicon-receiver.png",
  "favicon-sender.png",
  "wasm-zstd.wasm",
  "zxing_reader.wasm",
]) {
  try {
    fs.unlinkSync(path.join(outDir, f))
  } catch {
    /* already absent */
  }
}
try {
  fs.rmSync(assetsDir, { recursive: true, force: true })
} catch {
  /* already absent */
}

const kb = (bytes) => (bytes / 1024).toFixed(0)
console.log("\n✓ Receiver standalone single-file HTML written:")
console.log(`    ${path.relative(root, outHtml)}  (${kb(fs.statSync(outHtml).size)} KB)`)
console.log(
  `    inlined: receive worker (${kb(receiveCode.length)} KB, incl. ${kb(transferWasmB64.length)} KB wasm base64), ` +
    `QR worker (${kb(qrCode.length)} KB, FAST ZXing glue+wasm), yplane worker (${kb(yplaneCode.length)} KB)`
)
console.log(`    cleaned ${path.relative(root, outDir)} intermediates\n`)