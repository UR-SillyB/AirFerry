/**
 * AF2 Receive worker (with §12 OPFS bounded-memory spill + crash-safe resume).
 *
 * Ingests AF2 frame byte arrays into `ReceiverSessionWasm`, spills completed
 * chunks to Origin Private File System (`af2-<tid>.partial`) via synchronous
 * access handles, journals completed bits to `af2-<tid>.ledger.jsonl`, and
 * materializes entries at completion without holding the full canonical stream
 * in memory. Falls back to an in-memory Map when OPFS is unavailable.
 */

/// <reference lib="webworker" />

import { ReceiverSessionWasm, cache_budget, ensureWasm } from "@/wasm/loader"
import { ChunkStore, OpfsJournal, openEquationStore, openSymbolScratch, sweepOrphanPartials } from "./receive-storage"

export const KIND_FILE = 1
export const KIND_UTF8_TEXT = 2
export const KIND_DIRECTORY = 3

// Keep text materialization aligned with Android/Windows. The final verifier
// still validates arbitrarily large UTF-8 entries incrementally; only the
// copy-to-UI path is capped so one hostile "text" entry cannot freeze the UI.
const TEXT_UI_MAX_BYTES = 256 * 1024

export interface ManifestEntryDto {
  kind: number
  path: string
  /** §7.2 save-time sanitized name (equals path when nothing needed fixing). */
  save_path?: string
  offset: number
  size: number
}

export interface MetaInfo {
  displayName: string
  transferIdHex: string
  contentIdHex: string
  totalRawSize: number
  entryCount: number
  chunkCount: number
  chunkRawSize: number
  /** Wire symbol size T observed by the Rust receiver (0 before lock). */
  symbolSize: number
  metaConfirmed: boolean
  /** v1-magic frames rejected so far; > 0 ⇒ the peer runs protocol 1. */
  legacyPeerFrames: number
  /** Canonical ROOT frame bytes re-encoded for the §12 resume ledger. */
  rootFrameHex: string
  entries: ManifestEntryDto[]
}

export interface RecoveredText {
  kind: "text"
  text: string
  validUtf8: boolean
  name?: string
}

export interface RecoveredFile {
  kind: "file"
  name: string
  data: Blob
}

export interface RecoveredBundle {
  kind: "bundle"
  entries: RecoveredFile[]
}

export type Recovered = RecoveredText | RecoveredFile | RecoveredBundle

// ---------------------------------------------------------------------------
// Worker state
// ---------------------------------------------------------------------------

let session: ReceiverSessionWasm | null = null
let activeJobId = -1
let lastMetaSent = false
let totalAcceptedSymbols = 0
let opfsDirHandle: FileSystemDirectoryHandle | null = null
let chunkStore = new ChunkStore()
let journal = new OpfsJournal()
let pendingReverify: Set<number> | null = null
let nextReverifyMs = 0
/** Chunk indices that completed BEFORE the Manifest decoded (§11 ⑥b gap). */
let preManifestChunks: Set<number> | null = null
let manifestDecoded = false
let resumeChecked = false
let ingestPaused = false
let lastStatusPostMs = 0
let lastStatusMetaConfirmed = false
let lastStatusDecodedBlocks = -1
let lastStatusLegacyFrames = 0
const STATUS_POST_INTERVAL_MS = 90
/** A result has been posted but the UI has not yet acknowledged ownership.
 * Keep the resume ledger until that acknowledgement: terminating/crashing the
 * worker between assembly and UI delivery must remain an at-least-once
 * recovery, not turn a complete transfer into an unresumable orphan spill. */
let pendingResultAckJobId: number | null = null

async function getOpfsDir(): Promise<FileSystemDirectoryHandle | null> {
  if (opfsDirHandle) return opfsDirHandle
  try {
    if (typeof navigator !== "undefined" && navigator.storage && typeof navigator.storage.getDirectory === "function") {
      opfsDirHandle = await navigator.storage.getDirectory()
      return opfsDirHandle
    }
  } catch {}
  return null
}

function post(msg: unknown, transfer: Transferable[] = []): void {
  ;(postMessage as (m: unknown, transfer?: Transferable[]) => void)(msg, transfer)
}

let scratch: Awaited<ReturnType<typeof openSymbolScratch>> = null
let storageChecked = false
let durable = false
let equations: Awaited<ReturnType<typeof openEquationStore>> = null

