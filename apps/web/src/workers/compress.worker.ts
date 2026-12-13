/**
 * AF2 streaming preparation worker.
 *
 * Single bounded-memory pass over the user's selection (§9.3): every chunk is
 * assembled once from `File.slice()` reads, hashed incrementally (per-entry +
 * per-chunk BLAKE3). Large jobs only pre-encode the starting pair. During
 * playback the worker stages the next chunk from retained sources and produces
 * transferable QR matrices from the same WASM instance, on demand.
 *
 * Memory profile (bounded-memory by design constants, NOT by transfer size):
 *   - one chunk's raw bytes + one encode in flight during the pass/stage;
 *   - ≤ ENCODING_CACHE_CAP compressed/mixed cache, with RAW retention capped
 *     separately at RAW_ENCODING_CACHE_CAP; a RAW hit skips the per-epoch disk
 *     read + BLAKE3 + codec probe without imposing a 256 MiB media-cache floor;
 *   - BLAKE3 hashers only for entries STRADDLING the current chunk boundary
 *     (each is digested + freed the moment its entry's last byte is fed);
 *   - per-transfer metadata (paths/sizes/32-byte digests, ≤ 4096 entries).
 *
 * Prepare jobs are serialized through `prepareChain`, and only the LATEST
 * received jobId may commit its staging state or post `done`/`error`: a
 * stale job finishing late (slow reads) must never overwrite the newer
 * job's `active` — that race used to brick staging with
 * "staging state unavailable" after rapid re-sends.
 */

/// <reference lib="webworker" />

import {
  normalizeSenderPath,
  senderPathForFile,
  uniqueSenderPath,
  type SenderFileItem,
} from "@/lib/sender-path"
import { consumeEncodedChunk } from "@/lib/transfer-ownership"
import {
  ensureWasm, Blake3Wasm, encode_chunk_balanced, plan_chunks, raw_pass_codes, SenderBuilderWasm,
  type SenderSessionWasm,
} from "@/wasm/loader"
import { createChunkStager, type ChunkEncoding } from "@/lib/chunk-stager"
import { QR_QUEUE_CAPACITY, type QrFrameBatch } from "@/lib/qr-playback"
import {
  MAX_MULTI_QR, MAX_ORIGINAL_BYTES, MAX_ORIGINAL_MIB, WEB_CHUNK_BYTES, validPlaybackStart,
  sendLimitBytes, type CodeMode, type PlaybackStart
} from "@/types"

export const KIND_FILE = 1
export const KIND_UTF8_TEXT = 2
export const KIND_DIRECTORY = 3

/** Hard cap on cached chunk encodings. RAW chunks share the same budget:
 * media payloads are (almost) always RAW and used to be re-read + re-hashed +
 * re-probed from disk on EVERY epoch — the dominant stall of the streamed
 * pipeline. Bounded by the cap, NOT by transfer size. */
const ENCODING_CACHE_CAP = 256 * 1024 * 1024
/** Incompressible media used to retain no encoding cache at all. Keep the new
 * RAW fast path useful without adding a 256 MiB floor on low-memory browsers. */
const RAW_ENCODING_CACHE_CAP = 64 * 1024 * 1024

/** AF2 wire format: the Manifest carries at most 16384 entries. */
const MAX_ENTRIES = 16384

/** Max wait for the main thread's prepareContinue after the probe phase. */
const PROBE_TIMEOUT_MS = 5_000

export interface PreparedEntry {
  kind: number
  path: string
  size: number
  /** BLAKE3-256 of the entry content (32 bytes). */
  hash: Uint8Array
  /**
   * §9.3 resend-cache stamp for this item — the sender's local cache
   * invalidation key (SPEC §10.2: `(path, size, mtime)`; mtime is a LOCAL
   * cache key, never protocol identity). Files: `size:lastModified`.
   * Text (including synthetic .txt files) uses `t:size:blake3:hash`.
   */
  fingerprint: string
}

export interface EncodeParams extends PlaybackStart {
  /** Playout payload rate in bytes/sec — feeds the balanced codec policy. */
  channelBps: number
  /** Single-chunk transfers always escalate to the high-ratio preset. */
  forceFull: boolean
  /** Optional adaptive chunk raw size (`1..=8 MiB`); defaults to `WEB_CHUNK_BYTES`. */
  chunkRawSize?: number
}

