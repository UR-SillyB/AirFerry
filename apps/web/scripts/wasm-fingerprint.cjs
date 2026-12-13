/**
 * Build-time SHA-256 of the scalar transfer-engine WASM binary — the CommonJS
 * twin of `wasm-fingerprint.ts` so BOTH the Vite/TS configs (import) and the
 * plain-Node build scripts (require, e.g. build-ext.cjs) can pin the same
 * digest without duplicating the logic.
 *
 * Each build injects it as `__WASM_TRANSFER_ENGINE_SHA256__`; the runtime
 * loader (`src/wasm/loader.ts`) verifies every fetched or inlined copy of the
 * wasm against it before instantiation.
 *
 * Threat model: this pins the artifact against runtime URL/global tampering,
 * swapped hosting, and stale build outputs. It is NOT proof against a fully
 * compromised build pipeline (the attacker regenerates this hash together
 * with the wasm) — that requires an external signing step outside this repo.
 */
const { createHash } = require("node:crypto")
const { readFileSync } = require("node:fs")
const path = require("node:path")

function transferEngineSha256() {
  const wasmPath = path.resolve(__dirname, "..", "wasm-pkg", "transfer_engine_bg.wasm")
  return createHash("sha256").update(readFileSync(wasmPath)).digest("hex")
}

module.exports = { transferEngineSha256 }