function closeCaches(mode: "discard" | "keep" | "relock"): void {
  if (equations && session) {
    if (mode === "discard") session.discard_equations()
    if (mode === "keep") session.flush_equations()
  }
  if (scratch || equations) session?.detach_storage()
  closeScratch()
  equations?.close()
  equations = null
  storageChecked = false
  durable = false
}

async function prepareStorage(rx: ReceiverSessionWasm, meta: MetaInfo): Promise<void> {
  if (storageChecked || !meta.transferIdHex || !meta.totalRawSize) return
  storageChecked = true
  // Smaller objects fit even the memory-only path. Their per-chunk ledger
  // is still opened normally when the completed bytes are drained.
  if (meta.totalRawSize < 256 * 1024) return
  const dir = await getOpfsDir()
  const storage = await chunkStore.preflight(dir, meta.transferIdHex, meta.totalRawSize)
  if (!storage) return
  durable = true
  const [journalCap, scratchCap] = cache_budget(storage.remaining, storage.free ?? Number.MAX_SAFE_INTEGER)
  equations = await openEquationStore(dir, meta.transferIdHex, journalCap)
  if (equations && !rx.set_equation_store(equations.exchange, equations.capacity)) {
    equations.close()
    equations = null
  }
  if (meta.chunkCount > 1 && (meta.totalRawSize > 32 * 1024 * 1024 || meta.chunkCount > 32)) {
    scratch = await openSymbolScratch(dir, storage.remaining, undefined, scratchCap)
    if (scratch) rx.set_capped_scratch(scratch.exchange, scratch.capacity)
  }
}

function closeScratch(): void {
  scratch?.close()
  scratch = null
}

async function dropSession(): Promise<void> {
  closeCaches("discard")
  if (session) {
    try {
      session.free()
    } catch (_) {}
    session = null
  }
  lastMetaSent = false
  totalAcceptedSymbols = 0
  pendingReverify = null
  preManifestChunks = null
  manifestDecoded = false
  invalidateMetaCache()
  ingestPaused = false
  lastStatusPostMs = 0
  lastStatusMetaConfirmed = false
  lastStatusDecodedBlocks = -1
  lastStatusLegacyFrames = 0
  const resultWasPending = pendingResultAckJobId !== null
  let mayDiscardJournal = true
  if (resultWasPending) {
    // A reset can overtake UI acknowledgement only during teardown/crash-like
    // paths. Persist the lazy-Blob release moment before deleting the sole
    // resume record. If OPFS cannot create that marker, preserve the valid
    // ledger so the old backing remains protected across Worker replacement.
    mayDiscardJournal = await chunkStore.release()
  }
  await chunkStore.discard()
  if (mayDiscardJournal) {
    await journal.discard()
  } else {
    post({
      type: "warn",
      message: "接收结果已交付，但释放标记持久化失败；已保留断点账本以保护下载数据",
      jobId: pendingResultAckJobId,
    })
  }
  // A deliberately preserved journal must not stay logically bound to the
  // next session: same-transfer init is idempotent and would otherwise append
  // to the completed transfer's old ledger without a fresh header.
  chunkStore = new ChunkStore()
  journal = new OpfsJournal()
  pendingResultAckJobId = null
}

function readMeta(s: ReceiverSessionWasm): MetaInfo {
  const snap = JSON.parse(s.snapshot_json()) as {
    schema_version: number
    meta_confirmed: boolean
    transfer_id_hex: string
    content_id_hex: string
    root_frame_hex?: string
    total_raw_size: number
    entry_count: number
    chunk_count: number
    chunk_raw_size: number
    symbol_size?: number
    legacy_peer_frames?: number
    entries?: ManifestEntryDto[]
  }
  // Resolve the display name once per manifest, even for 4096-entry bundles.
  const entries = Array.isArray(snap.entries) ? snap.entries : []
  const files = entries.filter(e => e.kind !== KIND_DIRECTORY)
  const count = files.length || snap.entry_count
  const displayName = files.length === 1
    ? files[0].save_path || files[0].path || "文件传输"
    : count > 1 ? `多文件传输包 (${count} 项)` : snap.total_raw_size ? "文件传输" : ""
  return {
    displayName,
    transferIdHex: snap.transfer_id_hex || "",
    contentIdHex: snap.content_id_hex || "",
    totalRawSize: Number(snap.total_raw_size || 0),
    entryCount: snap.entry_count || 0,
    chunkCount: snap.chunk_count || 0,
    chunkRawSize: snap.chunk_raw_size || 0,
    symbolSize: Number(snap.symbol_size || 0),
    metaConfirmed: snap.meta_confirmed === true,
    legacyPeerFrames: Number(snap.legacy_peer_frames || 0),
    rootFrameHex: snap.root_frame_hex || "",
    entries,
  }
}