/** One planned chunk: which item ranges assemble its raw bytes. */
interface PlannedChunk {
  segments: { item: number; start: number; len: number }[]
}

/** Byte source for one item: a lazily-sliced File or an in-memory text. */
type ItemSource = { file: File } | { bytes: Uint8Array }

/** Reuse the loaded BLAKE3 implementation; only generated text needs this
 * probe-time pass. Slice synthetic Files to avoid a whole-text byte copy. */
async function textFingerprint(source: ItemSource, size: number): Promise<string> {
  const hasher = new Blake3Wasm()
  try {
    const sliceSize = 1024 * 1024
    for (let start = 0; start < size; start += sliceSize) {
      hasher.update(await readSourceRange(source, start, Math.min(sliceSize, size - start)))
    }
    const hex = Array.from(hasher.digest(), (b) => b.toString(16).padStart(2, "0")).join("")
    return `t:${size}:blake3:${hex}`
  } finally {
    hasher.free()
  }
}

function post(msg: unknown, transfer: Transferable[] = []): void {
  ;(postMessage as (m: unknown, transfer?: Transferable[]) => void)(msg, transfer)
}

/** Retained sources, manifest inputs and encoder for the last committed prepare. */
let active: {
  jobId: number
  sources: ItemSource[]
  chunks: PlannedChunk[]
  chunkRawSize: number
  params: EncodeParams
  /** LRU of encodings, with a separate cap for RAW media. */
  encodings: Map<number, ChunkEncoding>
  encodingsBytes: number
  rawEncodingsBytes: number
  prepared: { entries: PreparedEntry[]; chunkHashes: Uint8Array[] } | null
  playback: {
    session: SenderSessionWasm
    stager: ReturnType<typeof createChunkStager>
    pulls: Promise<void>
    pending: number
  } | null
} | null = null

/** Latest prepare jobId RECEIVED (set synchronously, in receipt order). */
let latestPrepareJob: number | null = null

/**
 * Pending probe continuation: the cheap metadata-only probe phase handed
 * control to the main thread (§9.3 resend-cache lookup) and is waiting for
 * `prepareContinue` — `true` skips the whole read/hash/encode pass.
 */
let pendingContinue: { jobId: number; resolve: (useCache: boolean) => void } | null = null

/** Serializes prepare passes: one disk-hashing walk at a time. */
let prepareChain: Promise<void> = Promise.resolve()

async function readSourceRange(src: ItemSource, start: number, len: number): Promise<Uint8Array> {
  if ("file" in src) {
    const buf = await src.file.slice(start, start + len).arrayBuffer()
    if (buf.byteLength !== len) {
      throw new Error(
        `文件读取截断: 期望 ${len} 字节，实际读取 ${buf.byteLength} 字节（文件可能已被修改）`
      )
    }
    return new Uint8Array(buf)
  }
  if (start + len > src.bytes.length) throw new Error("读取分块时文件长度发生变化")
  return src.bytes.subarray(start, start + len)
}

/**
 * Assemble one chunk's raw bytes from its planned item ranges. `hashInto`
 * (stage path) is fed the same bytes incrementally — the RAW staging digest
 * comes out nearly free, keeping the BLAKE3 of an 8 MiB chunk on THIS thread
 * instead of the render thread.
 */
async function assembleChunk(
  a: NonNullable<typeof active>,
  index: number,
  hashInto?: Blake3Wasm
): Promise<Uint8Array> {
  const planned = a.chunks[index]
  if (planned.segments.length === 1) {
    const seg = planned.segments[0]
    const data = await readSourceRange(a.sources[seg.item], seg.start, seg.len)
    hashInto?.update(data)
    return data
  }
  const total = planned.segments.reduce((s, g) => s + g.len, 0)
  const out = new Uint8Array(total)
  let pos = 0
  for (const seg of planned.segments) {
    const part = await readSourceRange(a.sources[seg.item], seg.start, seg.len)
    out.set(part, pos)
    hashInto?.update(part)
    pos += seg.len
  }
  return out
}

/** Deterministic balanced encode (same inputs ⇒ same bytes, both at prepare
 * and at every later re-stage — the chunk's encoded_hash depends on it). */
