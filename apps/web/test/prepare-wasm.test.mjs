import test from "node:test"
import assert from "node:assert/strict"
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

// The fingerprint tool hashes these repo-root inputs; the fixture mirrors the
// real layout so scripts/prepare-wasm.cjs resolves both `wasm-pkg/` (one level
// up from its own scripts/) and `../../scripts/fastzxing-fingerprint.mjs`
// (<tmp>/scripts/...) plus `<tmp>/core/zxing-decoder/*` exactly like the repo:
//
//   <tmp>/
//     scripts/fastzxing-fingerprint.mjs
//     core/zxing-decoder/<6 inputs>
//     apps/web/scripts/prepare-wasm.cjs
//     apps/web/wasm-pkg/…
//     apps/web/public/…            (stale v1 copies)
//     apps/web/src/fastzxing/…     (optional)

const FINGERPRINT_INPUTS = [
  "core/zxing-decoder/CMakeLists.txt",
  "core/zxing-decoder/zxing-source.cmake",
  "core/zxing-decoder/airferry_zxing_core.h",
  "core/zxing-decoder/airferry_zxing_core.cpp",
  "core/zxing-decoder/zxing_wasm.cpp",
  "core/zxing-decoder/link-wasm.sh",
]
const STALE_PUBLIC_FILES = ["airferry_zxing.js", "airferry_zxing.wasm", "SOURCE.sha256"]

/** Build an isolated fixture root; every test gets a fresh temp dir. */
function makeFixture(t, { withFingerprintTool = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "airferry-prepare-wasm-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const webRoot = join(root, "apps", "web")
  mkdirSync(join(webRoot, "scripts"), { recursive: true })
  mkdirSync(join(webRoot, "wasm-pkg"), { recursive: true })
  mkdirSync(join(webRoot, "public"), { recursive: true })
  copyFileSync(
    new URL("../scripts/prepare-wasm.cjs", import.meta.url),
    join(webRoot, "scripts", "prepare-wasm.cjs")
  )
  writeFileSync(join(webRoot, "wasm-pkg", "transfer_engine.js"), "// stub glue\n")
  writeFileSync(join(webRoot, "wasm-pkg", "transfer_engine_bg.wasm"), "stub-wasm")
  // Stale v1-era public/ copies that BOTH modes must remove.
  for (const f of STALE_PUBLIC_FILES) {
    writeFileSync(join(webRoot, "public", f), "stale-v1")
  }
  if (withFingerprintTool) {
    mkdirSync(join(root, "scripts"), { recursive: true })
    copyFileSync(
      new URL("../../../scripts/fastzxing-fingerprint.mjs", import.meta.url),
      join(root, "scripts", "fastzxing-fingerprint.mjs")
    )
    for (const rel of FINGERPRINT_INPUTS) {
      mkdirSync(join(root, rel, ".."), { recursive: true })
      writeFileSync(join(root, rel), `stub ${rel}\n`)
    }
  }
  return { root, webRoot }
}

function runPrepare(webRoot, args) {
  return spawnSync(
    process.execPath,
    [join(webRoot, "scripts", "prepare-wasm.cjs"), ...args],
    { encoding: "utf8" }
  )
}

function assertStalePublicRemoved(webRoot) {
  for (const f of STALE_PUBLIC_FILES) {
    assert.ok(
      !existsSync(join(webRoot, "public", f)),
      `stale public/${f} should have been removed`
    )
  }
}

test("--sender-only succeeds without src/fastzxing (receiver checks skipped)", (t) => {
  // No fingerprint tool in the fixture at all: if the script attempted the
  // receiver check in sender-only mode, execFileSync would fail the run.
  const { webRoot } = makeFixture(t, { withFingerprintTool: false })
  const r = runPrepare(webRoot, ["--sender-only"])
  assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`)
  assert.match(r.stdout, /wasm-pkg verified/)
  assert.match(r.stdout, /sender-only/)
  // The wasm-pkg assets stay untouched and stale public copies are cleaned.
  assert.ok(existsSync(join(webRoot, "wasm-pkg", "transfer_engine_bg.wasm")))
  assertStalePublicRemoved(webRoot)
})

test("--sender-only still fails closed on an incomplete wasm-pkg", (t) => {
  const { webRoot } = makeFixture(t, { withFingerprintTool: false })
  rmSync(join(webRoot, "wasm-pkg", "transfer_engine_bg.wasm"))
  const r = runPrepare(webRoot, ["--sender-only"])
  assert.equal(r.status, 1)
  assert.match(`${r.stdout}\n${r.stderr}`, /wasm-pkg/)
})

test("default mode fails closed without src/fastzxing", (t) => {
  const { webRoot } = makeFixture(t)
  const r = runPrepare(webRoot, [])
  assert.notEqual(r.status, 0, "prepare-wasm must not pass without FAST ZXing artifacts")
  assert.match(
    `${r.stdout}\n${r.stderr}`,
    /FAST ZXing|build-fastzxing/,
    "failure must point at the FAST ZXing backend requirement"
  )
})

test("default mode fails closed when the fingerprint stamp is valid but backend files are missing", (t) => {
  const { root, webRoot } = makeFixture(t)
  const fastDir = join(root, "apps", "web", "src", "fastzxing")
  mkdirSync(fastDir, { recursive: true })
  // A correct stamp makes `check` pass — the file-existence check must then
  // still reject the missing glue/wasm payloads.
  const w = spawnSync(
    process.execPath,
    [join(root, "scripts", "fastzxing-fingerprint.mjs"), "write", fastDir],
    { encoding: "utf8" }
  )
  assert.equal(w.status, 0, w.stderr)
  const r = runPrepare(webRoot, [])
  assert.notEqual(r.status, 0)
  assert.match(`${r.stdout}\n${r.stderr}`, /FAST ZXing backend missing/)
})

test("default mode succeeds with a complete, valid src/fastzxing", (t) => {
  const { root, webRoot } = makeFixture(t)
  const fastDir = join(root, "apps", "web", "src", "fastzxing")
  mkdirSync(fastDir, { recursive: true })
  writeFileSync(join(fastDir, "airferry_zxing.js"), "// stub glue\n")
  writeFileSync(join(fastDir, "airferry_zxing.wasm"), "stub-wasm")
  const w = spawnSync(
    process.execPath,
    [join(root, "scripts", "fastzxing-fingerprint.mjs"), "write", fastDir],
    { encoding: "utf8" }
  )
  assert.equal(w.status, 0, w.stderr)
  const r = runPrepare(webRoot, [])
  assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`)
  assertStalePublicRemoved(webRoot)
})

test("package.json wires sender-only targets with --sender-only and receiver targets without", () => {
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8")
  )
  for (const s of ["predev", "prebuild", "prebuild:standalone", "prebuild:ext"]) {
    assert.equal(pkg.scripts[s], "node scripts/prepare-wasm.cjs --sender-only", s)
  }
  for (const s of [
    "prepare-wasm",
    "predev:receiver",
    "prebuild:receiver",
    "prebuild:receiver:standalone",
  ]) {
    assert.equal(pkg.scripts[s], "node scripts/prepare-wasm.cjs", s)
  }
})