// ---------------------------------------------------------------------------
// Only the pre-lock legacy diagnostic needs polling. Once ROOT is locked,
// the canonical snapshot changes on an accepted ROOT (including instance
// switches within the same transfer), ManifestReady, resume or reset.
let metaCache: { at: number; meta: MetaInfo } | null = null

function invalidateMetaCache(): void {
  metaCache = null
}

function readMetaCached(s: ReceiverSessionWasm, force = false): MetaInfo {
  if (!force && metaCache &&
      (metaCache.meta.metaConfirmed || Date.now() - metaCache.at < 150)) {
    return metaCache.meta
  }
  const meta = readMeta(s)
  metaCache = { at: Date.now(), meta }
  return meta
}

async function discardResumeCandidate(
  dir: FileSystemDirectoryHandle | null,
  transferIdHex: string
): Promise<void> {
  if (!dir) return
  try { await dir.removeEntry(`af2-${transferIdHex}.ledger.jsonl`) } catch {}
  try { await dir.removeEntry(`af2-${transferIdHex}.partial`) } catch {}
  try { await dir.removeEntry(`af2-${transferIdHex}.released`) } catch {}
}

async function tryResume(): Promise<void> {
  if (resumeChecked || (session && session.is_complete())) return
  resumeChecked = true
  const dir = await getOpfsDir()
  const attempted = new Set<string>()
  while (true) {
    const latest = await OpfsJournal.loadMostRecent(dir)
    if (!latest) return
    if (attempted.has(latest.transferIdHex)) return
    attempted.add(latest.transferIdHex)
    if (!session) session = new ReceiverSessionWasm()
    const ok = session.resume(latest.rootFrameBytes, new Uint32Array(latest.completed))
    if (!ok) {
      // Structurally valid JSON can still carry a semantically invalid ROOT.
      // Remove only this unusable candidate, then fall back to the next older
      // valid journal instead of letting it mask every other resumable task.
      await discardResumeCandidate(dir, latest.transferIdHex)
      continue
    }
    const resumedMeta = readMetaCached(session, true)
    if (
      resumedMeta.transferIdHex !== latest.transferIdHex ||
      resumedMeta.chunkRawSize !== latest.chunkRawSize
    ) {
      // The filename/header pair is only a storage hint. The ROOT is the
      // authority for transfer identity and geometry; never let a forged
      // header bind storage owned by a different ROOT.
      try { session.free() } catch {}
      session = null
      invalidateMetaCache()
      await discardResumeCandidate(dir, latest.transferIdHex)
      continue
    }
    const completed = latest.completed.filter((index) => index < resumedMeta.chunkCount)
    // Resume must not create an empty .partial file when the durable backing
    // file has disappeared; reverification below invalidates missing bits so
    // the sender can re-supply exactly those chunks.
    await chunkStore.init(dir, latest.transferIdHex, { create: false })
    chunkStore.markResumed(completed)
    pendingReverify = new Set(completed)
    nextReverifyMs = 0
    // Rebind without truncating the valid root header / prior commit records.
    await journal.openExisting(dir, latest.transferIdHex)
    return
  }
}

async function reverifyResumedChunks(meta: MetaInfo): Promise<void> {
  if (!pendingReverify || pendingReverify.size === 0 || !session || !meta.metaConfirmed) return
  // Avoid an unbroken multi-GiB read and hash pass while the camera runs.
  const drain = session.is_complete()
  const now = performance.now()
  if (!drain && now < nextReverifyMs) return
  nextReverifyMs = now + 150
  for (const idx of pendingReverify) {
    const chunkBytes = chunkStore.readChunk(idx, meta.chunkRawSize, meta.totalRawSize)
    pendingReverify.delete(idx)
    if (!chunkBytes || !session.verify_chunk(idx, chunkBytes)) {
      const durable = chunkStore.isDurable(idx)
      session.invalidate_chunk(idx)
      chunkStore.invalidate(idx)
      if (durable) await journal.invalidate(idx)
      break
    }
    if (!drain) break
  }
  if (pendingReverify.size === 0) pendingReverify = null
}

