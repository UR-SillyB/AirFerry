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
  // The single-file sender must not carry the receiver's public/ assets
  // (airferry_zxing.*, SOURCE.sha256, favicon-receiver.png) — build-standalone.cjs
  // folds everything it needs into one index.html.
  publicDir: false,
  build: {
    outDir: "dist-standalone",
    lib: {
      entry: path.resolve(__dirname, "src/standalone.tsx"),
      formats: ["iife"],
      name: "AirFerryStandalone",
      fileName: () => "index.js",
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
    assetsInlineLimit: 100 * 1024,
    target: "esnext",
    cssCodeSplit: false,
  },
  resolve: {
    alias: [
      { find: "@/icons", replacement: path.resolve(__dirname, "src/components/icons.tsx") },
      { find: "@/", replacement: path.resolve(__dirname, "src/") + "/" },
      { find: "@airferry-wasm/", replacement: path.resolve(__dirname, "wasm-pkg/") + "/" },
      // lzma-wasm lives in web's node_modules; the compress worker is compiled
      // from sender source, so resolve it here instead of sender/node_modules.
      {
        find: "lzma-wasm",
        replacement: path.resolve(__dirname, "node_modules/lzma-wasm"),
      },
    ],
  },
  worker: {
    format: "es",
  },
})
