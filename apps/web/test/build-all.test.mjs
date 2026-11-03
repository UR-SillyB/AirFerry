import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

// Extract ONLY the environment helper: no sourcing the build entry point,
// Gradle, cargo, chmod, version gates, packaging, or signing can run here.
const source = readFileSync(new URL("../../../scripts/build-all.sh", import.meta.url), "utf8")
const helper = source.match(/^configure_android_environment\(\) \{\n[\s\S]*?^\}/m)?.[0]
assert.ok(helper)
const pin = "27.0.12077973"

test("build-all NDK discovery respects SDK layouts and explicit roots without building", () => {
  const root = mkdtempSync(join(tmpdir(), "airferry-ndk-"))
  try {
    const home = join(root, "home")
    const sdk = join(home, "Android/Sdk")
    const ndk = join(sdk, "ndk", pin)
    const explicit = join(root, "custom NDK")
    for (const dir of [ndk, explicit]) {
      mkdirSync(join(dir, "toolchains/llvm"), { recursive: true })
      writeFileSync(join(dir, "source.properties"), `Pkg.Revision = ${pin}\n`)
    }
    const run = (env = {}) => spawnSync("bash", ["-c", `set -euo pipefail\n${helper}\nconfigure_android_environment\nprintf '%s\\n' "\${ANDROID_NDK_HOME:-UNSET}"`], {
      encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, ...env },
    })
    for (const env of [{}, { ANDROID_HOME: sdk }, { ANDROID_SDK_ROOT: sdk }]) {
      const result = run(env)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout.trim(), ndk)
    }
    const overridden = run({ ANDROID_HOME: sdk, ANDROID_NDK_HOME: explicit })
    assert.equal(overridden.status, 0, overridden.stderr)
    assert.equal(overridden.stdout.trim(), explicit)
    const invalid = run({ ANDROID_NDK_HOME: join(sdk, "ndk") })
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /NDK 根目录/)
    rmSync(ndk, { recursive: true })
    const fallback = run({ ANDROID_HOME: sdk })
    assert.equal(fallback.status, 0, fallback.stderr)
    assert.equal(fallback.stdout.trim(), "UNSET", "leave discovery to cargo-ndk")
    const explicitOnly = run({ HOME: join(root, "missing-home"), ANDROID_NDK_HOME: explicit })
    assert.equal(explicitOnly.status, 0, explicitOnly.stderr)
    assert.equal(explicitOnly.stdout.trim(), explicit)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