// Chunks that completed BEFORE the Manifest decoded were accepted without the
// ROOT-bound chunk-hash table (§11 ⑥b could not run). The core evicts such
// chunks from its own resident ledger at ManifestReady, but spilled copies
// live in this worker's store/journal — re-verify them against the
// now-known table and invalidate the bad ones so the sender's next epoch
// re-supplies them immediately instead of an epoch later at assemble time.
async function reverifyPreManifestChunks(meta: MetaInfo): Promise<void> {
  if (!preManifestChunks || preManifestChunks.size === 0 || !session) return
  for (const idx of Array.from(preManifestChunks)) {
    preManifestChunks.delete(idx)
    if (!chunkStore.has(idx)) continue
    const chunkBytes = chunkStore.readChunk(idx, meta.chunkRawSize, meta.totalRawSize)
    if (chunkBytes && session.verify_chunk(idx, chunkBytes)) continue
    const durable = chunkStore.isDurable(idx)
    session.invalidate_chunk(idx)
    chunkStore.invalidate(idx)
    if (durable) await journal.invalidate(idx)
  }
  if (preManifestChunks.size === 0) preManifestChunks = null
}

async function ingestBatch(frames: Uint8Array[], jobId: number): Promise<{
  complete: boolean
  acceptedCount: number
  snapshot: Record<string, unknown>
}> {
  if (!resumeChecked) await tryResume()
  // Rejected candidates can clear the session; always allocate after probing.
  if (!session) session = new ReceiverSessionWasm()

  let acceptedCount = 0
  for (const frame of frames) {
    const rawWord = session.ingest(frame)
    const word = typeof rawWord === "bigint" ? rawWord : BigInt(rawWord)
    const ERROR_RECEIVED = 0xFFFFFFFFn
    if (((word >> 32n) & 0xFFFFFFFFn) === ERROR_RECEIVED) {
      continue
    }
    const accepted = ((word >> 1n) & 1n) !== 0n
    const manifestReady = ((word >> 2n) & 1n) !== 0n
    const chunkReady = ((word >> 3n) & 1n) !== 0n
    // Bit 4 is the ONLY relock signal. The old `accepted && received === 0`
    // heuristic also matched the first accepted META frame of a §12-resumed
    // session (its received counter is still zero), spuriously deleting the
    // resumed spill/ledger and making the transfer impossible to finish.
    const relocked = ((word >> 4n) & 1n) !== 0n
    const receivedSymbols = Number((word >> 32n) & 0xFFFFFFFFn)
    // The packed counter is maintained by Rust from genuinely novel
    // `(sbn, esi)` equations. Do not derive progress from the generic accepted
    // bit: ROOT/META are accepted too, and camera duplicates add no rank.
    totalAcceptedSymbols = receivedSymbols

    if (accepted) {
      acceptedCount++
      // AF2 header byte 3 is the frame type. Rust already validated the
      // header and CRC, and reports duplicate ROOT frames as unaccepted.
      // Type 1 (ROOT), 4 (CONTROL_BUNDLE), 5 (INLINE_SMALL), and 7 (INLINE_FEC) can all lock
      // or switch the transfer root.
      if (frame[3] === 1 || frame[3] === 4 || frame[3] === 5 || frame[3] === 7) invalidateMetaCache()
    }
    if (relocked) {
      // A foreign transfer owns the session now, but the old transfer may
      // resume later. Do not call release(): its marker means UI delivery,
      // not suspension. Detach closes the exclusive handle without unlinking.
      closeCaches("relock")
      chunkStore.detach()
      journal.detach()
      pendingResultAckJobId = null
      lastMetaSent = false
      lastPostedFileName = ""
      lastPostedMetaTid = ""
      totalAcceptedSymbols = 0
      pendingReverify = null
      preManifestChunks = null
      manifestDecoded = false
      invalidateMetaCache()
      post({ type: "relock", jobId })
    }
    // Bind before the next SYMBOL in this same batch. Attaching at the
    // end of a batch can miss an entire object (especially on resume).
    if (!storageChecked && (accepted || relocked)) await prepareStorage(session, readMetaCached(session, true))
    // Also post initial meta when ROOT locks (entry count + total size available)
    if (accepted && !lastMetaSent) {
      maybePostMeta(jobId)
    }
    if (manifestReady) {
      manifestDecoded = true
      // The manifest supplies the final entry list.
      const m = readMetaCached(session, true)
      await reverifyPreManifestChunks(m)
      if (pendingReverify?.size) await reverifyResumedChunks(m)
      maybePostMeta(jobId)
    }
    if (chunkReady) {
      const idx = session.last_chunk_index()
      if (idx < 0) {
        throw new Error("AF2 native state reported chunkReady without a completed chunk index")
      }
      if (!manifestDecoded) {
        ;(preManifestChunks ??= new Set<number>()).add(idx)
      }
      const bytes = session.take_chunk(idx)
      if (bytes.length === 0) {
        // Rust reported chunkReady but take_chunk produced nothing: the
        // resident ledger and the native chunk slot disagree. Silently
        // skipping would mark the chunk lost-but-finished and wedge assemble
        // at 99% — surface it through the fatal error channel instead.
        throw new Error(
          `chunkReady 报告的分块 ${idx} take_chunk 返回 0 字节（接收器内部状态不一致）`
        )
      }
      if (bytes.length > 0) {
        // Force only when the cache predates the ROOT lock (journal.init
        // needs rootFrameHex; a chunk completing before any fresh readMeta
        // would otherwise see the empty placeholder).
        const snap = readMetaCached(session, !metaCache || metaCache.meta.rootFrameHex === "")
        if (!chunkStore.has(idx)) {
          const dir = await getOpfsDir()
          await chunkStore.init(dir, snap.transferIdHex)
          const storage = chunkStore.writeChunk(
            idx, snap.chunkRawSize, bytes, snap.totalRawSize
          )
          // Only durable OPFS chunks belong in the crash-resume ledger. A
          // memory fallback is valid for the current session but must be
          // retransmitted after a crash.
          if (storage === "disk" && snap.rootFrameHex) {
            await journal.init(dir, snap.transferIdHex, snap.chunkRawSize, snap.rootFrameHex)
            await journal.commit(idx)
          }
        }
      }
      maybePostMeta(jobId)
    }
  }

  const meta = readMetaCached(session)
  if (manifestDecoded && pendingReverify?.size) await reverifyResumedChunks(meta)
  // Completion requires the decoded Manifest (entries non-empty): the core may
  // report all chunks done BEFORE the Manifest object is recovered. Staging
  // without the entry table would fail the final gate (or emit an empty
  // bundle) — keep ingesting instead; the manifest interleave delivers it and
  // every later batch re-announces complete=true.
  const isComplete =
    meta.metaConfirmed &&
    meta.chunkCount > 0 &&
    meta.entries.length > 0 &&
    !pendingReverify?.size &&
    session.is_complete() &&
    chunkStore.completedCount >= meta.chunkCount

  const t = meta.symbolSize > 0 ? meta.symbolSize : 1024
  const totalSymbols =
    meta.totalRawSize > 0 ? Math.ceil(meta.totalRawSize / t) : meta.chunkCount * 1024
  const tail = meta.chunkCount * meta.chunkRawSize - meta.totalRawSize
  const verifiedBytes = chunkStore.completedCount * meta.chunkRawSize -
    (chunkStore.has(meta.chunkCount - 1) ? tail : 0)
  const decodedSymbols = Math.ceil(verifiedBytes / t)
  const live = session.live_progress()

  const snapshot = {
    totalSymbols,
    decodedSymbols,
    receivedSymbols: totalAcceptedSymbols,
    decodedBlocks: chunkStore.completedCount,
    usefulSymbols: Number(BigInt.asUintN(32, live)),
    firstMissing: Number(BigInt.asIntN(32, live >> 32n)),
    totalBlocks: meta.chunkCount,
    decodedFraction: meta.totalRawSize > 0 ? verifiedBytes / meta.totalRawSize : 0,
    metaConfirmed: meta.metaConfirmed,
    symbolSize: meta.symbolSize,
    legacyPeerFrames: meta.legacyPeerFrames,
    complete: isComplete,
    fileName: meta.displayName,
    fileSize: meta.totalRawSize,
    totalRawSize: meta.totalRawSize,
    transferIdHex: meta.transferIdHex,
    entryCount: meta.entryCount,
    chunkCount: meta.chunkCount,
  }

  return { complete: isComplete, acceptedCount, snapshot }
}