function encodeChunk(
  a: NonNullable<typeof active>,
  raw: Uint8Array
): { codec: number; data: Uint8Array } {
  const enc = encode_chunk_balanced(
    raw,
    BigInt(Math.max(0, Math.round(a.params.channelBps))),
    a.params.forceFull
  )
  // into_data() consumes and destroys the wasm-bindgen handle. Never call
  // free() afterwards: the generated wrapper has already zeroed its pointer.
  const { codec, data } = consumeEncodedChunk(enc)
  if (codec !== 0 && data.length > 0 && data.length < raw.length) {
    return { codec, data }
  }
  // RAW marker (compression cannot win): stage as RAW with the raw bytes.
  return { codec: 0, data: new Uint8Array(0) }
}

function cacheEncoding(
  a: NonNullable<typeof active>,
  index: number,
  codec: number,
  data: Uint8Array,
  rawHash: Uint8Array
): void {
  // A duplicate/concurrent stage for the same index replaces the entry. Take
  // the old accounting out first; otherwise repeated overwrites inflate the
  // byte counters and evict unrelated hot chunks prematurely.
  const previous = a.encodings.get(index)
  if (previous) {
    a.encodings.delete(index)
    a.encodingsBytes -= previous.data.byteLength
    if (previous.codec === 0) a.rawEncodingsBytes -= previous.data.byteLength
  }
  while (
    (a.encodingsBytes + data.byteLength > ENCODING_CACHE_CAP ||
      (codec === 0 && a.rawEncodingsBytes + data.byteLength > RAW_ENCODING_CACHE_CAP)) &&
    a.encodings.size > 0
  ) {
    const oldest = a.encodings.keys().next().value as number
    const evict = a.encodings.get(oldest)
    a.encodings.delete(oldest)
    if (evict) {
      a.encodingsBytes -= evict.data.byteLength
      if (evict.codec === 0) a.rawEncodingsBytes -= evict.data.byteLength
    }
  }
  a.encodings.set(index, { codec, data, rawHash })
  a.encodingsBytes += data.byteLength
  if (codec === 0) a.rawEncodingsBytes += data.byteLength
}

function releaseActive(): void {
  const previous = active
  active = null
  previous?.playback?.session.free()
}

function playbackError(a: NonNullable<typeof active>, kind: string, error: unknown): void {
  if (active !== a) return
  const message = error instanceof Error ? error.message : String(error)
  releaseActive()
  post({ phase: "playbackError", jobId: a.jobId, kind, message })
}

/** Dedicated off-thread encoder port (second instance of this worker script).
 * Keeps multi-second scalar WASM compression off the QR-render event loop so
 * 60/120fps playback never stalls on >64 MiB compressible files. */
let encoderPort: MessagePort | null = null
let encoderReqSeq = 0
const pendingEncodes = new Map<
  number,
  { resolve: (r: { codec: number; data: Uint8Array }) => void; reject: (e: unknown) => void }
>()

function detachEncoderPort(reason = "encoder worker terminated"): void {
  if (encoderPort) {
    try { encoderPort.close() } catch {}
    encoderPort = null
  }
  for (const [id, waiter] of pendingEncodes) {
    pendingEncodes.delete(id)
    waiter.reject(new Error(reason))
  }
}

function attachEncoderPort(port: MessagePort): void {
  detachEncoderPort("encoder port replaced")
  encoderPort = port
  port.onmessage = (e: MessageEvent) => {
    const msg = e.data as {
      type?: string
      reqId?: number
      codec?: number
      data?: Uint8Array
      error?: string
    }
    if (!msg || typeof msg.reqId !== "number") return
    const waiter = pendingEncodes.get(msg.reqId)
    if (!waiter) return
    pendingEncodes.delete(msg.reqId)
    if (msg.type === "encodeResult" && msg.data instanceof Uint8Array && typeof msg.codec === "number") {
      waiter.resolve({ codec: msg.codec, data: msg.data })
    } else {
      waiter.reject(new Error(msg.error || "off-thread encode failed"))
    }
  }
  port.onmessageerror = () => {
    encoderPort = null
    for (const [id, waiter] of pendingEncodes) {
      pendingEncodes.delete(id)
      waiter.reject(new Error("encoder port message error"))
    }
  }
}

