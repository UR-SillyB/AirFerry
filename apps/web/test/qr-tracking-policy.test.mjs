import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync, existsSync } from "node:fs"
import { TileTracker } from "../src/lib/qr-tracking-policy.ts"

const binary = new URL("../src/fastzxing/airferry_zxing.wasm", import.meta.url)
const needsBuild = { skip: !existsSync(binary) && "build FAST first" }
async function tracker() {
  const load = (await import("../src/fastzxing/airferry_zxing.js")).default
  const compiled = new WebAssembly.Module(readFileSync(binary))
  const wasm = await load({ instantiateWasm: (imports, ready) => ready(new WebAssembly.Instance(compiled, imports)) })
  assert.equal(wasm._airferry_wasm_abi_version(), 2)
  return new TileTracker(wasm)
}
const box = (x, y) => ({ bbox: Int32Array.of(x, y, x + 100, y + 100) })
const grid = [box(0, 0), box(105, 0), box(0, 105), box(105, 105)]

test("shared FAST tracker preserves a healthy ROI lock across smaller full scans", needsBuild, async () => {
  const t = await tracker()
  t.observe(grid, true)
  t.observe(grid.slice(0, 3), true)
  t.observe(grid.slice(0, 3), true)
  t.observe(grid, false) // complete ROI cancels shrink streak
  t.observe(grid.slice(0, 3), true)
  t.observe(grid.slice(0, 3), false)
  t.observe(grid.slice(0, 3), true)
  assert.equal(t.count, 4)
  t.observe(grid.slice(0, 3), true)
  assert.equal(t.count, 3)
})

test("complementary discoveries grow only around a shared anchor", needsBuild, async () => {
  const t = await tracker()
  const next = [box(107, 3), box(1, 104), box(107, 105)]
  t.observe(grid.slice(0, 3), true)
  t.observe(next, true)
  assert.deepEqual(t.boxes, Int32Array.from([...next, grid[0]].flatMap(r => [...r.bbox])))
  t.reset()
  t.observe(grid.slice(0, 3), true)
  t.observe([box(300, 0), box(405, 0)], true)
  assert.equal(t.count, 3)
  t.rebase(Array(20 * 4).fill(10))
  assert.equal(t.count, 16)
})

test("full-frame probes cool down on healthy hits, then quickly reacquire a hidden lane", needsBuild, async () => {
  const t = await tracker()
  const full = []
  for (let i = 1; i <= 151; i++) {
    const due = t.fullScan()
    if (due) full.push(i)
    t.observe(grid, due)
  }
  assert.deepEqual(full, [1, 3, 9, 150])
  for (let i = 0; i < 5; ++i) {
    assert.equal(t.fullScan(), false)
    t.observe(grid.slice(1), false)
  }
  assert.equal(t.fullScan(), true)
  t.reset()
  assert.equal(t.count, 0)
  assert.equal(t.fullScan(), true)
})
