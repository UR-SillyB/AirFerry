/**
 * TS facade over `wasm-fingerprint.cjs` — the single source of truth for the
 * build-time SHA-256 of the scalar transfer-engine WASM binary. The Vite
 * configs import this module; the plain-Node build scripts (build-ext.cjs)
 * require the .cjs twin directly. Both resolve to the SAME implementation.
 *
 * Each Vite config injects the digest as `__WASM_TRANSFER_ENGINE_SHA256__`;
 * the runtime loader (`src/wasm/loader.ts`) verifies every fetched or inlined
 * copy of the wasm against it before instantiation.
 *
 * Threat model: this pins the artifact against runtime URL/global tampering,
 * swapped hosting, and stale build outputs. It is NOT proof against a fully
 * compromised build pipeline (the attacker regenerates this hash together
 * with the wasm) — that requires an external signing step outside this repo.
 */
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { transferEngineSha256: sha256 } = require("./wasm-fingerprint.cjs") as {
  transferEngineSha256: () => string
}

export function transferEngineSha256(): string {
  return sha256()
}