function startEncoderRole(port: MessagePort): void {
  port.onmessage = async (e: MessageEvent) => {
    const msg = e.data as {
      type?: string
      reqId?: number
      raw?: Uint8Array
      channelBps?: number
      forceFull?: boolean
    }
    if (!msg || msg.type !== "encodeChunk" || typeof msg.reqId !== "number" || !(msg.raw instanceof Uint8Array)) {
      return
    }
    const { reqId, raw, channelBps = 0, forceFull = false } = msg
    try {
      await ensureWasm()
      const enc = encode_chunk_balanced(
        raw,
        BigInt(Math.max(0, Math.round(channelBps))),
        forceFull === true
      )
      const { codec, data } = consumeEncodedChunk(enc)
      if (codec !== 0 && data.length > 0 && data.length < raw.length) {
        port.postMessage({ type: "encodeResult", reqId, codec, data }, [data.buffer as ArrayBuffer])
      } else {
        port.postMessage({ type: "encodeResult", reqId, codec: 0, data: raw }, [raw.buffer as ArrayBuffer])
      }
    } catch (err) {
      port.postMessage({
        type: "encodeError",
        reqId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

async function encodeChunkAsync(
  a: NonNullable<typeof active>,
  index: number,
  raw: Uint8Array
): Promise<{ codec: number; data: Uint8Array }> {
  const port = encoderPort
  if (!port) {
    const { codec, data: encoded } = encodeChunk(a, raw)
    return { codec, data: codec === 0 ? raw : encoded }
  }
  // assembleChunk can return a view into the retained text source. Only
  // transfer file slices and freshly assembled multi-source buffers.
  const segments = a.chunks[index].segments
  const borrowedSource = segments.length === 1 && !("file" in a.sources[segments[0].item])
  const transferable =
    !borrowedSource && raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
      ? raw
      : raw.slice()
  const reqId = ++encoderReqSeq
  try {
    return await new Promise<{ codec: number; data: Uint8Array }>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingEncodes.delete(reqId)) {
          reject(new Error("off-thread encode timed out"))
        }
      }, 60_000)
      pendingEncodes.set(reqId, {
        resolve: (r) => { clearTimeout(timer); resolve(r) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      port.postMessage(
        {
          type: "encodeChunk",
          reqId,
          raw: transferable,
          channelBps: a.params.channelBps,
          forceFull: a.params.forceFull,
        },
        [transferable.buffer as ArrayBuffer]
      )
    })
  } catch {
    // Fallback to inline encode if the helper worker exited or timed out.
    detachEncoderPort("encoder fallback")
    const fresh = borrowedSource ? raw : await assembleChunk(a, index)
    const { codec, data: encoded } = encodeChunk(a, fresh)
    return { codec, data: codec === 0 ? fresh : encoded }
  }
}

async function readChunkEncoding(
  a: NonNullable<typeof active>,
  index: number
): Promise<ChunkEncoding> {
  const cached = a.encodings.get(index)
  if (cached) {
    // Touch the existing entry in LRU order, without copying its bytes.
    a.encodings.delete(index)
    a.encodings.set(index, cached)
    return cached
  }
  const hasher = new Blake3Wasm()
  try {
    const raw = await assembleChunk(a, index, hasher)
    if (active !== a) throw new Error("prepared transfer was replaced")
    const rawHash = new Uint8Array(hasher.digest())
    const { codec, data } = await encodeChunkAsync(a, index, raw)
    if (active !== a) throw new Error("prepared transfer was replaced")
    // Sequential scans beyond the RAW cache retain the warm set instead of
    // evicting every block shortly before the next epoch needs it.
    if (codec !== 0 || a.rawEncodingsBytes + data.length <= RAW_ENCODING_CACHE_CAP) {
      cacheEncoding(a, index, codec, data, rawHash)
    }
    return { codec, data, rawHash }
  } finally {
    hasher.free()
  }
}

function startPlayback(
  a: NonNullable<typeof active>,
  symbolSize: number,
  redundancyPct: number,
  codeMode: CodeMode = "qr",
  cachedManifestHex?: string
): void {
  if (!a.prepared || a.playback) return
  const { entries, chunkHashes } = a.prepared
  let session: SenderSessionWasm
  const builder = new SenderBuilderWasm()
  let consumed = false
  try {
    if (cachedManifestHex !== undefined) {
      for (const e of entries) builder.add_cached_meta(e.kind, e.path, e.size)
      consumed = true
      session = builder.build_streamed_cached(
        cachedManifestHex, symbolSize, a.chunkRawSize, redundancyPct
      )
    } else {
      for (const e of entries) builder.add_meta(e.kind, e.path, e.size, e.hash)
      for (const hash of chunkHashes) builder.add_chunk_hash(hash)
      consumed = true
      session = builder.build_streamed(symbolSize, a.chunkRawSize, redundancyPct)
    }
  } catch (error) {
    // wasm-bindgen consumes the builder when either build method is called.
    if (!consumed) builder.free()
    playbackError(a, cachedManifestHex === undefined ? "init" : "cache", error)
    return
  }

  try {
    session.set_code_mode(codeMode === "qr" ? 0 : symbolSize === 2400 ? 2 : 1)
    session.set_start_chunk(a.params.firstChunk)
    const stager = createChunkStager({
      session,
      firstChunk: a.params.firstChunk,
      chunkCount: a.chunks.length,
      isLive: () => active === a,
      load: (index) => readChunkEncoding(a, index),
      onError: (index, error) => playbackError(a, "stage", `分块 ${index + 1}：${error}`),
    })
    a.playback = { session, stager, pulls: Promise.resolve(), pending: 0 }
    a.prepared = null
    post({
      phase: "playbackReady",
      jobId: a.jobId,
      manifestHex: cachedManifestHex === undefined ? session.manifest_json() : undefined,
    })
  } catch (error) {
    if (!a.playback) session.free()
    playbackError(a, "init", error)
  }
}

function pullQrFrames(
  a: NonNullable<typeof active>,
  count: number,
  batches: number,
  buffers: ArrayBuffer[] = []
): void {
  const playback = a.playback
  if (!playback || !Number.isInteger(batches) || batches < 1 ||
      playback.pending + batches > QR_QUEUE_CAPACITY ||
      !Number.isInteger(count) || count < 1 || count > MAX_MULTI_QR) return
  const { session, stager } = playback
  playback.pending += batches
  playback.pulls = playback.pulls.then(async () => {
    if (active !== a) return
    // Prime at the first visible demand, including a rotated start. Subsequent
    // pulls fill only the bounded QR queue and the actual successor slot.
    stager.prefetch()
    for (let i = 0; i < batches && active === a;) {
      let written: number
      try {
        written = session.next_qr_scratch(count)
      } catch (error) {
        const staged = stager.require(error)
        if (!staged) throw error
        await staged
        continue
      }
      // The WASM scratch view is overwritten on the next call. Reuse the
      // transferred buffer from a previously presented batch when it fits.
      const buffer = buffers[i]
      const matrix = buffer && buffer.byteLength >= written
        ? new Uint8Array(buffer, 0, written)
        : new Uint8Array(written)
      matrix.set(session.qr_scratch_view().subarray(0, written))
      const chunkIndex = session.current_chunk_index()
      const frame: QrFrameBatch = {
        type: "qrFrame", jobId: a.jobId, count, matrix,
        position: {
          frames: session.frames_emitted(), bytes: session.bytes_emitted(),
          firstPassBytes: session.first_pass_position(), epoch: session.epoch(), chunkIndex,
        },
      }
      playback.pending--
      post(frame, [matrix.buffer as ArrayBuffer])
      i++
      stager.prefetch()
    }
  }).catch((error: unknown) => playbackError(a, "frames", error))
}

async function runPrepare(
  jobId: number,
  files: SenderFileItem[] | undefined,
  text: string | undefined,
  name: string | undefined,
  params: EncodeParams
): Promise<void> {
  // Everything allocated here dies with this function unless the job is
  // still the latest one at commit time. `entryHashers` holds ONLY the
  // entries whose byte range the canonical walk has entered but not yet
  // completed — a hasher is digested and freed the moment its entry's last
  // byte is fed (see the early-finalize pass in the chunk loop), so peak
  // hasher count tracks entries straddling chunk boundaries, not the total
  // entry count. Directories never appear in segments; the protocol defines
  // their content hash as H(empty), computed once.
  let entryHashers: (Blake3Wasm | null)[] = []
  const freeLiveHashers = (): void => {
    for (let k = 0; k < entryHashers.length; k++) {
      const h = entryHashers[k]
      if (h) {
        try {
          h.free()
        } catch {
          /* already freed */
        }
        entryHashers[k] = null
      }
    }
  }
  try {
    await ensureWasm()
    if (latestPrepareJob !== jobId) return

    const limit = sendLimitBytes(params.target)
    const sources: ItemSource[] = []
    const metas: { kind: number; path: string; size: number; fingerprint: string }[] = []
    let displayName = "传输内容"

    if (typeof text === "string") {
      // NFC-normalize: the AF2 manifest validates paths as Unicode NFC and
      // rejects combining marks (macOS delivers NFD filenames by default).
      const cleanName = normalizeSenderPath(name?.trim() || "文字消息.txt")
      displayName = cleanName
      const encoded = new TextEncoder().encode(text)
      if (encoded.byteLength > MAX_ORIGINAL_BYTES) {
        throw new Error(`文字内容超过当前网页发送端 ${MAX_ORIGINAL_MIB} MiB 宿主上限`)
      }
      sources.push({ bytes: encoded })
      metas.push({
        kind: KIND_UTF8_TEXT,
        path: cleanName,
        size: encoded.byteLength,
        fingerprint: await textFingerprint({ bytes: encoded }, encoded.byteLength),
      })
    } else if (Array.isArray(files) && files.length > 0) {
      const first = files[0].file
      displayName = first.name
      if (files.length > 1) {
        displayName = `${first.name} 等 ${files.length} 个文件`
      }
      const usedPaths = new Set<string>()
      for (const item of files) {
        const file = item.file
        if (file.size > limit) {
          throw new Error(
            `${file.name} 超过所选接收端的 ${limit / 1024 ** 3} GiB 上限`
          )
        }
        // Directory hierarchy arrives in item.path: a webkitRelativePath
        // own-property override on the File does not survive the structured
        // clone into this worker (the clone re-serializes the browser-native
        // field, which is empty for picked/walked files).
        const filePath = uniqueSenderPath(usedPaths, senderPathForFile(file, item.path))
        usedPaths.add(filePath)
        sources.push({ file })
        metas.push({
          kind: KIND_FILE,
          path: filePath,
          size: file.size,
          fingerprint: item.generatedText
            ? await textFingerprint({ file }, file.size)
            : `${file.size}:${file.lastModified}`,
        })
      }
    }

    if (latestPrepareJob !== jobId) return

    // Structural gates BEFORE building any plan: an over-host-cap or >4096-entry
    // selection must fail here, not after materializing a huge chunk layout
    // (or worse, mid-pass).
    if (metas.length > MAX_ENTRIES) {
      throw new Error(`条目数 ${metas.length} 超过 AF2 协议上限 ${MAX_ENTRIES}（文件/文件夹数过多）`)
    }
    const totalBytes = metas.reduce((s, m) => s + m.size, 0)
    if (totalBytes === 0) {
      // AF2 cannot encode a zero-byte canonical stream (receiver OTI gate
      // rejects F=0). Fail with a user-readable message instead of the
      // internal plan_chunks error after this gate.
      throw new Error("所选内容全部为 0 字节（空文件/空文本），没有可传输的数据")
    }

    const chunkRawSize = params.chunkRawSize ?? WEB_CHUNK_BYTES
    if (!validPlaybackStart(totalBytes, params, chunkRawSize)) {
      throw new Error(`起始分块无效或所选内容超过接收端的 ${limit / 1024 ** 3} GiB 上限`)
    }

    // Canonical chunk layout (NFC-path sorted inside plan_chunks — the same
    // order the manifest assembles the stream with).
    const plan = JSON.parse(
      plan_chunks(
        new Uint8Array(metas.map((m) => m.kind)),
        metas.map((m) => m.path),
        new Float64Array(metas.map((m) => m.size)),
        chunkRawSize
      )
    ) as { chunks: number[][] }
    const chunks: PlannedChunk[] = plan.chunks.map((flat) => {
      const segments: { item: number; start: number; len: number }[] = []
      for (let i = 0; i < flat.length; i += 3) {
        segments.push({ item: flat[i], start: flat[i + 1], len: flat[i + 2] })
      }
      return { segments }
    })

    const staged: NonNullable<typeof active> = {
      jobId,
      sources,
      chunks,
      chunkRawSize,
      params,
      encodings: new Map(),
      encodingsBytes: 0,
      rawEncodingsBytes: 0,
      prepared: null,
      playback: null,
    }
    const probeEntries: PreparedEntry[] = metas.map((m) => ({
      kind: m.kind,
      path: m.path,
      size: m.size,
      // Hashes are unknown at probe time (empty placeholders); the cache-hit
      // payload never uses them.
      hash: new Uint8Array(0),
      fingerprint: m.fingerprint,
    }))
    post({
      phase: "probe",
      jobId,
      entries: probeEntries,
      chunkCount: chunks.length,
      chunkRawSize,
      totalBytes,
      displayName,
    })
    const useCache = await new Promise<boolean>((resolve) => {
      let settled = false
      pendingContinue = {
        jobId,
        resolve: (v: boolean) => {
          if (settled) return
          settled = true
          resolve(v)
        },
      }
      setTimeout(() => {
        if (pendingContinue?.jobId === jobId) {
          pendingContinue = null
          settled = true
          resolve(false)
        }
      }, PROBE_TIMEOUT_MS)
    })
    if (latestPrepareJob !== jobId) return
    if (useCache) {
      staged.prepared = { entries: probeEntries, chunkHashes: [] }
      active = staged
      post({
        phase: "done",
        jobId,
        streamed: true,
        cached: true,
        entries: probeEntries,
        chunkCount: chunks.length,
        chunkRawSize,
        totalBytes,
        displayName,
      })
      return
    }

    // §9.3 single pass: per-chunk hashing + balanced encoding, one chunk's
    // bytes live at a time. Entry hashers are finalized (digest + free) as
    // soon as the canonical walk feeds their entry's last byte.
    const emptyHasher = new Blake3Wasm()
    const EMPTY_HASH = new Uint8Array(emptyHasher.digest())
    emptyHasher.free()
    // plan_chunks emits no segment for a zero-byte entry, so its digest can
    // never arrive through the canonical walk below — seed it up front with
    // H(empty) (exactly what the core assigns to a size-0 entry) or the pass
    // would end with "entry hash missing" after reading every other file.
    const entryDigests: (Uint8Array | null)[] = metas.map((m) =>
      m.kind === KIND_DIRECTORY || m.size === 0 ? EMPTY_HASH : null
    )
    entryHashers = metas.map(() => null)
    const hashedLen: number[] = metas.map(() => 0)
    const chunkHashes: Uint8Array[] = []
    for (let i = 0; i < chunks.length; i++) {
      // A newer prepare was received while this pass was reading disk —
      // abort early instead of wasting IO and then racing the commit (the
      // finally clause releases any still-live hashers).
      if (latestPrepareJob !== jobId) {
        return
      }
      const raw = await assembleChunk(staged, i)
      if (latestPrepareJob !== jobId) return
      // Feed the entry hashers the same bytes in stream order. A chunk's
      // segments are already stream-ordered (plan_chunks emits them in
      // canonical order), so hashing each segment into its item's hasher
      // reproduces exactly one full pass per entry.
      const chunkHasher = new Blake3Wasm()
      try {
        let pos = 0
        for (const seg of chunks[i].segments) {
          const slice = raw.subarray(pos, pos + seg.len)
          const entryHasher = entryHashers[seg.item] ??= new Blake3Wasm()
          chunkHasher.update_pair(entryHasher, slice)
          hashedLen[seg.item] += seg.len
          pos += seg.len
        }
        chunkHashes.push(new Uint8Array(chunkHasher.digest()))
      } finally {
        chunkHasher.free()
      }
      // Early finalize: an entry fully covered by the walk so far is done —
      // digest and free NOW instead of holding one hasher per entry until
      // the end of the pass (matters at the 4096-entry ceiling).
      for (const seg of chunks[i].segments) {
        const it = seg.item
        const h = entryHashers[it]
        if (h && hashedLen[it] === metas[it].size) {
          entryDigests[it] = new Uint8Array(h.digest())
          h.free()
          entryHashers[it] = null
        }
      }
      // Prime ONLY the opening window (`distance < 2`) off-thread via encoderPort
      // instead of synchronously compressing <=64 MiB upfront during startup.
      const distance = (i + chunks.length - params.firstChunk) % chunks.length
      if (distance < 2) {
        // Even a RAW result comes back with a new ArrayBuffer owner. The
        // original view is detached by MessagePort.postMessage.
        const { codec, data } = await encodeChunkAsync(staged, i, raw)
        cacheEncoding(staged, i, codec, data, chunkHashes[i])
      }
      if ((i + 1) % 8 === 0 || i === chunks.length - 1) {
        post({ phase: "progress", jobId, done: i + 1, total: chunks.length })
      }
    }

    // The last chunk completes every remaining entry by construction.
    const entries: PreparedEntry[] = metas.map((m, i) => {
      const dg = entryDigests[i]
      if (!dg) throw new Error(`internal: entry hash missing for ${m.path}`)
      return {
        kind: m.kind,
        path: m.path,
        size: m.size,
        hash: dg,
        fingerprint: m.fingerprint,
      }
    })
    freeLiveHashers()
    entryHashers = []

    // Latest-wins commit: a job superseded while reading must not overwrite
    // the newer job's staging state (rapid re-send race).
    if (latestPrepareJob !== jobId) return
    staged.prepared = { entries, chunkHashes }
    active = staged
    post({
      phase: "done",
      jobId,
      streamed: true,
      entries,
      chunkCount: chunks.length,
      chunkRawSize,
      totalBytes,
      displayName,
    })
  } catch (err: unknown) {
    if (latestPrepareJob === jobId) {
      active = null
      post({
        phase: "error",
        message: err instanceof Error ? err.message : String(err),
        jobId,
      })
    }
  } finally {
    freeLiveHashers()
  }
}

self.addEventListener("message", (e: MessageEvent) => {
  const data = e.data
  if (!data || typeof data !== "object") return

  if (data.type === "passEstimate") {
    const { port, totalBytes, entryBytes, symbolSize, redundancyPct, firstChunk, chunkRawSize } = data
    const chunkBytes = typeof chunkRawSize === "number" && chunkRawSize > 0 ? chunkRawSize : WEB_CHUNK_BYTES
    const manifestLen = 80 + entryBytes + Math.ceil(totalBytes / chunkBytes) * 32
    void ensureWasm()
      .then(() => port.postMessage(raw_pass_codes(totalBytes, manifestLen, symbolSize, chunkBytes, redundancyPct, firstChunk)))
      .catch(() => port.postMessage(0))
      .finally(() => port.close())
    return
  }

  if (data.type === "wasm-init") {
    post({ phase: "ready" })
    return
  }

  if (data.type === "attachEncoderPort" && data.port instanceof MessagePort) {
    attachEncoderPort(data.port)
    return
  }

  if (data.type === "detachEncoderPort") {
    detachEncoderPort("encoder worker error")
    return
  }

  if (data.type === "encoderRole" && data.port instanceof MessagePort) {
    startEncoderRole(data.port)
    return
  }

  if (data.type === "prepareContinue") {
    const { jobId, useCache } = data as { jobId: number; useCache: boolean }
    if (pendingContinue?.jobId === jobId) {
      const resolve = pendingContinue.resolve
      pendingContinue = null
      resolve(!!useCache)
    }
    return
  }

  if (data.type === "startPlayback") {
    const a = active
    if (a && a.jobId === data.jobId) {
      startPlayback(
        a,
        data.symbolSize,
        data.redundancyPct,
        data.codeMode === "afgrid" ? "afgrid" : "qr",
        data.cachedManifestHex
      )
    }
    return
  }

  if (data.type === "qrPull") {
    const a = active
    if (a && a.jobId === data.jobId) pullQrFrames(a, data.count, data.batches, data.buffers)
    return
  }

  // Unknown message types are ignored: the fall-through below STARTS a prepare
  // pass, so an unrecognized message (a future protocol addition, a stray
  // postMessage) must never be mistaken for a job with undefined fields.
  const { jobId, files, text, name, encodeParams } = data as {
    jobId?: number
    files?: SenderFileItem[]
    text?: string
    name?: string
    encodeParams?: EncodeParams
  }
  if (typeof jobId !== "number" || (!files && text === undefined)) return
  const requestedBps = Number(encodeParams?.channelBps ?? 0)
  const params: EncodeParams = {
    channelBps: Number.isFinite(requestedBps)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(requestedBps)))
      : 0,
    forceFull: encodeParams?.forceFull === true,
    target: encodeParams?.target ?? "universal",
    firstChunk: encodeParams?.firstChunk ?? 0,
    redundancyPct: encodeParams?.redundancyPct,
    chunkRawSize: encodeParams?.chunkRawSize,
  }

  // Respond immediately so the UI flips to "reading" without waiting behind
  // a still-running older pass; the pass itself is serialized.
  post({ phase: "reading", jobId })
  latestPrepareJob = jobId
  releaseActive()
  if (pendingContinue && pendingContinue.jobId !== jobId) {
    const resolve = pendingContinue.resolve
    pendingContinue = null
    resolve(false)
  }
  prepareChain = prepareChain.then(() =>
    runPrepare(jobId, files, text, name, params)
  )
})
