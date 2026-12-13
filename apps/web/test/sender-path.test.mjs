import assert from "node:assert/strict"
import test from "node:test"

import { normalizeSenderPath, senderPathForFile, uniqueSenderPath } from "../src/lib/sender-path.ts"
import { AF2_MAX_ORIGINAL_BYTES, MAX_ORIGINAL_BYTES, MAX_ORIGINAL_MIB, LARGE_TRANSFER_BYTES, sendLimitBytes, validPlaybackStart, SCENARIO_PRESETS, DEFAULT_CONFIG, normalizeConfig, presetForSymbolSize } from "../src/types.ts"

test("Web sender host limit matches the smallest bundled receiver budget", () => {
  assert.equal(MAX_ORIGINAL_BYTES, 8 * 1024 * 1024 * 1024)
  assert.equal(MAX_ORIGINAL_MIB, 8 * 1024)
  assert.ok(MAX_ORIGINAL_BYTES < AF2_MAX_ORIGINAL_BYTES)
  // The large-transfer confirmation sits strictly between normal and cap.
  assert.ok(LARGE_TRANSFER_BYTES < MAX_ORIGINAL_BYTES)
})

test("senderPathForFile preserves directory picker hierarchy", () => {
  assert.equal(
    senderPathForFile({ name: "foo.txt", webkitRelativePath: "Root/A/foo.txt" }),
    "Root/A/foo.txt"
  )
  assert.equal(
    senderPathForFile({ name: "foo.txt", webkitRelativePath: "Root/B/foo.txt" }),
    "Root/B/foo.txt"
  )
})

test("senderPathForFile prefers the explicit sibling path over the File property", () => {
  // Structured clone of a File re-serializes the browser-native
  // webkitRelativePath field (empty for picked/walked files); the JS-level
  // override is invisible across postMessage. The hierarchy therefore travels
  // as an explicit sibling path and must win — including over a blank native
  // field and over a stale native one.
  assert.equal(
    senderPathForFile({ name: "foo.txt", webkitRelativePath: "" }, "Root/A/foo.txt"),
    "Root/A/foo.txt"
  )
  assert.equal(
    senderPathForFile({ name: "foo.txt", webkitRelativePath: "stale/foo.txt" }, "Root/B/foo.txt"),
    "Root/B/foo.txt"
  )
  // Without an override the old behavior stands (native rel path, then name).
  assert.equal(
    senderPathForFile({ name: "plain.txt", webkitRelativePath: "" }),
    "plain.txt"
  )
})

test("uniqueSenderPath only renames a true full-path collision", () => {
  const used = new Set(["Root/A/foo.txt", "Root/B/foo.txt"])
  assert.equal(uniqueSenderPath(used, "Root/C/foo.txt"), "Root/C/foo.txt")
  assert.equal(uniqueSenderPath(used, "Root/A/foo.txt"), "Root/A/foo (1).txt")
})

test("uniqueSenderPath keeps a suffixed max-length component wire-legal", () => {
  const name = `${"a".repeat(251)}.txt`
  const used = new Set([name])
  const duplicate = uniqueSenderPath(used, name)
  assert.equal(duplicate, `${"a".repeat(247)} (1).txt`)
  assert.ok(new TextEncoder().encode(duplicate).byteLength <= 255)
})

test("normalizeSenderPath canonicalizes separators and rejects traversal", () => {
  assert.equal(normalizeSenderPath("Root\\A\\e\u0301.txt"), "Root/A/é.txt")
  assert.throws(() => normalizeSenderPath("Root/../secret.txt"), /包含 \.\./)
  assert.throws(() => normalizeSenderPath("Root/bad\nname.txt"), /控制字符/)
  assert.throws(() => normalizeSenderPath(`${"界".repeat(86)}.txt`), /单段超过 255 字节/)
})

test("uniqueSenderPath fails early when a 1024-byte path has no suffix room", () => {
  const path = [
    "a".repeat(255),
    "b".repeat(255),
    "c".repeat(255),
    "d".repeat(254),
    "x",
  ].join("/")
  assert.equal(new TextEncoder().encode(path).byteLength, 1024)
  assert.throws(() => uniqueSenderPath(new Set([path]), path), /无法为重名文件添加唯一后缀/)
})

test("native-only sizes require explicit selection and valid zero-based replay index", () => {
  const GiB = 1024 ** 3
  assert.equal(sendLimitBytes(), 8 * GiB)
  for (const [target, size] of [["universal", 8], ["android", 16], ["windows", 128]]) {
    const start = { target, firstChunk: size * 128 - 1 }
    assert.equal(validPlaybackStart(size * GiB, start), true)
    assert.equal(validPlaybackStart(size * GiB + 1, start), false)
    for (const firstChunk of [size * 128, -1, 0.1, Infinity]) {
      assert.equal(validPlaybackStart(size * GiB, { target, firstChunk }), false)
    }
  }
})

test("AFGrid phone profile is safe by default and QR remains selectable", () => {
  assert.equal(DEFAULT_CONFIG.symbolSize, 1680)
  assert.equal(DEFAULT_CONFIG.codeMode, "afgrid")
  assert.equal(normalizeConfig({ ...DEFAULT_CONFIG, codeMode: "afgrid3" }).codeMode, "afgrid")
  assert.equal(DEFAULT_CONFIG.redundancyPct, 5)
  assert.equal(DEFAULT_CONFIG.multiQr, 6)
  for (const { patch } of SCENARIO_PRESETS) {
    const config = { ...DEFAULT_CONFIG, ...patch }
    assert.deepEqual(normalizeConfig(config), config)
  }
  const qr = SCENARIO_PRESETS.find(p => p.id === "qr").patch
  assert.equal(qr.codeMode, "qr")
  assert.equal(qr.symbolSize, 1440)
  assert.equal(normalizeConfig({ ...DEFAULT_CONFIG, symbolSize: 1400 }).symbolSize, 1400)
  assert.equal(normalizeConfig({ ...DEFAULT_CONFIG, multiQr: 12 }).multiQr, 12)
  assert.equal(normalizeConfig({ ...DEFAULT_CONFIG, codeMode: "afgrid" }).codeMode, "afgrid")
  assert.equal(presetForSymbolSize(1400).id, "aggressive")
  assert.equal(presetForSymbolSize(1440).id, "v27")
  assert.equal(presetForSymbolSize(1680).id, "afgrid125")
  assert.equal(validPlaybackStart(1024, { target: "windows", firstChunk: 0, redundancyPct: 101 }), false)
})