let lastPostedFileName = ""
let lastPostedMetaTid = ""

function maybePostMeta(jobId: number): void {
  if (!session) return
  // Force past the TTL only while the cache has no locked ROOT — that is the
  // ROOT-lock moment, where transferIdHex/totalRawSize first become visible.
  const meta = readMetaCached(session, !metaCache || metaCache.meta.transferIdHex === "")
  if (meta.totalRawSize === 0 && !meta.metaConfirmed) return

  const fileName = meta.displayName

  // Only post when we have new metadata (e.g. initial ROOT lock or refined Manifest filename)
  if (
    lastPostedMetaTid === meta.transferIdHex &&
    lastPostedFileName === fileName &&
    lastMetaSent
  ) {
    return
  }

  lastPostedMetaTid = meta.transferIdHex
  lastPostedFileName = fileName
  if (meta.metaConfirmed) {
    lastMetaSent = true
  }

  const payload = {
    type: "meta",
    fileName,
    fileSize: meta.totalRawSize,
    totalRawSize: meta.totalRawSize,
    compressedSize: meta.totalRawSize,
    transferIdHex: meta.transferIdHex,
    entryCount: meta.entryCount,
    chunkCount: Math.max(1, meta.chunkCount),
    segmentIndex: 0,
    segmentCount: Math.max(1, meta.chunkCount),
    meta: {
      fileName,
      fileSize: meta.totalRawSize,
      totalRawSize: meta.totalRawSize,
      compressedSize: meta.totalRawSize,
      transferIdHex: meta.transferIdHex,
      entryCount: meta.entryCount,
      chunkCount: Math.max(1, meta.chunkCount),
    },
    jobId,
  }
  post(payload)
}

