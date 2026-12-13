import type { SenderSessionWasm } from "@/wasm/loader"

const NOT_STAGED_RE = /^AF2_CHUNK_NOT_STAGED:(\d+)$/

export interface ChunkEncoding {
  codec: number
  data: Uint8Array
  rawHash: Uint8Array
}

interface ChunkStagerOptions {
  session: SenderSessionWasm
  chunkCount: number
  firstChunk: number
  isLive: () => boolean
  load: (index: number) => ChunkEncoding | Promise<ChunkEncoding>
  onError: (index: number, error: unknown) => void
}

/** Stage the successor while the sender still emits the current window.
 * Disk reads are serialized and repeated requests share a single result. */
export function createChunkStager({
  session, chunkCount, firstChunk, isLive, load, onError,
}: ChunkStagerOptions) {
  const pending = new Map<number, Promise<void>>()
  let chain = Promise.resolve()
  let primed = false

  const ready = Promise.resolve()
  const stage = (index: number): Promise<void> => {
    if (!isLive() || session.is_staged(index)) return ready
    const existing = pending.get(index)
    if (existing) return existing

    const next = chain.then(async () => {
      if (!isLive()) return
      const { codec, data, rawHash } = await load(index)
      if (isLive()) session.stage_chunk(index, codec, data, rawHash)
    }).finally(() => pending.delete(index))
    pending.set(index, next)
    chain = next.catch((error: unknown) => {
      if (isLive()) onError(index, error)
    })
    return next
  }

  return {
    prefetch(): void {
      if (!primed) {
        primed = true
        void stage(firstChunk)
        void stage((firstChunk + 1) % chunkCount)
        return
      }
      // The last recovery passes may revisit only a suffix of the playlist.
      void stage(session.next_chunk_index())
    },
    require(error: unknown): Promise<void> | null {
      const message = error instanceof Error ? error.message : String(error)
      const match = NOT_STAGED_RE.exec(message)
      const index = match ? Number(match[1]) : -1
      return index >= 0 && index < chunkCount ? stage(index) : null
    },
  }
}
