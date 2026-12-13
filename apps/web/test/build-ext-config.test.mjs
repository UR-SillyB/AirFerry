import assert from "node:assert/strict"
import test from "node:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { generateManifest, optionsPageBuildConfig } = require("../scripts/build-ext.cjs")

const FAKE_SHA = "a".repeat(64)

test("extension options-page build injects the __WASM_TRANSFER_ENGINE_SHA256__ define", () => {
  // Without this define every extension target crashes at runtime with
  // "ReferenceError: __WASM_TRANSFER_ENGINE_SHA256__ is not defined" (the
  // loader.ts integrity pin is a bare identifier, not a global lookup).
  const config = optionsPageBuildConfig({
    rootDir: "/repo/apps/web",
    outDir: "/repo/apps/web/build/chrome-mv3-prod",
    sha256: FAKE_SHA,
  })
  assert.ok(config.define, "options build must carry a define block")
  assert.equal(config.define.__WASM_TRANSFER_ENGINE_SHA256__, JSON.stringify(FAKE_SHA))
  // The define value must be a quoted JS string literal (Vite `define`
  // substitutes raw source text).
  assert.match(config.define.__WASM_TRANSFER_ENGINE_SHA256__, /^"[0-9a-f]{64}"$/)
})

test("extension options-page build isolates receiver assets from public/", () => {
  const config = optionsPageBuildConfig({
    rootDir: "/repo/apps/web",
    outDir: "/repo/apps/web/build/firefox-mv2-prod",
    sha256: FAKE_SHA,
  })
  // publicDir:false — airferry_zxing.*, SOURCE.sha256 and favicon-receiver.png
  // must NOT be copied into the sender extension artifacts.
  assert.equal(config.publicDir, false)
  assert.equal(config.base, "./")
  assert.equal(config.build.rollupOptions.input.options.endsWith("options.html"), true)
  assert.equal(config.worker.format, "es")
})

test("firefox MV2 manifest declares the module-worker-capable minimum version", () => {
  // The options page pins ES module workers ({ type: "module" }); Firefox only
  // supports those from 114. Declaring 91 would install a build whose every
  // worker spawn crashes.
  const mv2 = generateManifest("firefox-mv2", "1.2.7")
  assert.equal(mv2.manifest_version, 2)
  assert.equal(
    mv2.browser_specific_settings.gecko.strict_min_version,
    "114.0"
  )
  const mv3 = generateManifest("firefox-mv3", "1.2.7")
  assert.equal(mv3.manifest_version, 3)
  assert.equal(mv3.browser_specific_settings.gecko.strict_min_version, "116.0")
  const chrome = generateManifest("chrome-mv2", "1.2.7")
  assert.equal(chrome.manifest_version, 2)
  assert.equal(chrome.browser_specific_settings, undefined)
})