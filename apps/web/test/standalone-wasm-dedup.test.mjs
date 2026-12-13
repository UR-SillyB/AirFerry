import assert from "node:assert/strict"
import test from "node:test"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * 2nd-round audit regression: the single-file HTMLs used to carry FIVE
 * (sender) / SIX (receiver) base64 copies of the wasm binaries — the prelude
 * payload plus every dead `data:application/wasm;base64,...` literal Vite
 * bakes into index.js and the worker chunks (?url / wasm-bindgen glue /
 * Emscripten locateFile fallbacks that can never run under file://).
 *
 * Both post-processors must (a) strip those dead literals and (b) hard-fail
 * the build unless the final HTML carries exactly ONE (sender) / TWO
 * (receiver) copies of the wasm magic (AGFzbQE = base64 of \0asm\x01).
 *
 * Part 1 runs the REAL build scripts against synthetic fixtures in a temp
 * tree (the scripts resolve all paths from __dirname, so copying them into
 * `<tmp>/apps/web/` redirects them). Part 2 runs the real vite build +
 * scripts when the wasm artifacts and node_modules are present (CI builds
 * both before `npm test`; a bare clone skips with a loud reason).
 */

const webRoot = fileURLToPath(new URL("..", import.meta.url))
const MAGIC = "AGFzbQE"
const DATA_URL_RE = /data:application\/wasm;base64/g

/** wasm magic header \0asm\x01\x00\x00\x00, padded past the scripts' 1024-char base64 floor. */
function fakeWasm() {
  const buf = Buffer.alloc(2048)
  Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).copy(buf, 0)
  return buf
}
const FAKE_B64 = fakeWasm().toString("base64")
assert.ok(FAKE_B64.startsWith(MAGIC), "fixture wasm must start with the magic")

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "airferry-standalone-"))
  const web = join(root, "apps", "web")
  mkdirSync(join(web, "scripts"), { recursive: true })
  return { root, web }
}

function runScript(web, scriptRel) {
  return spawnSync(process.execPath, [join(web, "scripts", scriptRel)], {
    cwd: web,
    encoding: "utf8",
    timeout: 120_000,
  })
}

function countMagic(html) {
  return (html.match(new RegExp(MAGIC, "g")) || []).length
}

// ---------------------------------------------------------------------------
// Part 1 — real build scripts vs. synthetic fixtures (always runs)
// ---------------------------------------------------------------------------

