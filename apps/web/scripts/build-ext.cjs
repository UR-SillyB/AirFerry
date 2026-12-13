/**
 * Build all four extension targets sequentially using Vite.
 *
 * Outputs:
 *   build/chrome-mv3-prod/
 *   build/chrome-mv2-prod/
 *   build/firefox-mv3-prod/
 *   build/firefox-mv2-prod/
 */
const fs = require("fs")
const path = require("path")
const { acquireWasmLock } = require("./wasm-lock.cjs")
const { transferEngineSha256 } = require("./wasm-fingerprint.cjs")

const root = path.resolve(__dirname, "..")

const targets = [
  "chrome-mv3",
  "chrome-mv2",
  "firefox-mv3",
  "firefox-mv2",
]
const requested = process.argv.slice(2)
const selectedTargets = requested.length === 0 ? targets : requested
for (const target of selectedTargets) {
  if (!targets.includes(target)) {
    console.error(`Unknown target: ${target}`)
    process.exit(2)
  }
}

function ensureWasmPkg() {
  const pkg = path.join(root, "wasm-pkg")
  for (const f of ["transfer_engine.js", "transfer_engine_bg.wasm"]) {
    if (!fs.existsSync(path.join(pkg, f))) {
      console.error(
        `\n✖ wasm-pkg/${f} missing. Run \`npm run wasm\` (scripts/build-wasm.cjs) first.`
      )
      process.exit(1)
    }
  }
}

function generateManifest(target, version) {
  const isMV2 = target.endsWith("-mv2")
  const isFirefox = target.startsWith("firefox-")

  const icons = {
    "16": "icon16.png",
    "32": "icon32.png",
    "48": "icon48.png",
    "64": "icon64.png",
    "128": "icon128.png",
  }

  const manifest = {
    manifest_version: isMV2 ? 2 : 3,
    name: "AirFerry - 无网文件传输",
    description: "通过屏幕二维码视频流，无网传输文件到手机。无需网络、蓝牙、USB。",
    version,
    icons,
    permissions: [],
  }

  if (isMV2) {
    manifest.browser_action = {
      default_icon: icons,
      default_title: "AirFerry - 无网文件传输",
    }
    manifest.background = {
      scripts: ["background.js"],
      persistent: false,
    }
    manifest.content_security_policy = "script-src 'self' 'wasm-eval'; object-src 'self'"
  } else {
    manifest.action = {
      default_icon: icons,
      default_title: "AirFerry - 无网文件传输",
    }
    if (isFirefox) {
      manifest.background = {
        scripts: ["background.js"],
      }
    } else {
      manifest.background = {
        service_worker: "background.js",
      }
    }
    manifest.content_security_policy = {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    }
  }

  if (isFirefox) {
    manifest.browser_specific_settings = {
      gecko: {
        id: "airferry@airferry.app",
        // MV2 pins ES module workers ({ type: "module" }), which Firefox only
        // supports from 114 — declaring 91 would install a build that crashes
        // on every options-page worker spawn.
        strict_min_version: isMV2 ? "114.0" : "116.0",
      },
    }
  }

  return manifest
}

/**
 * Vite build options for the extension options page. Extracted from
 * buildTarget() so tests can assert the security-critical pieces (the
 * __WASM_TRANSFER_ENGINE_SHA256__ define pin, publicDir isolation) without
 * running a build.
 */
function optionsPageBuildConfig({ rootDir, outDir, sha256 }) {
  return {
    root: rootDir,
    configFile: false,
    plugins: [], // filled in by the caller (react plugin instance)
    // The sender extension must NOT ship the receiver's public/ assets
    // (airferry_zxing.*, SOURCE.sha256, favicon-receiver.png): the options
    // page never references them and their presence widens the audited
    // artifact for no reason.
    publicDir: false,
    resolve: {
      alias: [
        { find: "@/icons", replacement: path.resolve(rootDir, "src/components/icons.tsx") },
        { find: "@/", replacement: path.resolve(rootDir, "src/") + "/" },
        { find: "@airferry-wasm/", replacement: path.resolve(rootDir, "wasm-pkg/") + "/" },
      ],
    },
    // Pinned at build time; src/wasm/loader.ts refuses a wasm whose SHA-256
    // differs. Without this define every extension target crashes at runtime
    // with "ReferenceError: __WASM_TRANSFER_ENGINE_SHA256__ is not defined".
    define: {
      __WASM_TRANSFER_ENGINE_SHA256__: JSON.stringify(sha256),
    },
    worker: {
      format: "es",
    },
    base: "./",
    build: {
      outDir,
      emptyOutDir: false,
      target: ["chrome87", "firefox91"],
      rollupOptions: {
        input: {
          options: path.resolve(rootDir, "options.html"),
        },
      },
    },
  }
}

async function buildTarget(target, version, viteBuild, reactPlugin) {
  const outDir = path.join(root, "build", `${target}-prod`)
  console.log(`\n▶ Building target: ${target} → ${path.relative(root, outDir)}`)

  fs.rmSync(outDir, { recursive: true, force: true })

  // 1. Build options page + workers + WASM with Vite
  const optionsConfig = optionsPageBuildConfig({
    rootDir: root,
    outDir,
    sha256: transferEngineSha256(),
  })
  optionsConfig.plugins = [reactPlugin()]
  await viteBuild(optionsConfig)

  // 2. Build background script as IIFE
  await viteBuild({
    root,
    configFile: false,
    // Same integrity pin as the options page: any future loader import in the
    // background script must see the same build-time digest.
    define: {
      __WASM_TRANSFER_ENGINE_SHA256__: JSON.stringify(transferEngineSha256()),
    },
    publicDir: false,
    build: {
      outDir,
      emptyOutDir: false,
      target: ["chrome87", "firefox91"],
      lib: {
        entry: path.resolve(root, "src/background/index.ts"),
        name: "AirFerryBackground",
        formats: ["iife"],
        fileName: () => "background.js",
      },
    },
  })

  // 3. Copy icons
  const iconAssetsDir = path.resolve(root, "assets")
  for (const size of ["16", "32", "48", "64", "128"]) {
    const iconName = `icon${size}.png`
    const src = path.join(iconAssetsDir, iconName)
    const dst = path.join(outDir, iconName)
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst)
    }
  }

  // Also copy icon.png into assets/ for options.html favicon
  const outAssetsDir = path.join(outDir, "assets")
  fs.mkdirSync(outAssetsDir, { recursive: true })
  const iconSrc = path.join(iconAssetsDir, "icon.png")
  if (fs.existsSync(iconSrc)) {
    fs.copyFileSync(iconSrc, path.join(outAssetsDir, "icon.png"))
  }

  // 4. Generate manifest.json
  const manifest = generateManifest(target, version)
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2))
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8"))
  const version = pkg.version

  const { build: viteBuild } = await import("vite")
  const { default: reactPlugin } = await import("@vitejs/plugin-react")

  const releaseLock = acquireWasmLock(root)
  try {
    ensureWasmPkg()
    for (const target of selectedTargets) {
      await buildTarget(target, version, viteBuild, reactPlugin)
    }
  } finally {
    releaseLock()
  }

  console.log("\n✅ All targets built:")
  for (const target of selectedTargets) {
    console.log(`   build/${target}-prod/`)
  }
}

// Exported for unit tests (test/build-ext-config.test.mjs); the CLI entry
// only runs when this file is the process main module.
module.exports = { generateManifest, optionsPageBuildConfig }

if (require.main === module) {
  main().catch((err) => {
    console.error("Build failed:", err)
    process.exit(1)
  })
}
