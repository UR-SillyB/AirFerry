/**
 * Post-build: inline the Vite standalone output into a single self-contained
 * `index.html` that runs when double-clicked under `file://`.
 *
 * Input  (dist-standalone/):
 *   index.js                       — IIFE main bundle
 *   web.css                        — styles
 *   assets/compress.worker-*.js    — worker chunk (fully self-contained)
 *   wasm-pkg/transfer_engine_bg.wasm — inlined as base64 below
 *
 * Output (dist-standalone/index.html):
 *   A single HTML file whose sender favicon is embedded as a data URL. Before
 *   the main bundle runs, globals are defined so the shared sender source
 *   picks the file://-safe code paths:
 *     globalThis.__AIRFERRY_STANDALONE__      = true   (gate flag)
 *     globalThis.__WASM_TRANSFER_ENGINE__     = "..."  (wasm as base64 — ONE
 *                                          copy for the whole HTML; the page
 *                                          AND the Blob worker share it, the
 *                                          worker copy is prepended at runtime
 *                                          by options.tsx from this global)
 *     globalThis.__WORKER_CODE__          = "..."  (worker source as a string;
 *                                          options.tsx wraps it in a Blob URL)
 *
 * Safety gates (this script IS the release check for the single-file build):
 *   - the worker chunk must parse as a CLASSIC script (vm.Script): a stray
 *     top-level import/export would SyntaxError inside the Blob worker;
 *   - the emitted HTML must contain a non-empty __WASM_TRANSFER_ENGINE__
 *     base64 payload and __WORKER_CODE__, and no external <script src=>;
 *   - dead `data:application/wasm;base64,...` literals (Vite's ?url / glue
 *     fallbacks, unreachable under file://) are stripped from the bundle &
 *     worker chunk, and the final HTML must carry EXACTLY ONE wasm magic
 *     copy (AGFzbQE) — the prelude payload. See stripDeadWasmDataUrls().
 */
const fs = require("fs")
const path = require("path")
const vm = require("vm")

const root = path.resolve(__dirname, "..")
const outDir = path.join(root, "dist-standalone")

function fail(message) {
  console.error(`\n✖ ${message}\n`)
  process.exit(1)
}

// Locate the intermediate artifacts Vite produced.
const mainJs = path.join(outDir, "index.js")
const cssName = fs.existsSync(outDir)
  ? fs.readdirSync(outDir).find((n) => n.endsWith(".css"))
  : undefined
if (!cssName) {
  fail(
    `Missing CSS build artifact (*.css) in ${path.relative(root, outDir)}\n` +
      '  Run "vite build --config vite.standalone.config.ts" first.'
  )
}
const cssFile = path.join(outDir, cssName)
const senderFavicon = path.join(root, "public", "favicon-sender.png")
const transferWasm = path.join(root, "wasm-pkg", "transfer_engine_bg.wasm")

for (const f of [mainJs, cssFile, senderFavicon, transferWasm]) {
  if (!fs.existsSync(f)) {
    fail(
      `Missing build artifact: ${path.relative(root, f)}` +
        (f === transferWasm
          ? " — run `npm run wasm` (scripts/build-wasm.cjs) first."
          : '\n  Run "vite build --config vite.standalone.config.ts" first.')
    )
  }
}

// The worker chunk has a content-hashed name (e.g. compress.worker-BcBCKaY9.js).
const assetsDir = path.join(outDir, "assets")
const workerFile = fs.readdirSync(assetsDir).find((n) => /^compress\.worker-.*\.js$/.test(n))
if (!workerFile) {
  fail(`Missing worker chunk in ${path.relative(root, assetsDir)}`)
}
const workerPath = path.join(assetsDir, workerFile)

