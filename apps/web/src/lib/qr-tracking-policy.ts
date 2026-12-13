/** A fixed FAST ABI 2 workspace per worker. The native core owns cadence,
 * partial lock growth, nearest-slot assignment and shrink hysteresis. */
export const MAX_TRACKED_CODES = 16
const HEADER = 6
const INPUT = HEADER + 4 * MAX_TRACKED_CODES
const WORDS = INPUT + 4 * MAX_TRACKED_CODES
interface FastModule {
  HEAP32: Int32Array
  _malloc(size: number): number
  _airferry_wasm_track(ptr: number, words: number, op: number, count: number): number
}

export class TileTracker {
  private readonly wasm: FastModule
  private readonly ptr: number
  private readonly state: Int32Array

  constructor(wasm: FastModule) {
    this.wasm = wasm
    this.ptr = wasm._malloc(WORDS * 4)
    if (!this.ptr) throw new Error("FAST 跟踪缓存分配失败")
    // FAST has a fixed heap. The pixel scanner reads the same boxes directly.
    this.state = wasm.HEAP32.subarray(this.ptr >>> 2, (this.ptr >>> 2) + WORDS)
    this.reset()
  }
  reset(): void { this.state.fill(0) }
  get count(): number { return this.state[0] }
  get healthy(): number { return this.state[1] }
  get hintsPtr(): number { return this.ptr + HEADER * 4 }
  get boxes(): Int32Array { return this.state.subarray(HEADER, HEADER + 4 * this.count) }
  fullScan(): boolean { return this.wasm._airferry_wasm_track(this.ptr, WORDS, 0, 0) !== 0 }
  observe(results: readonly { bbox: Int32Array }[], full: boolean): void {
    const n = Math.min(results.length, MAX_TRACKED_CODES)
    for (let i = 0; i < n; ++i) this.state.set(results[i].bbox.subarray(0, 4), INPUT + i * 4)
    this.wasm._airferry_wasm_track(this.ptr, WORDS, full ? 2 : 1, n)
  }
  rebase(hints: number[]): void {
    const n = Math.min(hints.length >>> 2, MAX_TRACKED_CODES)
    this.state.set(hints.slice(0, n * 4), INPUT)
    this.wasm._airferry_wasm_track(this.ptr, WORDS, 3, n)
  }
}