test("sender standalone post-processor strips dead wasm data-URLs and emits exactly ONE wasm copy", () => {
  const { root, web } = makeFixture()
  try {
    copyFileSync(join(webRoot, "scripts", "build-standalone.cjs"), join(web, "scripts", "build-standalone.cjs"))
    mkdirSync(join(web, "dist-standalone", "assets"), { recursive: true })
    mkdirSync(join(web, "wasm-pkg"), { recursive: true })
    mkdirSync(join(web, "public"), { recursive: true })
    // Main bundle: the two dead literals Vite emits (glue `new URL` fallback
    // + loader.ts `?url` import) must both be stripped to "".
    writeFileSync(
      join(web, "dist-standalone", "index.js"),
      [
        `var wasmUrl="data:application/wasm;base64,${FAKE_B64}";`,
        `function boot(input){if(typeof input>"u")input=new URL("data:application/wasm;base64,${FAKE_B64}");return input}`,
        `globalThis.__BUNDLE_OK__=typeof boot==="function";`,
        "",
      ].join("\n")
    )
    writeFileSync(join(web, "dist-standalone", "web.css"), "body{margin:0}\n")
    // Worker chunk: CLASSIC-parseable (no import/export) but carrying the
    // import.meta.url machinery + a dead data-URL literal.
    writeFileSync(
      join(web, "dist-standalone", "assets", "compress.worker-FIXTURE.js"),
      [
        `var glueUrl="data:application/wasm;base64,${FAKE_B64}";`,
        `var selfUrl=import.meta.url;`,
        `globalThis.__WORKER_OK__=typeof glueUrl==="string"&&typeof selfUrl==="string";`,
        "",
      ].join("\n")
    )
    writeFileSync(join(web, "wasm-pkg", "transfer_engine_bg.wasm"), fakeWasm())
    writeFileSync(join(web, "public", "favicon-sender.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const res = runScript(web, "build-standalone.cjs")
    assert.equal(res.status, 0, res.stderr || res.stdout)

    const html = readFileSync(join(web, "dist-standalone", "index.html"), "utf8")
    assert.equal(countMagic(html), 1, "final HTML must carry exactly one wasm copy (the prelude)")
    assert.equal((html.match(DATA_URL_RE) || []).length, 0, "no dead wasm data-URL may survive")
    // The prelude payload itself must still be intact and the stripped sites
    // must remain syntactically valid JS (empty-string literals).
    assert.match(html, /__WASM_TRANSFER_ENGINE__="[A-Za-z0-9+/=]{1024,}"/)
    assert.ok(html.includes('wasmUrl=""'), "stripped ?url literal must become an empty string")
    assert.ok(html.includes('new URL("")'), "stripped glue fallback must become new URL(\"\")")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("sender standalone post-processor FAILS when a stray wasm magic copy leaks into the bundle", () => {
  const { root, web } = makeFixture()
  try {
    copyFileSync(join(webRoot, "scripts", "build-standalone.cjs"), join(web, "scripts", "build-standalone.cjs"))
    mkdirSync(join(web, "dist-standalone", "assets"), { recursive: true })
    mkdirSync(join(web, "wasm-pkg"), { recursive: true })
    mkdirSync(join(web, "public"), { recursive: true })
    // A raw (non-data-URL) magic string the stripper cannot touch: the hard
    // AGFzbQE-count gate must reject the build instead of shipping 2 copies.
    writeFileSync(
      join(web, "dist-standalone", "index.js"),
      `var stray="${MAGIC}AAAAAAAA=";\nglobalThis.__X__=1;\n`
    )
    writeFileSync(join(web, "dist-standalone", "web.css"), "body{}\n")
    writeFileSync(join(web, "dist-standalone", "assets", "compress.worker-FIXTURE.js"), "globalThis.__W__=1;\n")
    writeFileSync(join(web, "wasm-pkg", "transfer_engine_bg.wasm"), fakeWasm())
    writeFileSync(join(web, "public", "favicon-sender.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const res = runScript(web, "build-standalone.cjs")
    assert.notEqual(res.status, 0, "build must fail when the wasm copy count is wrong")
    assert.match(res.stderr, /AGFzbQE/)
    assert.ok(
      !existsSync(join(web, "dist-standalone", "index.html")),
      "a failing build must not leave a bad single-file HTML behind"
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("receiver standalone post-processor strips dead wasm data-URLs and emits exactly TWO wasm copies", () => {
  const { root, web } = makeFixture()
  try {
    copyFileSync(
      join(webRoot, "scripts", "build-receiver-standalone.cjs"),
      join(web, "scripts", "build-receiver-standalone.cjs")
    )
    mkdirSync(join(web, "dist-receiver-standalone", "assets"), { recursive: true })
    mkdirSync(join(web, "wasm-pkg"), { recursive: true })
    mkdirSync(join(web, "src", "fastzxing"), { recursive: true })
    mkdirSync(join(web, "public"), { recursive: true })
    writeFileSync(
      join(web, "dist-receiver-standalone", "index.js"),
      `var u="data:application/wasm;base64,${FAKE_B64}";\nglobalThis.__M__=1;\n`
    )
    writeFileSync(join(web, "dist-receiver-standalone", "web.css"), "body{margin:0}\n")
    // Worker chunks must parse as classic scripts (IIFE) without static imports;
    // any import.meta.url emitted by Vite/Emscripten is sanitized to "blob:standalone".
    writeFileSync(
      join(web, "dist-receiver-standalone", "assets", "receive.worker-FIXTURE.js"),
      [
        `var g;`,
        `function init(input){if(typeof input>"u")input=new URL("data:application/wasm;base64,${FAKE_B64}",import.meta.url);return input}`,
        `globalThis.__RW__=typeof g==="undefined"&&typeof init==="function";`,
        "",
      ].join("\n")
    )
    writeFileSync(
      join(web, "dist-receiver-standalone", "assets", "qr-decode.worker-FIXTURE.js"),
      [
        `var locate=function(D,y){return D.locateFile?y("airferry_zxing.wasm"):new URL("data:application/wasm;base64,${FAKE_B64}",import.meta.url)};`,
        `var zxUrl="data:application/wasm;base64,${FAKE_B64}";`,
        `function _airferry_wasm_decode_multi_y(){return 0}`,
        `globalThis.__QW__=typeof locate==="function"&&typeof zxUrl==="string"&&typeof _airferry_wasm_decode_multi_y==="function";`,
        "",
      ].join("\n")
    )
    writeFileSync(join(web, "dist-receiver-standalone", "assets", "yplane.worker-FIXTURE.js"), "globalThis.__YW__=1;\n")
    writeFileSync(join(web, "wasm-pkg", "transfer_engine_bg.wasm"), fakeWasm())
    writeFileSync(join(web, "src", "fastzxing", "airferry_zxing.js"), "globalThis.__GLUE__=1;\n")
    writeFileSync(join(web, "src", "fastzxing", "airferry_zxing.wasm"), fakeWasm())
    writeFileSync(join(web, "public", "favicon-receiver.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const res = runScript(web, "build-receiver-standalone.cjs")
    assert.equal(res.status, 0, res.stderr || res.stdout)

    const html = readFileSync(join(web, "dist-receiver-standalone", "index.html"), "utf8")
    assert.equal(
      countMagic(html),
      2,
      "final HTML must carry exactly two wasm copies (transfer_engine + FAST ZXing preludes)"
    )
    assert.equal((html.match(DATA_URL_RE) || []).length, 0, "no dead wasm data-URL may survive")
    assert.match(html, /__WASM_TRANSFER_ENGINE__=\\?"[A-Za-z0-9+/=]{1024,}/)
    assert.match(html, /__ZXING_FAST_WASM__=\\?"[A-Za-z0-9+/=]{1024,}/)
    // The qr worker chunk is embedded JSON-encoded inside __QR_WORKER_CODE__,
    // so its quotes appear backslash-escaped in the HTML.
    assert.ok(html.includes('zxUrl=\\"\\"'), "stripped qr-worker ?url literal must become an empty string")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Part 2 — real vite build + real post-processors (skipped on bare clones)
// ---------------------------------------------------------------------------

const viteBin = join(webRoot, "node_modules", "vite", "bin", "vite.js")
const artifactsReady =
  existsSync(viteBin) &&
  existsSync(join(webRoot, "wasm-pkg", "transfer_engine_bg.wasm")) &&
  existsSync(join(webRoot, "src", "fastzxing", "airferry_zxing.js")) &&
  existsSync(join(webRoot, "src", "fastzxing", "airferry_zxing.wasm"))
const skipReason = artifactsReady
  ? false
  : "needs `npm ci`, `npm run wasm` and scripts/build-fastzxing.sh artifacts first"

function buildTarget(config, postScript) {
  const vite = spawnSync(process.execPath, [viteBin, "build", "--config", config], {
    cwd: webRoot,
    encoding: "utf8",
    timeout: 240_000,
  })
  assert.equal(vite.status, 0, `vite build ${config} failed:\n${vite.stderr || vite.stdout}`)
  const post = spawnSync(process.execPath, [join("scripts", postScript)], {
    cwd: webRoot,
    encoding: "utf8",
    timeout: 120_000,
  })
  assert.equal(post.status, 0, `${postScript} failed:\n${post.stderr || post.stdout}`)
}

test(
  "REAL sender standalone build: one wasm copy, zero dead data-URLs, ~65-75% smaller than the 6.9 MB audit baseline",
  { skip: skipReason },
  () => {
    buildTarget("vite.standalone.config.ts", "build-standalone.cjs")
    const html = readFileSync(join(webRoot, "dist-standalone", "index.html"), "utf8")
    assert.equal(countMagic(html), 1)
    assert.equal((html.match(DATA_URL_RE) || []).length, 0)
    // Audit baseline: 6.91 MB with 5 copies. One leaked copy would add ~1.3 MB.
    assert.ok(
      html.length < 2.8 * 1024 * 1024,
      `sender standalone HTML is ${(html.length / 1024 / 1024).toFixed(2)} MB — expected < 2.8 MB`
    )
  }
)

test(
  "REAL receiver standalone build: two wasm copies, zero dead data-URLs, ~60% smaller than the 7.6 MB audit baseline",
  { skip: skipReason },
  () => {
    buildTarget("vite.receiver-standalone.config.ts", "build-receiver-standalone.cjs")
    const html = readFileSync(join(webRoot, "dist-receiver-standalone", "index.html"), "utf8")
    assert.equal(countMagic(html), 2)
    assert.equal((html.match(DATA_URL_RE) || []).length, 0)
    // Audit baseline: 7.59 MB with 6 copies. One leaked copy adds ~1.1-1.3 MB.
    assert.ok(
      html.length < 4.0 * 1024 * 1024,
      `receiver standalone HTML is ${(html.length / 1024 / 1024).toFixed(2)} MB — expected < 4.0 MB`
    )
  }
)