// Vite rewrites every wasm reference that is unreachable under file:// — the
// wasm-bindgen glue's `new URL('transfer_engine_bg.wasm', import.meta.url)`
// fallback and loader.ts's `?url` fetch fallback — into dead
// `data:application/wasm;base64,...` literals baked into index.js AND the
// worker chunk (~1.3 MB of base64 each; the 2nd-round audit found the 6.9 MB
// HTML carrying 5 copies). Standalone ALWAYS initializes from the single
// __WASM_TRANSFER_ENGINE__ payload (page + Blob worker), so these literals
// can never execute: replace each quoted literal with "" (valid JS) so the
// document carries exactly one wasm copy.
const WASM_DATA_URL_LITERAL = /["']data:application\/wasm;base64,[A-Za-z0-9+/=]+["']/g

function stripDeadWasmDataUrls(code, label) {
  const stripped = code.replace(WASM_DATA_URL_LITERAL, '""')
  if (/data:application\/wasm;base64/.test(stripped)) {
    fail(
      `Dead wasm data-URL literal survived stripping in ${label} — the ` +
        "dedup regex no longer matches Vite's emitted form; fix " +
        "WASM_DATA_URL_LITERAL before shipping (duplicate wasm would " +
        "bloat the single-file HTML)."
    )
  }
  return stripped
}

const mainJsCode = stripDeadWasmDataUrls(fs.readFileSync(mainJs, "utf8"), "index.js")
const cssCode = fs.readFileSync(cssFile, "utf8")
const senderFaviconB64 = fs.readFileSync(senderFavicon).toString("base64")
const transferWasmB64 = fs.readFileSync(transferWasm).toString("base64")

// The worker chunk is ES-formatted and may contain `import.meta.url`
// expressions generated by Vite/wasm glue. Under file:// we load the worker
// from a Blob URL as a CLASSIC worker (best cross-browser support).
const workerCodeRaw = stripDeadWasmDataUrls(
  fs.readFileSync(workerPath, "utf8").replace(/import\.meta\.url/g, '"blob:standalone"'),
  workerFile
)

// A static `import`/`export` (or any other module-only syntax) inside the
// chunk would throw SyntaxError the moment the Blob worker parses it — the
// classic-worker contract MUST hold. vm.Script is a real JS parser, so this
// catches regressions in worker bundling at build time instead of runtime.
try {
  // eslint-disable-next-line no-new
  new vm.Script(workerCodeRaw, { filename: workerFile })
} catch (err) {
  fail(
    `Worker chunk is not classic-script parseable (${err.message}). ` +
      "A top-level import/export leaked into the ES worker chunk — fix the " +
      "worker bundling (vite.standalone.config.ts) before shipping."
  )
}

function safeForInlineScript(code) {
  return code.replace(/<\/script>/gi, "<\\/script>").replace(/<!--/g, "<\\!--")
}

const prelude = [
  `globalThis.process=globalThis.process||{env:{NODE_ENV:"production"}};`,
  `globalThis.__AIRFERRY_STANDALONE__=true;`,
  // ONE base64 copy of the transfer-engine wasm for the whole document. The
  // page loader (src/wasm/loader.ts) decodes it straight into init(buffer);
  // options.tsx re-exposes the SAME string to the Blob worker, so no worker
  // ever fetches a sibling .wasm under file://.
  `globalThis.__WASM_TRANSFER_ENGINE__=${JSON.stringify(transferWasmB64)};`,
  `globalThis.__WORKER_CODE__=${JSON.stringify(workerCodeRaw)};`,
].join("\n")

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="description" content="通过屏幕二维码视频流，无网传输文件到手机。单文件版，双击即可运行。">
<link rel="icon" type="image/png" href="data:image/png;base64,${senderFaviconB64}">
<title>AirFerry · 无网文件传输</title>
<style>
${cssCode}
</style>
</head>
<body>
<div id="root"></div>
<script>
${safeForInlineScript(prelude)}
${safeForInlineScript(mainJsCode)}
</script>
</body>
</html>
`

// Output self-check: the deliverable must be truly self-contained.
if (!/<script>[\s\S]*__WASM_TRANSFER_ENGINE__="[A-Za-z0-9+/=]{1024,}"/.test(html)) {
  fail("Self-check failed: emitted HTML lacks a non-empty __WASM_TRANSFER_ENGINE__ base64 payload")
}
if (!html.includes("__WORKER_CODE__")) {
  fail("Self-check failed: emitted HTML lacks __WORKER_CODE__")
}
if (/<script[^>]+\bsrc\s*=/i.test(html)) {
  fail("Self-check failed: emitted HTML contains an external <script src=> reference")
}
// Hard dedup gate (2nd-round audit): the single-file HTML must carry EXACTLY
// ONE transfer_engine wasm copy — the prelude's __WASM_TRANSFER_ENGINE__
// payload. AGFzbQE is the base64 encoding of the wasm magic (\0asm\x01), so
// any count above 1 means a dead data-URL copy leaked back into the bundle.
const wasmMagicCopies = (html.match(/AGFzbQE/g) || []).length
if (wasmMagicCopies !== 1) {
  fail(
    `Self-check failed: final HTML contains ${wasmMagicCopies} wasm copies ` +
      "(AGFzbQE magic), expected exactly 1 — dead data:application/wasm " +
      "base64 literals leaked into the bundle/worker chunk."
  )
}

const outHtml = path.join(outDir, "index.html")
fs.writeFileSync(outHtml, html)

// Clean up intermediate files (including the public/ leftovers a previous
// publicDir copy may have dropped here: SOURCE.sha256, receiver assets).
for (const f of [mainJs, cssFile, path.join(outDir, "SOURCE.sha256")]) {
  try {
    fs.unlinkSync(f)
  } catch (_) {}
}
for (const f of [
  "airferry_zxing.js",
  "airferry_zxing.wasm",
  "favicon-sender.png",
  "favicon-receiver.png",
  "wasm-zstd.wasm",
  "zxing_reader.wasm",
]) {
  try {
    fs.unlinkSync(path.join(outDir, f))
  } catch (_) {}
}
try {
  fs.rmSync(assetsDir, { recursive: true, force: true })
} catch (_) {}

const finalSize = fs.statSync(outHtml).size
const workerKb = Math.round(Buffer.byteLength(workerCodeRaw, "utf8") / 1024)
console.log(`\n✓ Standalone single-file HTML written:`)
console.log(`    ${path.relative(root, outHtml)}  (${Math.round(finalSize / 1024)} KB)`)
console.log(`    inlined: worker (${workerKb} KB), transfer_engine wasm (${Math.round(transferWasmB64.length / 1024)} KB base64)`)
console.log(`    cleaned ${path.relative(root, outDir)} intermediates (index.js / web.css / assets/)\n`)