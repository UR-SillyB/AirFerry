/**
 * Vite config for the single-file (standalone) web receiver — AF2/2.0.
 *
 * Mirrors vite.receiver.config.ts but produces an IIFE main bundle plus
 * three classic IIFE worker chunks (receive / qr-decode / yplane) in
 * dist-receiver-standalone/; scripts/build-receiver-standalone.cjs then
 * inlines everything into one index.html that runs from `file://`.
 *
 * Why IIFE + classic Blob workers: `file://` blocks external module scripts,
 * and Chrome 158+ rejects `{ type: "module" }` Blob workers under `file://`
 * ("Refused to cross-origin redirects of the top-level worker script").
 * Classic IIFE Blob workers work across Chrome 87–158+ under `file://`, and
 * the post-processor injects the WASM bytes as base64 so no worker ever
 * fetches a sibling file. `publicDir: false` keeps the receiver's public/
 * assets (favicons, legacy v1 payloads) out of the intermediate directory —
 * the single HTML embeds only what it needs.
 */
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { transferEngineSha256 } from "./scripts/wasm-fingerprint"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [react()],
  define: {
    // Pinned at build time; src/wasm/loader.ts refuses a wasm whose SHA-256
    // differs (scripts/wasm-fingerprint.ts for the threat-model caveat).
    __WASM_TRANSFER_ENGINE_SHA256__: JSON.stringify(transferEngineSha256()),
  },
  publicDir: false,
  resolve: {
    alias: [
      { find: "@/icons", replacement: path.resolve(__dirname, "src/components/icons.tsx") },
      { find: "@/", replacement: path.resolve(__dirname, "src/") + "/" },
      { find: "@airferry-wasm/", replacement: path.resolve(__dirname, "wasm-pkg/") + "/" },
    ],
  },
  worker: {
    format: "iife",
    // Each worker is inlined as ONE classic script. A shared chunk import or
    // ES module Blob worker fails under file:// in Chrome 158+.
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
  build: {
    outDir: "dist-receiver-standalone",
    emptyOutDir: true,
    // IIFE + inlineDynamicImports: one classic script for file://; the worker
    // chunks are still emitted separately for the post-processor.
    lib: {
      entry: path.resolve(__dirname, "src/receiver-standalone.tsx"),
      formats: ["iife"],
      name: "AirFerryReceiverStandalone",
      fileName: () => "index.js",
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
    assetsInlineLimit: 100 * 1024, // inline CSS/icons; WASM stays a file for the post-processor
    target: "esnext",
    cssCodeSplit: false,
  },
  base: "./",
})