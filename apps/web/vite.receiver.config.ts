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
  resolve: {
    alias: [
      { find: "@/icons", replacement: path.resolve(__dirname, "src/components/icons.tsx") },
      { find: "@/", replacement: path.resolve(__dirname, "src/") + "/" },
      { find: "@airferry-wasm/", replacement: path.resolve(__dirname, "wasm-pkg/") + "/" },
    ],
  },
  worker: {
    format: "es",
  },
  server: {
    port: 5181,
    strictPort: false,
  },
  build: {
    outDir: "dist-receiver",
    emptyOutDir: true,
    // Browser floor for old phone WebViews / older desktops (mirrors
    // vite.config.ts); esnext syntax crashes them at parse time.
    target: ["chrome88", "firefox91", "safari14"],
    rollupOptions: {
      input: {
        receiver: path.resolve(__dirname, "receiver.html"),
      },
    },
  },
  base: "./",
})