// ---------------------------------------------------------------------------
// Worker Message Handler
// ---------------------------------------------------------------------------

// Messages must be handled strictly in arrival order. ingest batches contain
// real IO awaits (OPFS spill / journal writes); letting a later `reset` run
// while a batch is suspended would null the session mid-flight and report the
// resulting crash under the NEW job's id, killing the fresh session.
let messageChain: Promise<void> = Promise.resolve()

self.addEventListener("message", (e: MessageEvent) => {
  const data = e.data
  if (!data || typeof data !== "object") return
  messageChain = messageChain
    .then(() => handleMessage(data))
    .catch((err) => {
      // Keep the queue usable after an unexpected handler failure. A rejected
      // promise left as the chain head makes every future `.then` skip its
      // handler, which otherwise wedges reset/retry and can look like a
      // transfer that will never finish.
      post({
        type: "error",
        message: `接收 worker 内部错误: ${err instanceof Error ? err.message : String(err)}`,
        jobId: activeJobId,
      })
    })
})

async function handleMessage(data: Record<string, unknown>): Promise<void> {

  if (data.type === "init") {
    activeJobId = typeof data.jobId === "number" ? data.jobId : 0
    try {
      await ensureWasm()
      await dropSession()
      // Completed transfers leave their .partial behind (delivered Blobs may
      // reference it lazily); sweep only old ledger-less backings.
      await sweepOrphanPartials(await getOpfsDir())
      resumeChecked = false
      post({ type: "ready", jobId: activeJobId })
      post({ type: "init_ok", jobId: activeJobId })
    } catch (err) {
      post({
        type: "error",
        message: `WASM 初始化失败: ${err instanceof Error ? err.message : String(err)}`,
        jobId: activeJobId,
      })
    }
    return
  }

  if (data.type === "flush" && data.jobId === activeJobId) {
    if (equations) session?.flush_equations()
    post({ type: "flushed", jobId: activeJobId })
    return
  }

  if (data.type === "reset") {
    await dropSession()
    // A completed result's Blob may still be streaming from its OPFS backing
    // file even though the UI already reset to camera. Reclaim only old
    // ledger-less spills; freshly released ones get the sweep grace period.
    await sweepOrphanPartials(await getOpfsDir())
    resumeChecked = false
    activeJobId = typeof data.jobId === "number" ? data.jobId : -1
    return
  }

  if (data.type === "result_ack") {
    const jobId = typeof data.jobId === "number" ? data.jobId : activeJobId
    if (jobId !== activeJobId || pendingResultAckJobId !== jobId) return
    // First detach the lazy Blob backing without unlinking it. If this worker
    // is terminated during the following async ledger deletion, the UI-owned
    // Blob still has a grace-protected partial instead of an unmarked orphan.
    closeCaches("discard")
    const releaseMarked = await chunkStore.release()
    if (!releaseMarked) {
      // Deleting the journal now would leave an old-mtime partial looking like
      // an expired orphan after ReceivePage replaces this Worker. Retain the
      // valid ledger and retry cleanup on the next reset instead.
      post({
        type: "warn",
        message: "接收结果已交付，但释放标记持久化失败；已保留断点账本以保护下载数据",
        jobId,
      })
      return
    }
    try {
      await journal.discard()
      pendingResultAckJobId = null
    } catch (err) {
      // The result is already owned by the UI. Keep the valid ledger for a
      // later reset/retry instead of pretending cleanup succeeded and losing
      // the only crash-resume record.
      post({
        type: "warn",
        message: `接收结果已交付，但断点账本清理失败: ${err instanceof Error ? err.message : String(err)}`,
        jobId,
      })
    }
    return
  }

  if (data.type === "ingest" || data.type === "frames") {
    const frames = (data.frames || data.payloads || []) as Uint8Array[]
    const jobId = typeof data.jobId === "number" ? data.jobId : activeJobId
    if (jobId !== activeJobId) return
    if (ingestPaused) {
      post({ type: "ingest_ack", jobId })
      return
    }

    try {
      const res = await ingestBatch(frames, jobId)
      const nowMs = Date.now()
      const metaConfirmed = res.snapshot.metaConfirmed === true
      const decodedBlocks = Number(res.snapshot.decodedBlocks) || 0
      const legacyFrames = Number(res.snapshot.legacyPeerFrames) || 0
      const stateChanged =
        res.complete ||
        metaConfirmed !== lastStatusMetaConfirmed ||
        decodedBlocks !== lastStatusDecodedBlocks ||
        legacyFrames !== lastStatusLegacyFrames
      if (stateChanged || nowMs - lastStatusPostMs >= STATUS_POST_INTERVAL_MS) {
        lastStatusPostMs = nowMs
        lastStatusMetaConfirmed = metaConfirmed
        lastStatusDecodedBlocks = decodedBlocks
        lastStatusLegacyFrames = legacyFrames
        post({
          type: "status",
          complete: res.complete,
          acceptedCount: res.acceptedCount,
          snapshot: {
            ...res.snapshot,
            durable,
            storage: session ? JSON.parse(session.progress_json()) : undefined,
          },
          nowMs,
          jobId,
        })
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      if (detail.includes("AF2_STORAGE_FATAL")) {
        ingestPaused = true
        closeCaches("keep")
        // A subsequent UI reset must not unlink the good part of a failed
        // transfer. Only flushed bytes with journal commits survive restart.
        chunkStore.detach()
        journal.detach()
      }
      post({
        type: "error",
        message: `帧处理失败: ${detail}`,
        jobId,
      })
    } finally {
      post({ type: "ingest_ack", jobId })
    }
    return
  }

  if (data.type === "assemble") {
    const jobId = typeof data.jobId === "number" ? data.jobId : activeJobId
    if (jobId !== activeJobId) return
    if (!session) return
    try {
      // Also retry a handle reopen at the start: the immediate recovery in a
      // previous catch may have lost a transient exclusivity race with stale
      // File snapshots from that failed materialization attempt.
      await chunkStore.reopenAfterBlobReadFailure()
      chunkStore.requireDurableReads()
      const meta = readMetaCached(session, true)
      for (let i = 0; i < meta.chunkCount; i++) {
        if (!chunkStore.has(i)) {
          post({
            type: "error",
            message: `分块 ${i + 1}/${meta.chunkCount} 缺失，无法组装`,
            jobId,
          })
          return
        }
      }

      // §11/§13 Integrity Gate: walk the canonical stream one chunk at a time
      // through the shared Rust incremental final verifier. Large transfers
      // retain the same entry-hash/UTF-8/Content-ID guarantees as small ones.
      if (!session.final_verify_begin()) {
        throw new Error("传输终验初始化失败")
      }
      let finalVerifyUsable = true
      const badChunks: number[] = []
      for (let i = 0; i < meta.chunkCount; i++) {
        const chunk = chunkStore.readChunk(i, meta.chunkRawSize, meta.totalRawSize)
        if (!chunk || !session.verify_chunk(i, chunk)) {
          // Local spill corruption/missing bytes are repairable: clear all
          // three completion ledgers and resume scanning so the sender can
          // re-supply only the affected chunks. Do not tear down OPFS or the
          // good chunks already received.
          const durable = chunkStore.isDurable(i)
          session.invalidate_chunk(i)
          chunkStore.invalidate(i)
          if (durable) await journal.invalidate(i)
          badChunks.push(i)
          finalVerifyUsable = false
          continue
        }
        if (finalVerifyUsable && !session.final_verify_feed(chunk)) {
          // This is a semantic §13 failure (entry hash / UTF-8 / Content ID),
          // not evidence that this particular chunk is bad. Keep it distinct
          // from the repairable chunk-hash path.
          throw new Error("传输终验失败：条目哈希、UTF-8 或 Content ID 校验未通过")
        }
      }
      if (badChunks.length > 0) {
        post({
          type: "resupply",
          message: `检测到 ${badChunks.length} 个本地损坏/缺失分块，正在等待发送端重供…`,
          jobId,
        })
        return
      }
      if (!session.final_verify_finish()) {
        post({
          type: "error",
          message: "传输终验失败：条目哈希、UTF-8 或 Content ID 校验未通过",
          jobId,
        })
        return
      }

      // Integrity is final and ingest is stopped. Release the exclusive OPFS
      // SyncAccessHandle before materializing result Blobs so getFile().slice()
      // can stay zero/low-copy instead of retaining one ArrayBuffer per chunk.
      chunkStore.prepareBlobReads()

      // 2. Materialize entries from the Manifest entry table using save_path
      const entries = meta.entries.filter((e) => e.kind !== KIND_DIRECTORY)
      let recovered: Recovered

      if (
        entries.length === 1 &&
        entries[0].kind === KIND_UTF8_TEXT &&
        entries[0].size <= TEXT_UI_MAX_BYTES
      ) {
        const e0 = entries[0]
        const blob = await chunkStore.readRangeBlob(
          e0.offset, e0.size, meta.totalRawSize, meta.chunkRawSize, "text/plain;charset=utf-8"
        )
        if (!blob) throw new Error(`无法读取条目: ${e0.save_path || e0.path}`)
        // The incremental final gate already proved strict UTF-8 validity.
        const text = await blob.text()
        recovered = {
          kind: "text",
          text,
          validUtf8: true,
          name: e0.save_path || e0.path,
        }
      } else if (entries.length === 1) {
        const e0 = entries[0]
        const blob = await chunkStore.readRangeBlob(
          e0.offset, e0.size, meta.totalRawSize, meta.chunkRawSize
        )
        if (!blob) throw new Error(`无法读取条目: ${e0.save_path || e0.path}`)
        recovered = {
          kind: "file",
          name: e0.save_path || e0.path,
          data: blob,
        }
      } else {
        const files: RecoveredFile[] = []
        for (const e of entries) {
          const blob = await chunkStore.readRangeBlob(
            e.offset, e.size, meta.totalRawSize, meta.chunkRawSize
          )
          if (!blob) throw new Error(`无法读取条目: ${e.save_path || e.path}`)
          files.push({
            kind: "file",
            name: e.save_path || e.path,
            data: blob,
          })
        }
        recovered = {
          kind: "bundle",
          entries: files,
        }
      }

      // Do not discard the resume ledger until the UI acknowledges this
      // message. A worker/page crash after assembly but before delivery must
      // be resumable. The acknowledgement also calls ChunkStore.release(),
      // preserving the lazy OPFS Blob backing for subsequent downloads.
      pendingResultAckJobId = jobId
      post({
        type: "result",
        recovered,
        jobId,
      })
    } catch (err) {
      // prepareBlobReads() closes the exclusive OPFS handle before creating
      // lazy result Blobs. If any later entry read fails, restore disk-chunk
      // readability so a user retry does not invalidate otherwise-good chunks.
      await chunkStore.reopenAfterBlobReadFailure()
      post({
        type: "error",
        message: `组装失败: ${err instanceof Error ? err.message : String(err)}`,
        jobId,
      })
    }
  }
}
