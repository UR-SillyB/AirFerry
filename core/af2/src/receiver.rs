//! AF2 receiver state machine (protocol 2, §11 + §13).
//!
//! ```text
//! Idle ──valid ROOT──► Locked
//! Locked ├─ MANIFEST META ─► DecodeManifest ─recovered+all-verified─► ManifestReady
//!        └─ CHUNK META ────► DecodeChunk (may precede the Manifest)
//! ```
//!
//! Resource policy: one Manifest decoder and a bounded pool of unfinished
//! chunk decoders; SYMBOLs for unknown object ids are dropped with ZERO caching;
//! completed objects ignore repeated META/SYMBOL cheaply; session mismatch
//! debounce follows v1 (3 consistent foreign-Transfer ROOTs to re-lock; data
//! frames never trigger a re-lock; T is bound at lock time only, so a foreign
//! ROOT with a different T can still re-lock). A same-transfer ROOT with a new
//! `manifest_object_id` switches the Broadcast Instance: ledger kept,
//! unfinished decoders dropped, T re-bound (§6).
//!
//! Integrity chain enforced here: ① frame CRC (frame.rs) → ② record boundary
//! checks (root/meta/manifest) → ③ OTI gate BEFORE building any decoder →
//! ④ object_id + encoded_hash binding (META-time and byte-time) → ⑤ bounded
//! decompression with exact length → ⑥ chunk hash against the Manifest table
//! → ⑦ manifest hash + content id against ROOT → ⑧⑨ entry hashes + Content ID
//! recomputation in [`verify_final_stream`] before hosts publish.

mod checkpoint;
use checkpoint::Checkpoint;
pub use checkpoint::{EquationBackend, EquationStore, MAX_CHECKPOINT_BYTES};
pub(crate) mod scratch;
use scratch::Scratch;
pub use scratch::{ScratchBackend, SymbolScratch};

use crate::chunk::decode_chunk;
use crate::frame::{
    parse_control_bundle, parse_inline_fec_body, parse_inline_small, Af2Frame, FrameType,
    FRAME_TYPE_OBJECT_META, FRAME_TYPE_ROOT, INLINE_FEC_HEADER_SIZE, MAX_SOURCE_BLOCKS,
};
use crate::id::{
    content_id, hash, object_id, transfer_id, EntryIdInput, KIND_DIRECTORY, KIND_UTF8_TEXT,
    ROLE_CHUNK, ROLE_MANIFEST,
};
use crate::manifest::{Manifest, MAX_MANIFEST_BYTES};
use crate::meta::{parse_sweep_info, ObjectMetaRecord, CODEC_RAW, CODEC_ZSTD, FEC_ID_RAPTORQ};
use crate::root::{RootRecord, CHUNK_SIZES};
use raptorq::ObjectTransmissionInformation;
use raptorq_core::{Decoder, ObjectMeta, SourceBlockMeta, Symbol};
use std::collections::VecDeque;

/// The integrity chain's verdict for one ingested frame.
#[derive(Debug, Clone, PartialEq)]
pub enum IngestEvent {
    /// Malformed frame / unknown object id / stale symbol — dropped.
    Dropped,
    /// First valid ROOT accepted; the transfer is locked.
    RootLocked,
    /// A ROOT for a different transfer arrived (debounce counter included).
    RootMismatch { streak: u32 },
    /// ≥3 consistent foreign ROOTs → the receiver re-locked to a new transfer.
    Relocked,
    /// A META passed the object_id binding; a decoder was built.
    MetaBound { role: u8, object_index: u32 },
    /// A ROOT for the SAME transfer with identical semantic fields but a new
    /// `manifest_object_id` (re-broadcast with a new T / new encoding): the
    /// ledger (completed chunks) is kept, unfinished decoders were dropped,
    /// and the T was re-bound to the new Broadcast Instance.
    InstanceSwitched,
    /// META failed the object_id binding (spoofed / mixed instance).
    MetaRejected,
    /// A symbol entered a live decoder.
    SymbolAccepted,
    /// The symbol addressed a live decoder but its `(sbn, esi)` was already
    /// seen (or its source block was already complete). It contributed no new
    /// decoding rank and must not advance throughput/progress counters.
    SymbolDuplicate,
    /// The manifest object decoded and passed every verification.
    ManifestReady,
    /// A chunk decoded, verified (encoded_hash + chunk chain) and its RAW
    /// bytes are ready for the host ledger.
    ChunkReady { index: u32, raw: Vec<u8> },
    /// An `INLINE_SMALL` 1-frame transfer completed atomically (ROOT locked,
    /// Manifest verified, Chunk 0 verified and ready).
    InlineComplete {
        index: u32,
        raw: Vec<u8>,
        relocked: bool,
    },
    /// A chunk decoded but failed verification — dropped, not committed.
    ChunkRejected,
}

#[derive(Debug, thiserror::Error)]
pub enum Af2ReceiverError {
    #[error("receiver: OTI gate: {0}")]
    OtiGate(String),
    #[error("receiver: decoder: {0}")]
    Decoder(String),
    #[error("receiver: manifest hash mismatch (ROOT vs recovered bytes)")]
    ManifestHashMismatch,
    #[error("receiver: chunk encoded_hash mismatch")]
    ChunkEncodedHashMismatch,
    #[error("receiver: resume failed: {0}")]
    Resume(String),
}

/// Finalization failures for [`Af2Receiver::verify_final_stream`] (§13 ⑧⑨).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum FinalizeError {
    #[error("finalize: ROOT/Manifest not ready")]
    NotReady,
    #[error("finalize: stream length {got} != total_raw_size {want}")]
    Length { want: u64, got: u64 },
    #[error("finalize: entry {index} content hash mismatch")]
    EntryHash { index: usize },
    #[error("finalize: entry {index} (UTF8_TEXT) is not valid UTF-8")]
    NotUtf8 { index: usize },
    #[error("finalize: recomputed content id != ROOT content id")]
    ContentId,
    #[error("finalize: ROOT fields do not match the verified Manifest")]
    ManifestGeometry,
}

/// Incremental form of the §13 ⑧⑨ finalization gate.
///
/// Hosts that spill completed chunks to disk can feed the canonical content
/// stream in bounded blocks instead of materializing the whole transfer in
/// memory. This preserves the same guarantees as
/// [`Af2Receiver::verify_final_stream`].
///
/// A verifier that has returned an error is POISONED: internal counters may
/// have advanced past the rejected bytes. Callers must treat any `Err` as
/// terminal and drop the verifier (the transfer-engine bindings do exactly
/// that); continuing to feed after an error produces a hash mismatch, never
/// a false accept.
pub struct FinalStreamVerifier {
    root: RootRecord,
    manifest: Manifest,
    position: u64,
    entry_index: usize,
    entry_consumed: u64,
    entry_hasher: blake3::Hasher,
    utf8_carry: [u8; 4],
    utf8_carry_len: usize,
}

impl FinalStreamVerifier {
    fn new(root: RootRecord, manifest: Manifest) -> Self {
        Self {
            root,
            manifest,
            position: 0,
            entry_index: 0,
            entry_consumed: 0,
            entry_hasher: blake3::Hasher::new(),
            utf8_carry: [0; 4],
            utf8_carry_len: 0,
        }
    }

    pub fn feed(&mut self, bytes: &[u8]) -> Result<(), FinalizeError> {
        let got = self
            .position
            .checked_add(bytes.len() as u64)
            .ok_or(FinalizeError::Length {
                want: self.root.total_raw_size,
                got: u64::MAX,
            })?;
        if got > self.root.total_raw_size {
            return Err(FinalizeError::Length {
                want: self.root.total_raw_size,
                got,
            });
        }

        let mut rest = bytes;
        self.advance_zero_sized_entries()?;
        while !rest.is_empty() {
            if self.entry_index >= self.manifest.entries.len() {
                return Err(FinalizeError::Length {
                    want: self.root.total_raw_size,
                    got,
                });
            }
            let (kind, content_size) = {
                let e = &self.manifest.entries[self.entry_index];
                (e.kind, e.content_size)
            };
            if kind == KIND_DIRECTORY {
                self.entry_index += 1;
                self.advance_zero_sized_entries()?;
                continue;
            }
            let remaining = content_size.saturating_sub(self.entry_consumed);
            let take = remaining.min(rest.len() as u64) as usize;
            let part = &rest[..take];
            self.entry_hasher.update(part);
            if kind == KIND_UTF8_TEXT && !self.feed_utf8(part) {
                return Err(FinalizeError::NotUtf8 {
                    index: self.entry_index,
                });
            }
            self.entry_consumed += take as u64;
            self.position += take as u64;
            rest = &rest[take..];
            if self.entry_consumed == content_size {
                self.finalize_current_entry()?;
                self.entry_index += 1;
                self.entry_consumed = 0;
                self.entry_hasher = blake3::Hasher::new();
                self.utf8_carry_len = 0;
                self.advance_zero_sized_entries()?;
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<(), FinalizeError> {
        self.advance_zero_sized_entries()?;
        if self.position != self.root.total_raw_size
            || self.entry_index != self.manifest.entries.len()
        {
            return Err(FinalizeError::Length {
                want: self.root.total_raw_size,
                got: self.position,
            });
        }
        verify_manifest_identity(&self.root, &self.manifest)
    }

    fn advance_zero_sized_entries(&mut self) -> Result<(), FinalizeError> {
        while self.entry_index < self.manifest.entries.len() {
            let (kind, content_size) = {
                let e = &self.manifest.entries[self.entry_index];
                (e.kind, e.content_size)
            };
            if kind == KIND_DIRECTORY {
                self.entry_index += 1;
                continue;
            }
            if content_size != 0 {
                break;
            }
            self.finalize_current_entry()?;
            self.entry_index += 1;
            self.entry_consumed = 0;
            self.entry_hasher = blake3::Hasher::new();
            self.utf8_carry_len = 0;
        }
        Ok(())
    }

    fn finalize_current_entry(&self) -> Result<(), FinalizeError> {
        let e = &self.manifest.entries[self.entry_index];
        if self.entry_hasher.finalize().as_bytes() != &e.content_hash {
            return Err(FinalizeError::EntryHash {
                index: self.entry_index,
            });
        }
        if e.kind == KIND_UTF8_TEXT && self.utf8_carry_len != 0 {
            return Err(FinalizeError::NotUtf8 {
                index: self.entry_index,
            });
        }
        Ok(())
    }

    fn feed_utf8(&mut self, mut bytes: &[u8]) -> bool {
        if self.utf8_carry_len != 0 {
            let expected = match utf8_sequence_len(self.utf8_carry[0]) {
                Some(n) => n,
                None => return false,
            };
            let need = expected.saturating_sub(self.utf8_carry_len);
            let take = need.min(bytes.len());
            self.utf8_carry[self.utf8_carry_len..self.utf8_carry_len + take]
                .copy_from_slice(&bytes[..take]);
            self.utf8_carry_len += take;
            bytes = &bytes[take..];
            if self.utf8_carry_len < expected {
                return true;
            }
            if core::str::from_utf8(&self.utf8_carry[..expected]).is_err() {
                return false;
            }
            self.utf8_carry_len = 0;
        }

        if bytes.is_empty() {
            return true;
        }
        match core::str::from_utf8(bytes) {
            Ok(_) => true,
            Err(err) => {
                if err.error_len().is_some() {
                    return false;
                }
                let tail = &bytes[err.valid_up_to()..];
                if tail.is_empty() || tail.len() > 3 {
                    return false;
                }
                self.utf8_carry[..tail.len()].copy_from_slice(tail);
                self.utf8_carry_len = tail.len();
                true
            }
        }
    }
}

fn utf8_sequence_len(first: u8) -> Option<usize> {
    match first {
        0x00..=0x7f => Some(1),
        0xc2..=0xdf => Some(2),
        0xe0..=0xef => Some(3),
        0xf0..=0xf4 => Some(4),
        _ => None,
    }
}

/// Session-mismatch debounce: 3 consistent foreign ROOTs re-lock (v1 lesson).
const MISMATCH_RELOCK_THRESHOLD: u32 = 3;

/// Build `ObjectMeta` from the 12B OTI alone (protocol C3: no block table on
/// the wire — RFC 6330 §4.4.1.2 partitioning derived deterministically).
///
/// Gate BEFORE constructing any decoder (§13 ③): transfer length ceilings,
/// symbol-size sanity, block-count consistency.
pub fn object_meta_from_oti(
    oti: &[u8; 12],
    max_transfer_len: u64,
) -> Result<ObjectMeta, Af2ReceiverError> {
    let info = ObjectTransmissionInformation::deserialize(oti);
    let f = info.transfer_length();
    let t = u64::from(info.symbol_size());
    let z = u32::from(info.source_blocks());
    if t == 0 || t > 65_528 || t % 8 != 0 {
        return Err(Af2ReceiverError::OtiGate(format!("bad symbol size {t}")));
    }
    if f == 0 || f > max_transfer_len {
        return Err(Af2ReceiverError::OtiGate(format!(
            "transfer length {f} out of 1..={max_transfer_len}"
        )));
    }
    if z == 0 || u64::from(z) > MAX_SOURCE_BLOCKS as u64 {
        // Single source of truth: frame::MAX_SBN = 254 ⇒ at most 255 addressable
        // source blocks (see MAX_SOURCE_BLOCKS). Matches the sender-side gate and
        // raptorq_core::meta::MAX_SOURCE_BLOCKS — no 254/255/256 drift.
        return Err(Af2ReceiverError::OtiGate(format!("source blocks {z}")));
    }
    // RFC 6330 §4.4.1.2: Kt = ceil(F/T); (KL, KS, ZL, ZS) = partition(Kt, Z).
    let kt = u32::try_from(f.div_ceil(t))
        .map_err(|_| Af2ReceiverError::OtiGate(format!("Kt overflow for transfer length {f}")))?;
    let (kl, ks, zl, zs) = raptorq::partition(kt, z);
    let _ = zs;
    let mut blocks = Vec::with_capacity(z as usize);
    for i in 0..z {
        let k = if i < zl { kl } else { ks };
        blocks.push(SourceBlockMeta {
            sbn: i,
            num_source_symbols: k,
            block_length: u64::from(k) * t,
        });
    }
    let meta = ObjectMeta {
        transfer_length: f,
        symbol_size: t as u32,
        oti_bytes: *oti,
        blocks,
    };
    // The full hostile-input gate (v1 meta.rs validate) runs before any
    // decoder touches these numbers — panic=abort lifeline.
    meta.validate()
        .map_err(|e| Af2ReceiverError::OtiGate(e.to_string()))?;
    Ok(meta)
}

/// Optional acceleration state. These counters never establish completion.
#[derive(Clone, Copy, Default, Debug)]
pub struct StorageStatus {
    pub scratch_bytes: u64,
    pub checkpoint_bytes: u64,
    pub restored_symbols: u64,
    pub evictions: u32,
    pub faults: u32,
}

pub(crate) const MAX_ACTIVE_CHUNK_DECODERS: usize = 32;
pub(crate) const CHUNK_DECODER_BUDGET_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PRE_META_SYMBOLS: usize = 64;

#[derive(Clone)]
struct PreMetaSymbol {
    compact: bool,
    object_id: [u8; 16],
    sbn: u8,
    esi: u32,
    body: Vec<u8>,
}

#[derive(Clone, PartialEq, Eq)]
struct InlineFecKey {
    transfer_id: [u8; 16],
    t: usize,
    manifest_codec: u8,
    data_codec: u8,
    chunk_raw_size: u32,
    manifest_len: u16,
    data_len: u16,
}

struct InlineFecSlot {
    key: InlineFecKey,
    decoder: Decoder,
}

/// A live chunk decoder plus its routing identity. `expected_id` is
/// the frame-carried object id already validated at META bind time — cached
/// here so per-symbol routing is a 16-byte compare instead of a BLAKE3
/// recomputation on the hottest receive path.
struct ChunkDecoderSlot {
    index: u32,
    decoder: Decoder,
    meta: ObjectMetaRecord,
    expected_id: [u8; 16],
    retained_symbols: u32,
    reserved_bytes: u64,
}

/// The AF2 receiver state machine. Incomplete chunks can accumulate symbols
/// across playlist passes. The least recently advanced chunk is evicted first
/// when admitting another decoder would exceed the slot or memory budget.
pub struct Af2Receiver {
    root: Option<RootRecord>,
    mismatch_streak: u32,
    /// Full foreign ROOT candidate (including its wire T) that owns the current
    /// streak. Transfer ID alone is insufficient: it does not bind every ROOT
    /// field, so conflicting records with the same ID must not pool votes.
    mismatch_candidate: Option<(RootRecord, usize)>,
    /// Debounce a conflicting ROOT that carries the *same* Transfer ID. Without
    /// this independent candidate, one poisoned first ROOT permanently causes
    /// every genuine repeat to be dropped as an inconsistency.
    same_transfer_conflict: Option<(RootRecord, usize, u32)>,
    /// Manifest decoder + the expected object id (validated at bind time; see
    /// [`ChunkDecoderSlot::expected_id`]).
    manifest_decoder: Option<(Decoder, [u8; 16])>,
    manifest_meta: Option<ObjectMetaRecord>,
    manifest: Option<Manifest>,
    manifest_done: bool,
    /// Least recently advanced first. Duplicate frames do not affect this order.
    chunk_decoders: Vec<ChunkDecoderSlot>,
    scratch: Option<Scratch>,
    checkpoint: Option<Checkpoint>,
    evicted_without_disk: u32,
    chunk_done: std::collections::HashSet<u32>,
    first_missing: u32,
    t: usize,
    control_t: usize,
    /// Frames carrying the v1 wire magic (`ET`) seen so far — an AF2 receiver
    /// rejects them fail-closed; hosts surface "peer runs an old version"
    /// from this counter via the snapshot instead of failing silently.
    legacy_peer_frames: u32,
    /// Bounded 64-slot ring buffer for CRC-valid symbols arriving before their
    /// `OBJECT_META` / `CONTROL_BUNDLE` (eliminates cross-chunk boundary waste).
    pre_meta_symbols: VecDeque<PreMetaSymbol>,
    /// Object IDs whose META has already been bound in this broadcast instance,
    /// so symbols dropped due to eviction or corruption are not re-buffered as Pre-META.
    seen_meta_oids: std::collections::BTreeSet<[u8; 16]>,
    /// Live `INLINE_FEC` (`frame_type = 7`) micro-transfer accumulator.
    inline_fec_slot: Option<InlineFecSlot>,
    /// Foreign `INLINE_FEC` debounce buffer before relocking.
    foreign_inline_fec: Option<(InlineFecKey, Vec<PreMetaSymbol>)>,
    /// Last chunk index announced by a valid `ROLE_CHUNK` META for this transfer.
    observed_sender_chunk: Option<u32>,
    /// Optional sender sweep telemetry (`0x0201`).
    sender_epoch: Option<u16>,
    sender_chunks_remaining: Option<u16>,
}

impl Default for Af2Receiver {
    fn default() -> Self {
        Self::new()
    }
}

impl Af2Receiver {
    pub fn new() -> Self {
        Af2Receiver {
            root: None,
            mismatch_streak: 0,
            mismatch_candidate: None,
            same_transfer_conflict: None,
            manifest_decoder: None,
            manifest_meta: None,
            manifest: None,
            manifest_done: false,
            chunk_decoders: Vec::new(),
            scratch: None,
            checkpoint: None,
            evicted_without_disk: 0,
            chunk_done: std::collections::HashSet::new(),
            first_missing: 0,
            t: 0,
            control_t: 0,
            legacy_peer_frames: 0,
            pre_meta_symbols: VecDeque::with_capacity(MAX_PRE_META_SYMBOLS),
            seen_meta_oids: std::collections::BTreeSet::new(),
            inline_fec_slot: None,
            foreign_inline_fec: None,
            observed_sender_chunk: None,
            sender_epoch: None,
            sender_chunks_remaining: None,
        }
    }

    /// Optional, session-private temporary storage for evicted equations.
    pub fn set_symbol_scratch(&mut self, file: ScratchBackend) {
        self.set_scratch_budget(file, u64::MAX);
    }

    pub fn set_scratch_budget(&mut self, file: ScratchBackend, limit: u64) {
        self.scratch = Some(Scratch::new(file, limit));
    }

    pub fn detach_storage(&mut self) {
        self.checkpoint = None;
        self.scratch = None;
    }

    pub fn set_equation_store(&mut self, file: EquationBackend, limit: u64) -> bool {
        let Some(mut cache) = Checkpoint::open(file, limit) else { return false; };
        if let Some(root) = &self.root {
            for slot in &mut self.chunk_decoders {
                cache.restore(slot, root.manifest_object_id);
            }
        }
        self.checkpoint = Some(cache);
        true
    }

    pub fn flush_equations(&mut self) {
        if let (Some(cache), Some(root)) = (&mut self.checkpoint, &self.root) {
            cache.flush(root.transfer());
        }
    }

    pub fn discard_equations(&mut self) -> bool {
        self.checkpoint.as_mut().is_some_and(Checkpoint::discard)
    }

    pub fn storage_status(&self) -> StorageStatus {
        let mut status = StorageStatus {
            evictions: self.evicted_without_disk,
            ..StorageStatus::default()
        };
        if let Some(s) = &self.scratch {
            status.scratch_bytes = s.limit;
            status.evictions = status.evictions.saturating_add(s.discarded);
            status.faults = s.faults;
        }
        if let Some(c) = &self.checkpoint {
            status.checkpoint_bytes = c.capacity();
            status.restored_symbols = c.restored;
            status.faults = status.faults.saturating_add(u32::from(c.capacity() == 0));
        }
        status
    }

    fn clear_decoders(&mut self) {
        self.chunk_decoders.clear();
        self.pre_meta_symbols.clear();
        self.seen_meta_oids.clear();
        self.inline_fec_slot = None;
        self.foreign_inline_fec = None;
        self.evicted_without_disk = 0;
        if let Some(cache) = &mut self.checkpoint {
            cache.switch();
        }
        if let Some(scratch) = &mut self.scratch {
            scratch.retain(|_| false);
            scratch.discarded = 0;
        }
    }

    pub fn observed_sender_chunk(&self) -> Option<u32> {
        self.observed_sender_chunk
    }

    pub fn sender_epoch(&self) -> Option<u16> {
        self.sender_epoch
    }

    pub fn sender_chunks_remaining(&self) -> Option<u16> {
        self.sender_chunks_remaining
    }

    /// Count of v1-magic (`ET`) frames rejected so far (0 on a healthy AF2
    /// link). Snapshot consumers surface a "peer version too old" hint when
    /// this is non-zero.
    pub fn legacy_peer_frames(&self) -> u32 {
        self.legacy_peer_frames
    }

    pub fn root(&self) -> Option<&RootRecord> {
        self.root.as_ref()
    }

    /// Current consecutive foreign-ROOT debounce count. Host wrappers expose
    /// this in their packed status and must be able to observe when a genuine
    /// ROOT clears a previously accumulated candidate.
    pub fn mismatch_streak(&self) -> u32 {
        self.mismatch_streak
    }

    fn advance_cursor(&mut self) {
        while self.chunk_done.contains(&self.first_missing) {
            self.first_missing += 1;
        }
    }

    /// First missing zero-based index. A sparse ledger may have many later chunks.
    pub fn first_missing_chunk(&self) -> Option<u32> {
        (self.first_missing < self.root.as_ref()?.chunk_count).then_some(self.first_missing)
    }

    /// (Decoded, estimated useful) raw bytes. Count only live equations, never
    /// abandoned decoders, duplicates or Manifest symbols. The estimate scales
    /// each compressed object by its own K and is never a completion signal.
    pub fn progress_bytes(&self) -> (u64, u64) {
        let Some(root) = &self.root else {
            return (0, 0);
        };
        let size = u64::from(root.chunk_raw_size);
        let mut done = self.chunk_done.len() as u64 * size;
        if root.chunk_count > 0 && self.chunk_done.contains(&(root.chunk_count - 1)) {
            done -= u64::from(root.chunk_count) * size - root.total_raw_size;
        }
        let mut useful = done + self.scratch.as_ref().map_or(0, Scratch::useful_bytes);
        for slot in &self.chunk_decoders {
            let raw = (root.total_raw_size - u64::from(slot.index) * size).min(size);
            let k = slot.decoder.meta().transfer_length.div_ceil(self.t as u64);
            useful += raw * u64::from(slot.retained_symbols).min(k) / k;
        }
        (done, useful)
    }

    pub fn manifest(&self) -> Option<&Manifest> {
        self.manifest.as_ref()
    }

    /// Verify staged chunk bytes against the ROOT-bound Manifest chunk-hash
    /// table. Returns false when the Manifest is not known yet (the chunk
    /// stays staged but unverified) or when the hash differs. Hosts call this
    /// when the Manifest arrives after chunks have already been staged.
    pub fn verify_chunk(&self, index: u32, raw: &[u8]) -> bool {
        match &self.manifest {
            Some(m) => m.chunk_hashes.get(index as usize) == Some(&hash(raw)),
            None => false,
        }
    }

    /// §11: drop a previously-completed chunk from the ledger so a later
    /// epoch can re-supply it. Used when post-manifest re-verification fails
    /// (a chunk whose META raw_hash was self-consistent but contradicts the
    /// Manifest table). Returns whether the index was in the ledger.
    pub fn invalidate_chunk(&mut self, index: u32) -> bool {
        self.first_missing = self.first_missing.min(index);
        self.chunk_done.remove(&index)
    }

    /// The wire symbol size T observed from the first accepted frame
    /// (0 before any frame is accepted).
    pub fn symbol_size(&self) -> usize {
        self.t
    }

    /// Control-frame payload-area size (`T` for standard streams, `T - 16` for
    /// compact-symbol streams so control and compact frames share wire length).
    pub fn control_symbol_size(&self) -> usize {
        self.control_t
    }

    /// Ingest one raw QR payload. Never panics on hostile input.
    ///
    /// T binding rule (§5): the payload-area size T is only frozen when a
    /// transfer is LOCKED (first legal ROOT / resume). Data frames (META /
    /// SYMBOL) for an unlocked receiver are dropped without caching, and a
    /// foreign ROOT arriving with a different T can still trigger the 3-ROOT
    /// re-lock — a stray T from another broadcast must never wedge the
    /// session permanently.
    pub fn ingest(&mut self, frame_bytes: &[u8]) -> Result<IngestEvent, Af2ReceiverError> {
        let frame = match Af2Frame::from_bytes(frame_bytes) {
            Ok(f) => f,
            Err(_) => {
                // v1 wire magic ("ET", 0x45 0x54, ver=1, >=64B) on a frame this
                // stack just rejected: the peer is broadcasting protocol 1.
                // Tight check avoids false positives on unrelated "ETH:..." QRs.
                if frame_bytes.len() >= 64
                    && frame_bytes[0] == 0x45
                    && frame_bytes[1] == 0x54
                    && frame_bytes[2] == 1
                {
                    self.legacy_peer_frames = self.legacy_peer_frames.saturating_add(1);
                }
                return Ok(IngestEvent::Dropped);
            }
        };
        match frame.frame_type {
            FrameType::Root => self.on_root(frame),
            FrameType::ControlBundle => self.on_control_bundle(frame),
            FrameType::InlineSmall => self.on_inline_small(frame),
            FrameType::InlineFec => self.on_inline_fec(frame),
            FrameType::ObjectMeta | FrameType::Symbol | FrameType::CompactSymbol => {
                if self.root.is_none() {
                    // No legal ROOT yet: build NO decoder, cache NO symbol (§6).
                    return Ok(IngestEvent::Dropped);
                }
                debug_assert!(self.t != 0, "t is bound at lock time");
                match frame.frame_type {
                    FrameType::ObjectMeta => {
                        if frame.t != self.control_t && frame.t != self.t {
                            return Ok(IngestEvent::Dropped);
                        }
                        self.on_meta(frame)
                    }
                    FrameType::Symbol | FrameType::CompactSymbol => {
                        if frame.t != self.t {
                            // T must be constant within a Broadcast Instance.
                            return Ok(IngestEvent::Dropped);
                        }
                        self.on_symbol(frame)
                    }
                    _ => unreachable!(),
                }
            }
        }
    }

    /// Rebuild a locked receiver from a persisted ROOT frame plus the ledger's
    /// completed-chunk bitmap (§12 resume). The ROOT frame re-runs the full
    /// parse + id-binding path, so a tampered ledger cannot inject a fake
    /// transfer. A partial-symbol journal is independent and only replays
    /// after a matching, freshly validated chunk META is seen.
    ///
    /// Late-resume merge: when the receiver is ALREADY locked to the same
    /// Transfer (live frames beat the host's resume task — an ordering race
    /// the host cannot resolve on its own), the ledger's completed indices
    /// are merged into `chunk_done` instead of erroring. The host cannot
    /// distinguish an "already locked" error from an invalid ROOT and would
    /// otherwise discard valid breakpoint data. A different or semantically
    /// inconsistent ROOT remains an error.
    ///
    /// Returns the number of completed indices actually applied (out-of-range
    /// indices are ignored) so the caller's ledger cannot over-count.
    pub fn resume(
        &mut self,
        root_frame_bytes: &[u8],
        completed: &[u32],
    ) -> Result<usize, Af2ReceiverError> {
        let raw_frame = Af2Frame::from_bytes(root_frame_bytes)
            .map_err(|e| Af2ReceiverError::Resume(e.to_string()))?;
        let frame = match raw_frame.frame_type {
            FrameType::Root => raw_frame,
            FrameType::ControlBundle => {
                let records = parse_control_bundle(&raw_frame.body).ok_or_else(|| {
                    Af2ReceiverError::Resume("stored control bundle is malformed".into())
                })?;
                let root_body = records
                    .into_iter()
                    .find_map(|(kind, body)| (kind == FRAME_TYPE_ROOT).then_some(body))
                    .ok_or_else(|| {
                        Af2ReceiverError::Resume("stored control bundle has no ROOT".into())
                    })?;
                Af2Frame {
                    frame_type: FrameType::Root,
                    object_id: raw_frame.object_id,
                    sbn: 0,
                    esi: 0,
                    body: root_body.to_vec(),
                    t: raw_frame.t,
                }
            }
            _ => {
                return Err(Af2ReceiverError::Resume(
                    "stored frame is not a ROOT".into(),
                ));
            }
        };
        if let Some(current) = &self.root {
            let record = RootRecord::parse(&frame.body)
                .map_err(|e| Af2ReceiverError::Resume(e.to_string()))?;
            let transfer = record.transfer();
            let same_transfer = transfer == current.transfer()
                && frame.object_id == transfer
                && current.content_id == record.content_id
                && current.manifest_hash == record.manifest_hash
                && current.total_raw_size == record.total_raw_size
                && current.entry_count == record.entry_count
                && current.chunk_count == record.chunk_count
                && current.chunk_raw_size == record.chunk_raw_size;
            if !same_transfer {
                return Err(Af2ReceiverError::Resume(
                    "receiver already locked; resume before ingesting".into(),
                ));
            }
            let mut applied = 0usize;
            for &index in completed {
                if index < current.chunk_count && self.chunk_done.insert(index) {
                    applied += 1;
                }
            }
            if applied != 0 {
                self.advance_cursor();
                if let Some(cache) = &mut self.checkpoint {
                    for &index in completed { cache.remove(index); }
                }
                self.chunk_decoders
                    .retain(|slot| !self.chunk_done.contains(&slot.index));
                if let Some(scratch) = &mut self.scratch {
                    scratch.retain(|meta| !self.chunk_done.contains(&meta.object_index));
                }
            }
            return Ok(applied);
        }
        let ev = self.on_root(frame)?;
        if !matches!(ev, IngestEvent::RootLocked) {
            return Err(Af2ReceiverError::Resume(format!(
                "stored ROOT did not lock cleanly: {ev:?}"
            )));
        }
        let chunk_count = self.root.as_ref().map(|r| r.chunk_count).unwrap_or(0);
        let mut applied = 0usize;
        for &index in completed {
            if index < chunk_count && self.chunk_done.insert(index) {
                applied += 1;
            }
        }
        self.advance_cursor();
        Ok(applied)
    }

    fn on_control_bundle(&mut self, frame: Af2Frame) -> Result<IngestEvent, Af2ReceiverError> {
        let Some(records) = parse_control_bundle(&frame.body) else {
            return Ok(IngestEvent::Dropped);
        };
        let mut best = IngestEvent::Dropped;
        for (kind, rec_bytes) in records {
            let ev = match kind {
                FRAME_TYPE_ROOT => {
                    let Ok(root_rec) = RootRecord::parse(rec_bytes) else {
                        return Ok(IngestEvent::Dropped);
                    };
                    if root_rec.transfer() != frame.object_id {
                        return Ok(IngestEvent::Dropped);
                    }
                    let sub = Af2Frame {
                        frame_type: FrameType::Root,
                        object_id: frame.object_id,
                        sbn: 0,
                        esi: 0,
                        body: rec_bytes.to_vec(),
                        t: frame.t,
                    };
                    let ev = self.on_root(sub)?;
                    if matches!(ev, IngestEvent::RootMismatch { .. }) {
                        return Ok(ev);
                    }
                    ev
                }
                FRAME_TYPE_OBJECT_META => {
                    if self.root.is_none() || (frame.t != self.control_t && frame.t != self.t) {
                        continue;
                    }
                    let Ok(meta_rec) = ObjectMetaRecord::parse(rec_bytes) else {
                        return Ok(IngestEvent::MetaRejected);
                    };
                    let sub = Af2Frame {
                        frame_type: FrameType::ObjectMeta,
                        object_id: meta_rec.recompute_object_id(),
                        sbn: 0,
                        esi: 0,
                        body: rec_bytes.to_vec(),
                        t: frame.t,
                    };
                    self.on_meta(sub)?
                }
                _ => return Ok(IngestEvent::Dropped),
            };
            let rank = |e: &IngestEvent| match e {
                IngestEvent::Relocked => 5,
                IngestEvent::RootLocked => 4,
                IngestEvent::InstanceSwitched => 3,
                IngestEvent::MetaBound { .. } => 2,
                IngestEvent::MetaRejected => 1,
                _ => 0,
            };
            if rank(&ev) > rank(&best) {
                best = ev;
            }
        }
        Ok(best)
    }

    fn on_inline_small(&mut self, frame: Af2Frame) -> Result<IngestEvent, Af2ReceiverError> {
        let Some(inline) = parse_inline_small(&frame.body) else {
            return Ok(IngestEvent::Dropped);
        };
        // Fast-path anti-DoS gate BEFORE any Zstd/XZ decompression:
        // 1) Already completed on this transfer -> drop in O(1).
        // 2) Locked on a foreign transfer -> require 3 consecutive identical
        //    foreign INLINE_SMALL frames before decompressing manifest/data.
        if let Some(current) = &self.root {
            if current.transfer() == frame.object_id {
                if self.manifest_done && self.chunk_done.contains(&0) {
                    self.mismatch_streak = 0;
                    self.mismatch_candidate = None;
                    self.foreign_inline_fec = None;
                    return Ok(IngestEvent::Dropped);
                }
            } else {
                let synth_marker = RootRecord {
                    content_id: hash(&frame.body),
                    manifest_object_id: frame.object_id,
                    manifest_hash: [0u8; 32],
                    total_raw_size: 0,
                    entry_count: 0,
                    chunk_count: 0,
                    chunk_raw_size: 0,
                    extensions: vec![],
                };
                self.same_transfer_conflict = None;
                let matches = self
                    .mismatch_candidate
                    .as_ref()
                    .is_some_and(|(c, ct)| c == &synth_marker && *ct == frame.t);
                if !matches {
                    self.mismatch_streak = 0;
                    self.mismatch_candidate = Some((synth_marker, frame.t));
                }
                self.mismatch_streak = self.mismatch_streak.saturating_add(1);
                if self.mismatch_streak < MISMATCH_RELOCK_THRESHOLD {
                    return Ok(IngestEvent::RootMismatch {
                        streak: self.mismatch_streak,
                    });
                }
            }
        }
        let raw_manifest = match inline.manifest_codec {
            CODEC_RAW => inline.encoded_manifest.to_vec(),
            CODEC_ZSTD => {
                let Ok(dec) = qr_protocol::compress::decompress_with_limit(
                    inline.encoded_manifest,
                    qr_protocol::compress::COMPRESSION_ZSTD,
                    MAX_MANIFEST_BYTES,
                ) else {
                    return Ok(IngestEvent::Dropped);
                };
                if inline.encoded_manifest.len() >= dec.len() {
                    return Ok(IngestEvent::Dropped);
                }
                dec
            }
            _ => return Ok(IngestEvent::Dropped),
        };
        let Ok((manifest, manifest_cid)) = Manifest::parse(&raw_manifest) else {
            return Ok(IngestEvent::Dropped);
        };
        if manifest.chunk_count != 1
            || manifest.chunk_raw_size != inline.chunk_raw_size
            || manifest.total_raw_size == 0
            || manifest.total_raw_size > u64::from(inline.chunk_raw_size)
        {
            return Ok(IngestEvent::Dropped);
        }
        let manifest_hash = hash(&raw_manifest);
        let tid = transfer_id(&manifest_hash, inline.chunk_raw_size);
        if tid != frame.object_id {
            return Ok(IngestEvent::Dropped);
        }
        let encoded_manifest_hash = hash(inline.encoded_manifest);
        let manifest_oti = ObjectTransmissionInformation::with_defaults(
            inline.encoded_manifest.len() as u64,
            frame.t as u16,
        )
        .serialize();
        let manifest_oid = object_id(
            &tid,
            ROLE_MANIFEST,
            0,
            inline.manifest_codec,
            FEC_ID_RAPTORQ,
            &manifest_oti,
            &encoded_manifest_hash,
        );
        let root_record = RootRecord {
            content_id: manifest_cid,
            manifest_object_id: manifest_oid,
            manifest_hash,
            total_raw_size: manifest.total_raw_size,
            entry_count: manifest.entries.len() as u32,
            chunk_count: 1,
            chunk_raw_size: inline.chunk_raw_size,
            extensions: vec![],
        };
        let Ok(raw_data) = decode_chunk(
            inline.data_codec,
            inline.encoded_data,
            manifest.total_raw_size as usize,
            inline.chunk_raw_size,
        ) else {
            return Ok(IngestEvent::ChunkRejected);
        };
        if manifest.chunk_hashes.first() != Some(&hash(&raw_data)) {
            return Ok(IngestEvent::ChunkRejected);
        }
        if verify_stream(&root_record, &manifest, &raw_data).is_err() {
            return Ok(IngestEvent::ChunkRejected);
        }
        if self.root.as_ref().is_some_and(|r| r.transfer() == tid)
            && self.manifest_done
            && self.chunk_done.contains(&0)
        {
            self.mismatch_streak = 0;
            self.mismatch_candidate = None;
            return Ok(IngestEvent::Dropped);
        }
        let Ok(root_body) = root_record.encode() else {
            return Ok(IngestEvent::Dropped);
        };
        let synth_root = Af2Frame {
            frame_type: FrameType::Root,
            object_id: tid,
            sbn: 0,
            esi: 0,
            body: root_body,
            t: frame.t,
        };
        // If pre-decompression debounce already reached the relock threshold for
        // a foreign transfer, align `mismatch_candidate` to the verified
        // `root_record` so `on_root` completes the atomic Relocked transition.
        if self.root.as_ref().is_some_and(|r| r.transfer() != tid)
            && self.mismatch_streak >= MISMATCH_RELOCK_THRESHOLD
        {
            self.mismatch_candidate = Some((root_record.clone(), frame.t));
            self.mismatch_streak = MISMATCH_RELOCK_THRESHOLD - 1;
        }
        let root_ev = self.on_root(synth_root)?;
        if matches!(root_ev, IngestEvent::RootMismatch { .. }) {
            return Ok(root_ev);
        }
        self.manifest = Some(manifest);
        self.manifest_done = true;
        self.manifest_decoder = None;
        self.manifest_meta = None;
        self.clear_decoders();
        self.observed_sender_chunk = None;
        self.sender_epoch = None;
        self.sender_chunks_remaining = None;
        self.chunk_done.insert(0);
        self.advance_cursor();
        Ok(IngestEvent::InlineComplete {
            index: 0,
            raw: raw_data,
            relocked: matches!(root_ev, IngestEvent::Relocked),
        })
    }

    fn on_inline_fec(&mut self, frame: Af2Frame) -> Result<IngestEvent, Af2ReceiverError> {
        let Some(inline) = parse_inline_fec_body(&frame.body) else {
            return Ok(IngestEvent::Dropped);
        };
        let sym_t = match frame.t.checked_sub(INLINE_FEC_HEADER_SIZE) {
            Some(s) if s >= 240 && s.is_multiple_of(8) && inline.symbol_data.len() == s => s,
            _ => return Ok(IngestEvent::Dropped),
        };
        if (inline.manifest_codec != CODEC_RAW && inline.manifest_codec != CODEC_ZSTD)
            || inline.data_codec > crate::meta::CODEC_XZ
            || !CHUNK_SIZES.contains(&inline.chunk_raw_size)
        {
            return Ok(IngestEvent::Dropped);
        }
        let Some(combined_len) = inline.manifest_len.checked_add(inline.data_len).map(usize::from) else {
            return Ok(IngestEvent::Dropped);
        };
        if combined_len == 0 || combined_len > 16 * sym_t {
            return Ok(IngestEvent::Dropped);
        }
        let key = InlineFecKey {
            transfer_id: frame.object_id,
            t: frame.t,
            manifest_codec: inline.manifest_codec,
            data_codec: inline.data_codec,
            chunk_raw_size: inline.chunk_raw_size,
            manifest_len: inline.manifest_len,
            data_len: inline.data_len,
        };
        let already_confirmed = self.inline_fec_slot.as_ref().is_some_and(|s| s.key == key);
        if let Some(current) = &self.root {
            if current.transfer() == frame.object_id {
                if self.manifest_done && self.chunk_done.contains(&0) {
                    self.mismatch_streak = 0;
                    self.mismatch_candidate = None;
                    self.foreign_inline_fec = None;
                    self.foreign_inline_fec = None;
                    return Ok(IngestEvent::Dropped);
                }
            } else if !already_confirmed {
                // Foreign transfer: require 3 consistent frames before decoding/relocking.
                let buf_entry = PreMetaSymbol {
                    compact: false,
                    object_id: frame.object_id,
                    sbn: 0,
                    esi: frame.esi,
                    body: inline.symbol_data.to_vec(),
                };
                let same_foreign = self
                    .foreign_inline_fec
                    .as_ref()
                    .is_some_and(|(k, _)| k == &key);
                if !same_foreign {
                    self.foreign_inline_fec = Some((key.clone(), vec![buf_entry]));
                    self.mismatch_streak = 1;
                    return Ok(IngestEvent::RootMismatch { streak: 1 });
                }
                let (_, syms) = self.foreign_inline_fec.as_mut().unwrap();
                if syms.len() < 16 {
                    syms.push(buf_entry);
                }
                self.mismatch_streak = self.mismatch_streak.saturating_add(1);
                if self.mismatch_streak < MISMATCH_RELOCK_THRESHOLD {
                    return Ok(IngestEvent::RootMismatch {
                        streak: self.mismatch_streak,
                    });
                }
            }
        }
        let same_slot = already_confirmed;
        if !same_slot {
            let oti = ObjectTransmissionInformation::new(combined_len as u64, sym_t as u16, 1, 1, 8);
            let Ok(meta) = object_meta_from_oti(&oti.serialize(), 16 << 20) else {
                return Ok(IngestEvent::Dropped);
            };
            let Ok(mut decoder) = Decoder::new(meta) else {
                return Ok(IngestEvent::Dropped);
            };
            if let Some((fk, syms)) = self.foreign_inline_fec.take() {
                if fk == key {
                    let count = syms.len();
                    for (idx, s) in syms.into_iter().enumerate() {
                        if let Ok((true, _)) = decoder.add_owned_symbol(Symbol::new(0, s.esi, s.body)) {
                            let combined = decoder.into_bytes().expect("completed inline_fec");
                            return self.finish_inline_fec(key, combined);
                        }
                        if idx + 1 == count {
                            self.inline_fec_slot = Some(InlineFecSlot { key, decoder });
                            return Ok(IngestEvent::SymbolAccepted);
                        }
                    }
                }
            }
            self.inline_fec_slot = Some(InlineFecSlot { key: key.clone(), decoder });
        }
        let slot = self.inline_fec_slot.as_mut().unwrap();
        let sym = Symbol::new(0, frame.esi, inline.symbol_data.to_vec());
        match slot.decoder.add_owned_symbol(sym) {
            Ok((_, false)) => Ok(IngestEvent::SymbolDuplicate),
            Ok((false, true)) => Ok(IngestEvent::SymbolAccepted),
            Ok((true, true)) => {
                let slot = self.inline_fec_slot.take().unwrap();
                let combined = slot.decoder.into_bytes().expect("completed inline_fec");
                self.finish_inline_fec(slot.key, combined)
            }
            Err(_) => {
                self.inline_fec_slot = None;
                Ok(IngestEvent::Dropped)
            }
        }
    }

    fn finish_inline_fec(
        &mut self,
        key: InlineFecKey,
        combined: Vec<u8>,
    ) -> Result<IngestEvent, Af2ReceiverError> {
        let m_len = usize::from(key.manifest_len);
        let d_len = usize::from(key.data_len);
        if combined.len() != m_len + d_len {
            return Ok(IngestEvent::ChunkRejected);
        }
        let encoded_manifest = &combined[..m_len];
        let encoded_data = &combined[m_len..];
        let raw_manifest = match key.manifest_codec {
            CODEC_RAW => encoded_manifest.to_vec(),
            CODEC_ZSTD => {
                let Ok(dec) = qr_protocol::compress::decompress_with_limit(
                    encoded_manifest,
                    qr_protocol::compress::COMPRESSION_ZSTD,
                    MAX_MANIFEST_BYTES,
                ) else {
                    return Ok(IngestEvent::ChunkRejected);
                };
                if encoded_manifest.len() >= dec.len() {
                    return Ok(IngestEvent::ChunkRejected);
                }
                dec
            }
            _ => return Ok(IngestEvent::ChunkRejected),
        };
        let Ok((manifest, manifest_cid)) = Manifest::parse(&raw_manifest) else {
            return Ok(IngestEvent::ChunkRejected);
        };
        if manifest.chunk_count != 1
            || manifest.chunk_raw_size != key.chunk_raw_size
            || manifest.total_raw_size == 0
            || manifest.total_raw_size > u64::from(key.chunk_raw_size)
        {
            return Ok(IngestEvent::ChunkRejected);
        }
        let manifest_hash = hash(&raw_manifest);
        let tid = transfer_id(&manifest_hash, key.chunk_raw_size);
        if tid != key.transfer_id {
            return Ok(IngestEvent::ChunkRejected);
        }
        let encoded_manifest_hash = hash(encoded_manifest);
        let manifest_oti = ObjectTransmissionInformation::with_defaults(
            encoded_manifest.len() as u64,
            key.t as u16,
        )
        .serialize();
        let manifest_oid = object_id(
            &tid,
            ROLE_MANIFEST,
            0,
            key.manifest_codec,
            FEC_ID_RAPTORQ,
            &manifest_oti,
            &encoded_manifest_hash,
        );
        let root_record = RootRecord {
            content_id: manifest_cid,
            manifest_object_id: manifest_oid,
            manifest_hash,
            total_raw_size: manifest.total_raw_size,
            entry_count: manifest.entries.len() as u32,
            chunk_count: 1,
            chunk_raw_size: key.chunk_raw_size,
            extensions: vec![],
        };
        let Ok(raw_data) = decode_chunk(
            key.data_codec,
            encoded_data,
            manifest.total_raw_size as usize,
            key.chunk_raw_size,
        ) else {
            return Ok(IngestEvent::ChunkRejected);
        };
        if manifest.chunk_hashes.first() != Some(&hash(&raw_data)) {
            return Ok(IngestEvent::ChunkRejected);
        }
        if verify_stream(&root_record, &manifest, &raw_data).is_err() {
            return Ok(IngestEvent::ChunkRejected);
        }
        let Ok(root_body) = root_record.encode() else {
            return Ok(IngestEvent::Dropped);
        };
        let synth_root = Af2Frame {
            frame_type: FrameType::Root,
            object_id: tid,
            sbn: 0,
            esi: 0,
            body: root_body,
            t: key.t,
        };
        if self.root.as_ref().is_some_and(|r| r.transfer() != tid)
            && self.mismatch_streak >= MISMATCH_RELOCK_THRESHOLD
        {
            self.mismatch_candidate = Some((root_record.clone(), key.t));
            self.mismatch_streak = MISMATCH_RELOCK_THRESHOLD - 1;
        }
        let root_ev = self.on_root(synth_root)?;
        if matches!(root_ev, IngestEvent::RootMismatch { .. }) {
            return Ok(root_ev);
        }
        self.manifest = Some(manifest);
        self.manifest_done = true;
        self.manifest_decoder = None;
        self.manifest_meta = None;
        self.clear_decoders();
        self.observed_sender_chunk = None;
        self.sender_epoch = None;
        self.sender_chunks_remaining = None;
        self.chunk_done.insert(0);
        self.advance_cursor();
        Ok(IngestEvent::InlineComplete {
            index: 0,
            raw: raw_data,
            relocked: matches!(root_ev, IngestEvent::Relocked),
        })
    }

    fn on_root(&mut self, frame: Af2Frame) -> Result<IngestEvent, Af2ReceiverError> {
        let record = match RootRecord::parse(&frame.body) {
            Ok(r) => r,
            Err(_) => return Ok(IngestEvent::Dropped),
        };
        let Some(sym_t) = record.effective_symbol_t(frame.t) else {
            return Ok(IngestEvent::Dropped);
        };
        let transfer = record.transfer();
        // The ROOT header must carry its own transfer id — a spoofed id is
        // dropped on EVERY path (lock, duplicate, foreign), not just lock.
        if frame.object_id != transfer {
            return Ok(IngestEvent::Dropped);
        }
        match &self.root {
            None => {
                // No legal ROOT yet: build NO decoder, cache NO symbol (§6).
                self.root = Some(record);
                self.t = sym_t;
                self.control_t = frame.t;
                self.mismatch_streak = 0;
                self.mismatch_candidate = None;
                Ok(IngestEvent::RootLocked)
            }
            Some(current) => {
                if current.transfer() == transfer {
                    // Same transfer: semantic fields must be identical; a
                    // changed manifest_object_id is a legal re-broadcast (§6).
                    let consistent = current.content_id == record.content_id
                        && current.manifest_hash == record.manifest_hash
                        && current.total_raw_size == record.total_raw_size
                        && current.entry_count == record.entry_count
                        && current.chunk_count == record.chunk_count
                        && current.chunk_raw_size == record.chunk_raw_size;
                    if !consistent {
                        // This is a different ROOT candidate class from a
                        // foreign transfer, so it breaks that candidate's run.
                        self.mismatch_streak = 0;
                        self.mismatch_candidate = None;
                        // A verified Manifest already binds this Transfer's
                        // identity and geometry; a conflicting ROOT cannot
                        // correct that lock, regardless of repetition count.
                        if self.manifest_done {
                            self.same_transfer_conflict = None;
                            return Ok(IngestEvent::RootMismatch { streak: 0 });
                        }
                        let candidate_matches = self.same_transfer_conflict.as_ref().is_some_and(
                            |(candidate, candidate_t, _)| {
                                candidate == &record && *candidate_t == frame.t
                            },
                        );
                        if candidate_matches {
                            if let Some((_, _, streak)) = &mut self.same_transfer_conflict {
                                *streak = streak.saturating_add(1);
                            }
                        } else {
                            self.same_transfer_conflict = Some((record.clone(), frame.t, 1));
                        }
                        let streak = self
                            .same_transfer_conflict
                            .as_ref()
                            .map(|(_, _, streak)| *streak)
                            .unwrap_or(0);
                        if streak >= MISMATCH_RELOCK_THRESHOLD {
                            // Treat three byte-consistent repeats as a corrected
                            // lock even though the Transfer ID is unchanged.
                            // Clear every ledger: the old ROOT geometry may have
                            // changed chunk boundaries or the final chunk length.
                            self.root = Some(record);
                            self.t = sym_t;
                            self.control_t = frame.t;
                            self.manifest_decoder = None;
                            self.manifest_meta = None;
                            self.manifest = None;
                            self.manifest_done = false;
                            self.clear_decoders();
                            self.observed_sender_chunk = None;
                            self.sender_epoch = None;
                            self.sender_chunks_remaining = None;
                            self.chunk_done.clear();
                            self.first_missing = 0;
                            self.same_transfer_conflict = None;
                            self.mismatch_streak = 0;
                            self.mismatch_candidate = None;
                            return Ok(IngestEvent::Relocked);
                        }
                        return Ok(IngestEvent::RootMismatch { streak });
                    }
                    self.same_transfer_conflict = None;
                    // A valid ROOT for the locked transfer breaks any run of
                    // foreign candidates.  Re-lock debounce is intentionally
                    // consecutive; otherwise two stale foreign ROOTs could be
                    // carried across an arbitrary number of genuine ROOTs.
                    self.mismatch_streak = 0;
                    self.mismatch_candidate = None;
                    self.foreign_inline_fec = None;
                    if current.manifest_object_id != record.manifest_object_id
                        || self.t != sym_t
                        || self.control_t != frame.t
                    {
                        // New Broadcast Instance of the SAME transfer (sender
                        // restarted with a new T / new encoding). Keep the
                        // ledger (chunk_done), drop every unfinished decoder —
                        // their object ids can never appear again — and rebind
                        // T. A verified Manifest stays valid: it is bound to
                        // manifest_hash, which is part of the semantics that
                        // just matched.
                        self.root = Some(record);
                        self.t = sym_t;
                        self.control_t = frame.t;
                        self.manifest_decoder = None;
                        self.manifest_meta = None;
                        self.clear_decoders();
                        self.mismatch_streak = 0;
                        self.same_transfer_conflict = None;
                        return Ok(IngestEvent::InstanceSwitched);
                    }
                    Ok(IngestEvent::Dropped) // duplicate ROOT
                } else {
                    // Foreign transfer: debounce; only ≥3 byte-consistent ROOTs
                    // re-lock. Transfer ID alone does not bind content_id,
                    // geometry, manifest_object_id, or T, so the full record +
                    // T defines a candidate class. Alternating candidates must
                    // never evict the lock.
                    self.same_transfer_conflict = None;
                    let candidate_matches =
                        self.mismatch_candidate
                            .as_ref()
                            .is_some_and(|(candidate, candidate_t)| {
                                candidate == &record && *candidate_t == frame.t
                            });
                    if !candidate_matches {
                        self.mismatch_streak = 0;
                        self.mismatch_candidate = Some((record.clone(), frame.t));
                    }
                    self.mismatch_streak = self.mismatch_streak.saturating_add(1);
                    if self.mismatch_streak >= MISMATCH_RELOCK_THRESHOLD {
                        // The threshold-crossing ROOT is already the third
                        // byte-consistent candidate, so bind it atomically.
                        // Reporting Relocked while leaving the receiver idle
                        // would otherwise discard the following META/SYMBOL
                        // frames until the playlist happens to repeat ROOT.
                        self.root = Some(record);
                        self.manifest_decoder = None;
                        self.manifest_meta = None;
                        self.manifest = None;
                        self.manifest_done = false;
                        self.clear_decoders();
                        self.observed_sender_chunk = None;
                        self.sender_epoch = None;
                        self.sender_chunks_remaining = None;
                        self.chunk_done.clear();
                        self.first_missing = 0;
                        self.mismatch_streak = 0;
                        self.mismatch_candidate = None;
                        self.same_transfer_conflict = None;
                        self.t = sym_t;
                        self.control_t = frame.t;
                        Ok(IngestEvent::Relocked)
                    } else {
                        Ok(IngestEvent::RootMismatch {
                            streak: self.mismatch_streak,
                        })
                    }
                }
            }
        }
    }

    fn on_meta(&mut self, frame: Af2Frame) -> Result<IngestEvent, Af2ReceiverError> {
        let root = match &self.root {
            Some(r) => r,
            None => return Ok(IngestEvent::Dropped), // no ROOT → no decoder, no cache
        };
        let record = match ObjectMetaRecord::parse(&frame.body) {
            Ok(r) => r,
            Err(_) => return Ok(IngestEvent::Dropped),
        };
        if record.transfer_id != root.transfer() {
            return Ok(IngestEvent::Dropped);
        }
        // ④ Decode-time binding: recompute the object id and compare.
        if record.recompute_object_id() != frame.object_id {
            return Ok(IngestEvent::MetaRejected);
        }
        match record.role {
            ROLE_MANIFEST => {
                // The Manifest object is always index 0; a self-consistent
                // record with any other index could never route (the expected
                // object id binds index 0) — drop instead of wedging the
                // session on symbols that match no decoder.
                if record.object_index != 0 {
                    return Ok(IngestEvent::Dropped);
                }
                if self.manifest_done {
                    return Ok(IngestEvent::Dropped);
                }
                // ROOT binds the exact Manifest Broadcast Instance (OTI and
                // encoded bytes), not merely the Manifest's raw hash.
                if frame.object_id != root.manifest_object_id {
                    return Ok(IngestEvent::MetaRejected);
                }
                // The first valid META freezes the layout until decode finishes.
                if self.manifest_meta.is_some() {
                    return Ok(IngestEvent::Dropped);
                }
                // Manifest MUST be RAW or Zstd (strictly smaller) and its raw_hash == ROOT.manifest_hash.
                if (record.codec_id != CODEC_RAW && record.codec_id != CODEC_ZSTD)
                    || record.raw_hash != root.manifest_hash
                    || (record.codec_id == CODEC_RAW && record.encoded_hash != root.manifest_hash)
                {
                    return Ok(IngestEvent::MetaRejected);
                }
                // ③ OTI gate (16 MiB manifest ceiling).
                let meta = object_meta_from_oti(&record.oti, 16 << 20)?;
                // Cross-check the OTI-declared symbol size against the T
                // observed on the wire: a mismatched decoder silently discards
                // every symbol (length inequality) while the frozen META makes
                // later ones look like duplicates — a wedged session that only
                // a 3-ROOT relock can break. Reject the META instead.
                if (meta.symbol_size as usize) != self.t {
                    return Ok(IngestEvent::MetaRejected);
                }
                let mut decoder =
                    Decoder::new(meta).map_err(|e| Af2ReceiverError::Decoder(e.to_string()))?;
                self.replay_pre_meta_into(frame.object_id, &mut decoder, None);
                self.seen_meta_oids.insert(frame.object_id);
                self.manifest_decoder = Some((decoder, frame.object_id));
                self.manifest_meta = Some(record);
                Ok(IngestEvent::MetaBound {
                    role: ROLE_MANIFEST,
                    object_index: 0,
                })
            }
            ROLE_CHUNK => {
                if record.object_index >= root.chunk_count {
                    return Ok(IngestEvent::Dropped);
                }
                self.observed_sender_chunk = Some(record.object_index);
                if let Some((ep, rem)) = parse_sweep_info(&record.extensions) {
                    self.sender_epoch = Some(ep);
                    self.sender_chunks_remaining = Some(rem);
                }
                if self.chunk_done.contains(&record.object_index) {
                    return Ok(IngestEvent::Dropped);
                }
                // Once the verified Manifest is available, reject a contradicting
                // chunk descriptor before it can allocate or replace a decoder.
                if let Some(manifest) = &self.manifest {
                    if manifest.chunk_hashes.get(record.object_index as usize)
                        != Some(&record.raw_hash)
                    {
                        return Ok(IngestEvent::MetaRejected);
                    }
                }
                let existing = self
                    .chunk_decoders
                    .iter()
                    .rposition(|slot| slot.index == record.object_index);
                // Semantically identical repeats preserve the equations already
                // collected (updating optional telemetry TLV in place). A DIFFERENT,
                // self-consistent META for the same index is a legal same-T
                // re-encoding and replaces the stale decoder.
                if let Some(position) = existing {
                    if self.chunk_decoders[position].meta.same_coding_identity(&record) {
                        self.chunk_decoders[position].meta = record;
                        return Ok(IngestEvent::Dropped);
                    }
                }
                // ③ OTI gate (encoded chunk ≤ 32 MiB wire ceiling).
                let meta = object_meta_from_oti(&record.oti, 32 << 20)?;
                // Same T cross-check as the manifest branch (see above).
                if (meta.symbol_size as usize) != self.t {
                    return Ok(IngestEvent::MetaRejected);
                }
                // A self-consistent object_id alone does not prove that its
                // length is possible for this chunk. Reject impossible layouts
                // before they displace a live decoder or evict unrelated slots.
                let chunk_size = u64::from(root.chunk_raw_size);
                let raw_len = (root.total_raw_size - u64::from(record.object_index) * chunk_size)
                    .min(chunk_size);
                let valid = if record.codec_id == CODEC_RAW {
                    meta.transfer_length == raw_len && record.encoded_hash == record.raw_hash
                } else {
                    meta.transfer_length < raw_len
                };
                if !valid {
                    return Ok(IngestEvent::MetaRejected);
                }
                let reserved_bytes = Decoder::estimated_retained_bytes(&meta);
                if reserved_bytes > CHUNK_DECODER_BUDGET_BYTES {
                    return Ok(IngestEvent::MetaRejected);
                }
                // The OTI gate already validated `meta`. Release displaced
                // state before constructing the new decoder's packet buffers.
                if let Some(position) = existing {
                    if let Some(cache) = &mut self.checkpoint { cache.remove(record.object_index); }
                    self.chunk_decoders.remove(position);
                }
                let mut retained_bytes: u64 = self
                    .chunk_decoders
                    .iter()
                    .map(|slot| slot.reserved_bytes)
                    .sum();
                while self.chunk_decoders.len() >= MAX_ACTIVE_CHUNK_DECODERS
                    || retained_bytes > CHUNK_DECODER_BUDGET_BYTES - reserved_bytes
                {
                    let evicted = self.chunk_decoders.remove(0);
                    retained_bytes -= evicted.reserved_bytes;
                    if let Some(cache) = &mut self.checkpoint {
                        cache.flush_slot(evicted.index, evicted.meta.transfer_id);
                    }
                    if let Some(scratch) = &mut self.scratch {
                        scratch.save(evicted, root);
                    } else if evicted.retained_symbols != 0 {
                        self.evicted_without_disk = self.evicted_without_disk.saturating_add(1);
                    }
                }
                let mut decoder =
                    Decoder::new(meta).map_err(|e| Af2ReceiverError::Decoder(e.to_string()))?;
                let retained_symbols = self
                    .scratch
                    .as_mut()
                    .map_or(0, |s| s.restore(&record, &mut decoder));
                let event = IngestEvent::MetaBound {
                    role: ROLE_CHUNK,
                    object_index: record.object_index,
                };
                let mut slot = ChunkDecoderSlot {
                    index: record.object_index,
                    decoder,
                    meta: record,
                    expected_id: frame.object_id,
                    retained_symbols,
                    reserved_bytes,
                };
                if let Some(cache) = &mut self.checkpoint {
                    cache.restore(&mut slot, root.manifest_object_id);
                }
                let manifest_oid = root.manifest_object_id;
                let _ = manifest_oid;
                let replayed_sbns = self.replay_pre_meta_into(
                    frame.object_id,
                    &mut slot.decoder,
                    Some(&mut slot.retained_symbols),
                );
                if let Some(cache) = &mut self.checkpoint {
                    for sbn in replayed_sbns {
                        cache.record(&slot, sbn);
                    }
                }
                self.seen_meta_oids.insert(frame.object_id);
                self.chunk_decoders.push(slot);
                Ok(event)
            }
            _ => Ok(IngestEvent::Dropped),
        }
    }

    fn buffer_pre_meta_symbol(
        &mut self,
        compact: bool,
        object_id: [u8; 16],
        sbn: u8,
        esi: u32,
        body: Vec<u8>,
    ) {
        let already_bound = if compact {
            self.seen_meta_oids.iter().any(|id| id[..8] == object_id[..8])
        } else {
            self.seen_meta_oids.contains(&object_id)
        };
        if already_bound {
            return;
        }
        let already = self.pre_meta_symbols.iter().any(|entry| {
            entry.sbn == sbn
                && entry.esi == esi
                && if compact || entry.compact {
                    entry.object_id[..8] == object_id[..8]
                } else {
                    entry.object_id == object_id
                }
        });
        if already {
            return;
        }
        if self.pre_meta_symbols.len() >= MAX_PRE_META_SYMBOLS {
            self.pre_meta_symbols.pop_front();
        }
        self.pre_meta_symbols.push_back(PreMetaSymbol {
            compact,
            object_id,
            sbn,
            esi,
            body,
        });
    }

    fn replay_pre_meta_into(
        &mut self,
        expected_id: [u8; 16],
        decoder: &mut Decoder,
        mut retained: Option<&mut u32>,
    ) -> Vec<usize> {
        if self.pre_meta_symbols.is_empty() {
            return Vec::new();
        }
        let mut replayed_sbns = Vec::new();
        let mut remaining = VecDeque::with_capacity(self.pre_meta_symbols.len());
        while let Some(entry) = self.pre_meta_symbols.pop_front() {
            let matched = if entry.compact {
                entry.object_id[..8] == expected_id[..8]
            } else {
                entry.object_id == expected_id
            };
            if !matched {
                remaining.push_back(entry);
                continue;
            }
            let sbn = entry.sbn as usize;
            let Some(block) = decoder.meta().blocks.get(sbn) else {
                continue;
            };
            // Never advance a block to K during META replay so on_meta always
            // preserves its MetaBound return contract (like checkpoint.restore).
            if decoder
                .pending_len(sbn)
                .is_none_or(|n| n + 1 >= block.num_source_symbols as usize)
            {
                remaining.push_back(entry);
                continue;
            }
            let sym = Symbol::new(u32::from(entry.sbn), entry.esi, entry.body);
            if let Ok((false, true)) = decoder.add_owned_symbol(sym) {
                if let Some(count) = retained.as_deref_mut() {
                    *count += 1;
                }
                replayed_sbns.push(sbn);
            }
        }
        self.pre_meta_symbols = remaining;
        replayed_sbns
    }

    fn on_symbol(&mut self, frame: Af2Frame) -> Result<IngestEvent, Af2ReceiverError> {
        if self.root.is_none() {
            return Ok(IngestEvent::Dropped);
        }
        let compact = frame.frame_type == FrameType::CompactSymbol;
        let short_id = &frame.object_id[..8];
        let matched_chunk = if compact {
            let mut found = None;
            let mut count = 0usize;
            for (idx, slot) in self.chunk_decoders.iter().enumerate() {
                if &slot.expected_id[..8] == short_id {
                    found = Some(idx);
                    count += 1;
                }
            }
            let manifest_hit = self
                .manifest_decoder
                .as_ref()
                .is_some_and(|(_, expected)| &expected[..8] == short_id);
            if count + usize::from(manifest_hit) > 1 {
                // Ambiguous 64-bit prefix across live decoders: fail closed.
                return Ok(IngestEvent::Dropped);
            }
            found
        } else {
            self.chunk_decoders
                .iter()
                .rposition(|slot| frame.object_id == slot.expected_id)
        };
        // Unknown-object symbols: drop, zero cache (§11 resource policy).
        if let Some(position) = matched_chunk {
            let symbol = Symbol::new(frame.sbn as u32, frame.esi, frame.body);
            let (complete, novel) = match self.chunk_decoders[position]
                .decoder
                .add_owned_symbol(symbol)
            {
                Ok(status) => status,
                Err(e) => {
                    // The next META can rebuild this slot. Other chunks retain
                    // their progress if this object exhausts its symbol budget.
                    let failed = self.chunk_decoders.remove(position);
                    if let Some(cache) = &mut self.checkpoint { cache.reject(&failed.meta); }
                    return Err(Af2ReceiverError::Decoder(e.to_string()));
                }
            };
            if !novel {
                return Ok(IngestEvent::SymbolDuplicate);
            }
            if complete {
                let slot = self.chunk_decoders.remove(position);
                let encoded = slot.decoder.into_bytes().expect("completed chunk decoder");
                let event = self.finish_chunk(slot.index, encoded, &slot.meta);
                if let Some(cache) = &mut self.checkpoint {
                    if matches!(event, Ok(IngestEvent::ChunkReady { .. })) {
                        cache.remove(slot.index);
                    } else {
                        cache.reject(&slot.meta);
                    }
                }
                return event;
            }
            self.chunk_decoders[position].retained_symbols += 1;
            if let Some(cache) = &mut self.checkpoint {
                cache.record(&self.chunk_decoders[position], frame.sbn as usize);
            }
            if position + 1 != self.chunk_decoders.len() {
                let slot = self.chunk_decoders.remove(position);
                self.chunk_decoders.push(slot);
            }
            return Ok(IngestEvent::SymbolAccepted);
        }

        let Some((decoder, expected_id)) = self.manifest_decoder.as_mut() else {
            self.buffer_pre_meta_symbol(
                compact,
                frame.object_id,
                frame.sbn,
                frame.esi,
                frame.body,
            );
            return Ok(IngestEvent::Dropped);
        };
        let manifest_matches = if compact {
            &expected_id[..8] == short_id
        } else {
            frame.object_id == *expected_id
        };
        if !manifest_matches || self.manifest_meta.is_none() {
            self.buffer_pre_meta_symbol(
                compact,
                frame.object_id,
                frame.sbn,
                frame.esi,
                frame.body,
            );
            return Ok(IngestEvent::Dropped);
        }
        let symbol = Symbol::new(frame.sbn as u32, frame.esi, frame.body);
        match decoder.add_owned_symbol(symbol) {
            Err(e) => {
                // Unfreeze the META so a repeat can rebuild the decoder.
                self.manifest_decoder = None;
                self.manifest_meta = None;
                Err(Af2ReceiverError::Decoder(e.to_string()))
            }
            Ok((_, false)) => Ok(IngestEvent::SymbolDuplicate),
            Ok((false, true)) => Ok(IngestEvent::SymbolAccepted),
            Ok((true, true)) => {
                let (decoder, _) = self.manifest_decoder.take().expect("checked above");
                let encoded = decoder.into_bytes().expect("completed manifest decoder");
                let meta = self.manifest_meta.clone().expect("checked above");
                self.finish_manifest(encoded, &meta)
            }
        }
    }

    fn finish_manifest(
        &mut self,
        encoded: Vec<u8>,
        meta: &ObjectMetaRecord,
    ) -> Result<IngestEvent, Af2ReceiverError> {
        let root = match &self.root {
            Some(r) => r.clone(),
            None => return Ok(IngestEvent::Dropped),
        };
        // ④ Byte-time binding: verify the encoded hash against the META, and
        // reuse the same BLAKE3 digest for ⑦ (Manifest hash against ROOT).
        // Every failure path unfreezes `manifest_meta`: the decoder was
        // already consumed, so keeping the freeze would drop all future
        // META frames as duplicates with no decoder to feed (deadlock).
        let encoded_digest = hash(&encoded);
        if encoded_digest != meta.encoded_hash {
            self.manifest_meta = None;
            return Ok(IngestEvent::ChunkRejected);
        }
        // Decompress Manifest if Zstd-encoded (strictly-smaller + 16 MiB bounded).
        let (raw_manifest, raw_digest) = if meta.codec_id == CODEC_RAW {
            (encoded, encoded_digest)
        } else if meta.codec_id == CODEC_ZSTD {
            let Ok(decompressed) = qr_protocol::compress::decompress_with_limit(
                &encoded,
                qr_protocol::compress::COMPRESSION_ZSTD,
                MAX_MANIFEST_BYTES,
            ) else {
                self.manifest_meta = None;
                return Ok(IngestEvent::ChunkRejected);
            };
            if encoded.len() >= decompressed.len() {
                self.manifest_meta = None;
                return Ok(IngestEvent::ChunkRejected);
            }
            let d = hash(&decompressed);
            (decompressed, d)
        } else {
            self.manifest_meta = None;
            return Ok(IngestEvent::ChunkRejected);
        };
        // ⑦ Manifest hash (against ROOT).
        if raw_digest != root.manifest_hash {
            self.manifest_meta = None;
            return Err(Af2ReceiverError::ManifestHashMismatch);
        }
        // Full manifest parse + validation (paths, stream chain, content id).
        match Manifest::parse(&raw_manifest) {
            Ok((m, manifest_cid)) => {
                // §7 cross-check: the Manifest's carried content id must equal
                // the ROOT's (manifest_hash already bound the bytes to ROOT;
                // this binds the announced identity as well).
                if manifest_cid != root.content_id {
                    self.manifest_meta = None;
                    return Ok(IngestEvent::ChunkRejected);
                }
                if !manifest_matches_root(&root, &m) {
                    self.manifest_meta = None;
                    return Ok(IngestEvent::ChunkRejected);
                }
                self.chunk_decoders.retain(|slot| {
                    let valid = m.chunk_hashes.get(slot.index as usize) == Some(&slot.meta.raw_hash);
                    if !valid {
                        if let Some(cache) = &mut self.checkpoint { cache.reject(&slot.meta); }
                    }
                    valid
                });
                if let Some(scratch) = &mut self.scratch {
                    scratch.retain(|meta| {
                        m.chunk_hashes.get(meta.object_index as usize) == Some(&meta.raw_hash)
                    });
                }
                self.manifest = Some(m);
                self.manifest_done = true;
                self.manifest_decoder = None;
                Ok(IngestEvent::ManifestReady)
            }
            Err(_) => {
                self.manifest_meta = None;
                Ok(IngestEvent::ChunkRejected)
            }
        }
    }

    /// Final integrity gate (§13 ⑧⑨): verify a fully reassembled Canonical
    /// Content Stream — per-entry hashes, strict UTF-8 for UTF8_TEXT entries,
    /// exact total length, and a fresh Content ID recomputation against ROOT.
    /// Hosts MUST run this before materializing/publishing files.
    pub fn verify_final_stream(&self, stream: &[u8]) -> Result<(), FinalizeError> {
        let root = self.root.as_ref().ok_or(FinalizeError::NotReady)?;
        let manifest = self.manifest.as_ref().ok_or(FinalizeError::NotReady)?;
        verify_stream(root, manifest, stream)
    }

    /// Start an incremental §13 ⑧⑨ verifier for bounded-memory hosts.
    pub fn final_stream_verifier(&self) -> Result<FinalStreamVerifier, FinalizeError> {
        let root = self.root.as_ref().ok_or(FinalizeError::NotReady)?.clone();
        let manifest = self
            .manifest
            .as_ref()
            .ok_or(FinalizeError::NotReady)?
            .clone();
        Ok(FinalStreamVerifier::new(root, manifest))
    }

    fn finish_chunk(
        &mut self,
        index: u32,
        encoded: Vec<u8>,
        meta: &ObjectMetaRecord,
    ) -> Result<IngestEvent, Af2ReceiverError> {
        let root = match &self.root {
            Some(r) => r.clone(),
            None => return Ok(IngestEvent::Dropped),
        };
        // ④ Byte-time binding: encoded_hash from META.
        // The fed slot is dropped by the caller when this returns
        // ChunkReady/ChunkRejected; finish_chunk itself does not mutate the
        // outer receiver slot while it is temporarily borrowed.
        let encoded_digest = hash(&encoded);
        if encoded_digest != meta.encoded_hash {
            return Ok(IngestEvent::ChunkRejected);
        }
        // ⑤ Bounded decompression to the canonical chunk length.
        // u64 math: `total_raw_size as usize` truncates on wasm32 and
        // `index * chunk_raw_size` wraps there, which would corrupt the
        // expected length for any multi-chunk transfer.
        let chunk_start = u64::from(index) * u64::from(root.chunk_raw_size);
        let canonical_len = root
            .total_raw_size
            .saturating_sub(chunk_start)
            .min(u64::from(root.chunk_raw_size)) as usize;
        // RAW has identical encoded and decoded bytes. Keep the allocation
        // and the digest, but still check both lengths and all hash bindings.
        let (raw, raw_digest) = if meta.codec_id == CODEC_RAW {
            if encoded.len() != canonical_len {
                return Ok(IngestEvent::ChunkRejected);
            }
            (encoded, encoded_digest)
        } else {
            let Ok(raw) = decode_chunk(meta.codec_id, &encoded, canonical_len, root.chunk_raw_size)
            else {
                return Ok(IngestEvent::ChunkRejected);
            };
            let digest = hash(&raw);
            (raw, digest)
        };
        // ⑥ Chunk hash against META.raw_hash.
        if raw_digest != meta.raw_hash {
            return Ok(IngestEvent::ChunkRejected);
        }
        // ⑥b Chunk hash against the ROOT-bound Manifest table (when it is
        // already known). The Manifest locks the chunk hashes, so a chunk that
        // decodes to different bytes must not be committed — a malicious or
        // glitched broadcast must never materialize content that contradicts
        // the Manifest it announced.
        if let Some(m) = &self.manifest {
            if m.chunk_hashes.get(index as usize) != Some(&raw_digest) {
                return Ok(IngestEvent::ChunkRejected);
            }
        }
        self.chunk_done.insert(index);
        if index == self.first_missing {
            self.advance_cursor();
        }
        Ok(IngestEvent::ChunkReady { index, raw })
    }
}

/// Standalone §13 ⑧⑨ verification: entry hashes → UTF8_TEXT strictness →
/// exact stream length → Content ID recomputation. Shared by
/// [`Af2Receiver::verify_final_stream`] and the cross-end FFI surfaces so the
/// final gate has exactly one implementation.
pub fn verify_stream(
    root: &RootRecord,
    manifest: &Manifest,
    stream: &[u8],
) -> Result<(), FinalizeError> {
    if u64::try_from(stream.len()).unwrap_or(u64::MAX) != root.total_raw_size {
        return Err(FinalizeError::Length {
            want: root.total_raw_size,
            got: stream.len() as u64,
        });
    }
    for (index, e) in manifest.entries.iter().enumerate() {
        if e.kind == KIND_DIRECTORY {
            continue;
        }
        // Checked arithmetic before slicing (wasm32 usize is 32-bit).
        let start = usize::try_from(e.content_offset).map_err(|_| FinalizeError::Length {
            want: root.total_raw_size,
            got: stream.len() as u64,
        })?;
        let end = start
            .checked_add(
                usize::try_from(e.content_size).map_err(|_| FinalizeError::Length {
                    want: root.total_raw_size,
                    got: stream.len() as u64,
                })?,
            )
            .ok_or(FinalizeError::Length {
                want: root.total_raw_size,
                got: stream.len() as u64,
            })?;
        if end > stream.len() || hash(&stream[start..end]) != e.content_hash {
            return Err(FinalizeError::EntryHash { index });
        }
        if e.kind == KIND_UTF8_TEXT && core::str::from_utf8(&stream[start..end]).is_err() {
            return Err(FinalizeError::NotUtf8 { index });
        }
    }
    verify_manifest_identity(root, manifest)
}

fn verify_manifest_identity(root: &RootRecord, manifest: &Manifest) -> Result<(), FinalizeError> {
    if !manifest_matches_root(root, manifest) {
        return Err(FinalizeError::ManifestGeometry);
    }
    let recomputed = content_id(
        &manifest
            .entries
            .iter()
            .map(|e| EntryIdInput {
                kind: e.kind,
                path: &e.path,
                size: if e.kind == KIND_DIRECTORY {
                    0
                } else {
                    e.content_size
                },
                entry_hash: e.content_hash,
            })
            .collect::<Vec<_>>(),
    );
    if recomputed != root.content_id {
        return Err(FinalizeError::ContentId);
    }
    Ok(())
}

fn manifest_matches_root(root: &RootRecord, manifest: &Manifest) -> bool {
    manifest.total_raw_size == root.total_raw_size
        && manifest.entries.len() == root.entry_count as usize
        && manifest.chunk_count == root.chunk_count
        && manifest.chunk_raw_size == root.chunk_raw_size
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chunk::encode_chunk;
    use crate::id::{hash, KIND_UTF8_TEXT};
    use crate::manifest::build_manifest;
    use crate::meta::{CODEC_RAW, FEC_ID_RAPTORQ};

    /// Build one AF2 broadcast: ROOT + manifest object + N chunk objects.
    struct Broadcast {
        root_frame: Vec<u8>,
        manifest_meta_frame: Vec<u8>,
        manifest_symbol_frames: Vec<Vec<u8>>,
        chunk_meta_frames: Vec<Vec<u8>>,
        chunk_symbol_frames: Vec<Vec<u8>>,
        #[allow(dead_code)]
        stream: Vec<u8>,
        #[allow(dead_code)]
        manifest_object_id: [u8; 16],
        tid: [u8; 16],
        manifest_oti: [u8; 12],
        manifest_hash: [u8; 32],
    }

    fn raptorq_encode_object(
        data: &[u8],
        t: usize,
    ) -> (raptorq_core::ObjectMeta, Vec<(u8, u32, Vec<u8>)>) {
        let enc = raptorq::Encoder::with_defaults(data, t as u16);
        let oti = enc.get_config().serialize();
        let meta = object_meta_from_oti(&oti, 32 << 20).expect("valid oti");
        let mut symbols = Vec::new();
        for pkt in enc.get_encoded_packets(8) {
            // 8 repair packets to survive drops
            symbols.push((
                pkt.payload_id().source_block_number(),
                pkt.payload_id().encoding_symbol_id(),
                pkt.data().to_vec(),
            ));
        }
        (meta, symbols)
    }

    fn build_broadcast(data: &[u8], chunk_raw_size: u32, t: usize) -> Broadcast {
        let manifest =
            build_manifest([(crate::id::KIND_FILE, "hello.bin", data)], chunk_raw_size).unwrap();
        let manifest_bytes = manifest.encode().unwrap();
        let manifest_hash = hash(&manifest_bytes);

        let (m_meta_obj, m_symbols) = raptorq_encode_object(&manifest_bytes, t);
        let manifest_encoded_hash = hash(&manifest_bytes);
        let tid = crate::id::transfer_id(&manifest_hash, chunk_raw_size);
        let manifest_oid = crate::id::object_id(
            &tid,
            ROLE_MANIFEST,
            0,
            CODEC_RAW,
            FEC_ID_RAPTORQ,
            &m_meta_obj.oti_bytes,
            &manifest_encoded_hash,
        );
        let root = RootRecord {
            content_id: [0; 32], // patched below via parse roundtrip
            manifest_object_id: manifest_oid,
            manifest_hash,
            total_raw_size: data.len() as u64,
            entry_count: 1,
            chunk_count: manifest.chunk_count,
            chunk_raw_size,
            extensions: vec![],
        };
        // Compute the real content id.
        let entries = manifest
            .entries
            .iter()
            .map(|e| crate::id::EntryIdInput {
                kind: e.kind,
                path: &e.path,
                size: e.content_size,
                entry_hash: e.content_hash,
            })
            .collect::<Vec<_>>();
        let root = RootRecord {
            content_id: crate::id::content_id(&entries),
            ..root
        };
        let root_frame = Af2Frame {
            frame_type: FrameType::Root,
            object_id: root.transfer(),
            sbn: 0,
            esi: 0,
            body: root.encode().unwrap(),
            t,
        }
        .to_bytes()
        .unwrap();

        let m_meta = ObjectMetaRecord {
            role: ROLE_MANIFEST,
            transfer_id: tid,
            object_index: 0,
            codec_id: CODEC_RAW,
            fec_id: FEC_ID_RAPTORQ,
            oti: m_meta_obj.oti_bytes,
            raw_hash: manifest_hash,
            encoded_hash: manifest_encoded_hash,
            extensions: vec![],
        };
        let manifest_meta_frame = Af2Frame {
            frame_type: FrameType::ObjectMeta,
            object_id: manifest_oid,
            sbn: 0,
            esi: 0,
            body: m_meta.encode().unwrap(),
            t,
        }
        .to_bytes()
        .unwrap();
        let manifest_symbol_frames = m_symbols
            .iter()
            .map(|(sbn, esi, body)| {
                Af2Frame {
                    frame_type: FrameType::Symbol,
                    object_id: manifest_oid,
                    sbn: *sbn,
                    esi: *esi,
                    body: body.clone(),
                    t,
                }
                .to_bytes()
                .unwrap()
            })
            .collect();

        // Chunks.
        let mut chunk_meta_frames = Vec::new();
        let mut chunk_symbol_frames = Vec::new();
        for i in 0..manifest.chunk_count {
            let start = i as usize * chunk_raw_size as usize;
            let end = (start + chunk_raw_size as usize).min(data.len());
            let raw = &data[start..end];
            let (codec, encoded) = encode_chunk(raw);
            let (c_meta_obj, c_symbols) = raptorq_encode_object(&encoded, t);
            let encoded_hash = hash(&encoded);
            let chunk_oid = crate::id::object_id(
                &tid,
                ROLE_CHUNK,
                i,
                codec,
                FEC_ID_RAPTORQ,
                &c_meta_obj.oti_bytes,
                &encoded_hash,
            );
            let c_meta = ObjectMetaRecord {
                role: ROLE_CHUNK,
                transfer_id: tid,
                object_index: i,
                codec_id: codec,
                fec_id: FEC_ID_RAPTORQ,
                oti: c_meta_obj.oti_bytes,
                raw_hash: hash(raw),
                encoded_hash,
                extensions: vec![],
            };
            chunk_meta_frames.push(
                Af2Frame {
                    frame_type: FrameType::ObjectMeta,
                    object_id: chunk_oid,
                    sbn: 0,
                    esi: 0,
                    body: c_meta.encode().unwrap(),
                    t,
                }
                .to_bytes()
                .unwrap(),
            );
            for (sbn, esi, body) in c_symbols {
                chunk_symbol_frames.push(
                    Af2Frame {
                        frame_type: FrameType::Symbol,
                        object_id: chunk_oid,
                        sbn,
                        esi,
                        body,
                        t,
                    }
                    .to_bytes()
                    .unwrap(),
                );
            }
        }
        Broadcast {
            root_frame,
            manifest_meta_frame,
            manifest_symbol_frames,
            chunk_meta_frames,
            chunk_symbol_frames,
            stream: data.to_vec(),
            manifest_object_id: manifest_oid,
            tid,
            manifest_oti: m_meta_obj.oti_bytes,
            manifest_hash,
        }
    }

    #[test]
    fn end_to_end_receive_with_loss_reorder_and_dupes() {
        let data: Vec<u8> = (0..5000u32).map(|i| (i % 251) as u8).collect();
        let bc = build_broadcast(&data, 1 << 20, 1024); // one chunk
        let mut rx = Af2Receiver::new();

        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);

        // Symbols BEFORE any META: dropped with zero caching.
        assert_eq!(
            rx.ingest(&bc.manifest_symbol_frames[0]).unwrap(),
            IngestEvent::Dropped
        );

        assert_eq!(
            rx.ingest(&bc.manifest_meta_frame).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_MANIFEST,
                object_index: 0
            }
        );

        // Feed manifest symbols in reverse order, duplicating some, dropping 1 in 5.
        let mut seen_ready = false;
        for (i, f) in bc.manifest_symbol_frames.iter().enumerate().rev() {
            if i % 5 == 0 {
                continue;
            }
            let ev = rx.ingest(f).unwrap();
            if ev == IngestEvent::ManifestReady {
                seen_ready = true;
            }
            if i % 3 == 0 {
                let _ = rx.ingest(f).unwrap(); // duplicate
            }
        }
        assert!(seen_ready, "manifest must decode under loss+reorder+dupes");

        // Chunk.
        assert_eq!(
            rx.ingest(&bc.chunk_meta_frames[0]).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_CHUNK,
                object_index: 0
            }
        );
        let mut chunk_ready = None;
        for f in &bc.chunk_symbol_frames {
            let ev = rx.ingest(f).unwrap();
            if let IngestEvent::ChunkReady { index, raw } = ev {
                chunk_ready = Some((index, raw));
            }
        }
        let (index, raw) = chunk_ready.expect("chunk must decode");
        assert_eq!(index, 0);
        assert_eq!(raw, data, "recovered chunk bytes must equal the original");
    }

    #[test]
    fn dropped_display_frames_recover_both_chunks_in_the_short_repair_pass() {
        use crate::sender::{Af2Sender, PreencodedChunk, SenderConfig};

        const CHUNK_SIZE: usize = 1 << 20;
        let mut state = 0x1234_5678u32;
        let data: Vec<u8> = (0..2 * CHUNK_SIZE)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                state as u8
            })
            .collect();
        let mut sender = Af2Sender::new_with_preencoded(
            vec![(crate::id::KIND_FILE, "capture.bin".into(), data.clone())],
            SenderConfig {
                symbol_size: 1400,
                chunk_raw_size: CHUNK_SIZE as u32,
                redundancy_pct: 5,
            },
            vec![
                (0, PreencodedChunk::RawMarker),
                (1, PreencodedChunk::RawMarker),
            ],
        )
        .unwrap();
        let mut receiver = Af2Receiver::new();
        let mut chunks = [None, None];
        for slot in 0..12_000 {
            let frame = sender.next_frame().unwrap();
            if (slot / 4) % 10 == 4 {
                // Lose all four QR symbols from the same displayed frame.
                continue;
            }
            if let IngestEvent::ChunkReady { index, raw } = receiver.ingest(&frame).unwrap() {
                assert!(chunks[index as usize].replace(raw).is_none());
            }
            if receiver.manifest().is_some() && chunks.iter().all(Option::is_some) {
                assert_eq!(sender.epoch(), 2);
                let recovered: Vec<u8> = chunks.into_iter().flatten().flatten().collect();
                assert_eq!(recovered, data);
                receiver.verify_final_stream(&recovered).unwrap();
                return;
            }
        }
        panic!("the two-chunk transfer stalled");
    }

    #[test]
    fn unfinished_chunk_pool_evicts_by_progress_and_reserved_bytes() {
        const CHUNK_COUNT: u32 = MAX_ACTIVE_CHUNK_DECODERS as u32 + 2;
        const SMALL_ENCODED_SIZE: u64 = 1 << 18;
        let t = 256;
        let root = RootRecord {
            content_id: [1; 32],
            manifest_object_id: [2; 16],
            manifest_hash: [3; 32],
            total_raw_size: u64::from(CHUNK_COUNT) * (32 << 20),
            entry_count: 1,
            chunk_count: CHUNK_COUNT,
            chunk_raw_size: 32 << 20,
            extensions: vec![],
        };
        let root_frame = Af2Frame {
            frame_type: FrameType::Root,
            object_id: root.transfer(),
            sbn: 0,
            esi: 0,
            body: root.encode().unwrap(),
            t,
        }
        .to_bytes()
        .unwrap();
        let make_meta = |index, length, source_blocks| {
            let meta = ObjectMetaRecord {
                role: ROLE_CHUNK,
                transfer_id: root.transfer(),
                object_index: index,
                codec_id: if length == 32 << 20 {
                    CODEC_RAW
                } else {
                    crate::meta::CODEC_ZSTD
                },
                fec_id: FEC_ID_RAPTORQ,
                oti: ObjectTransmissionInformation::new(length, t as u16, source_blocks, 1, 8)
                    .serialize(),
                raw_hash: [4; 32],
                encoded_hash: [4; 32],
                extensions: vec![],
            };
            Af2Frame {
                frame_type: FrameType::ObjectMeta,
                object_id: meta.recompute_object_id(),
                sbn: 0,
                esi: 0,
                body: meta.encode().unwrap(),
                t,
            }
        };
        let mut receiver = Af2Receiver::new();
        assert_eq!(
            receiver.ingest(&root_frame).unwrap(),
            IngestEvent::RootLocked
        );
        // Only a matching, validated META may bring back a spilled equation.
        // Repeat with a corrupted byte, different metadata and a closed file.
        for mode in ["ok", "corrupt", "changed", "failed", "relock"] {
            let mut file = tempfile::tempfile().unwrap();
            let mut rx = Af2Receiver::new();
            let backend = if mode == "failed" {
                std::fs::File::open("Cargo.toml").unwrap()
            } else {
                file.try_clone().unwrap()
            };
            rx.set_symbol_scratch(Box::new(backend));
            rx.ingest(&root_frame).unwrap();
            let mut meta = make_meta(0, SMALL_ENCODED_SIZE, 1);
            let symbol = Af2Frame {
                frame_type: FrameType::Symbol,
                body: vec![0; t],
                ..make_meta(0, SMALL_ENCODED_SIZE, 1)
            }
            .to_bytes()
            .unwrap();
            rx.ingest(&meta.to_bytes().unwrap()).unwrap();
            assert_eq!(rx.ingest(&symbol).unwrap(), IngestEvent::SymbolAccepted);
            let before = rx.progress_bytes();
            for index in 1..=MAX_ACTIVE_CHUNK_DECODERS as u32 {
                rx.ingest(&make_meta(index, SMALL_ENCODED_SIZE, 1).to_bytes().unwrap())
                    .unwrap();
            }
            assert!(rx.chunk_decoders.iter().all(|slot| slot.index != 0));
            assert_eq!(rx.ingest(&symbol).unwrap(), IngestEvent::Dropped);
            assert_eq!(
                rx.progress_bytes(),
                if mode == "failed" { (0, 0) } else { before }
            );
            match mode {
                "corrupt" => assert!(SymbolScratch::write_at(&mut file, 5, &[1])),
                "changed" => {
                    // raw_hash is not covered by object_id. Still require a full match.
                    let mut record = ObjectMetaRecord::parse(&meta.body).unwrap();
                    record.raw_hash[0] ^= 1;
                    meta.body = record.encode().unwrap();
                }
                "relock" => {
                    let mut switched = root.clone();
                    switched.manifest_object_id[0] ^= 1;
                    let mut frame = Af2Frame::from_bytes(&root_frame).unwrap();
                    frame.body = switched.encode().unwrap();
                    rx.ingest(&frame.to_bytes().unwrap()).unwrap();
                }
                _ => {}
            }
            rx.ingest(&meta.to_bytes().unwrap()).unwrap();
            assert_eq!(
                rx.ingest(&symbol).unwrap(),
                if mode == "ok" {
                    IngestEvent::SymbolDuplicate
                } else {
                    IngestEvent::SymbolAccepted
                },
                "{mode}"
            );
            assert_eq!(rx.progress_bytes(), before);
        }

        let last_small_index = CHUNK_COUNT - 2;
        for index in 0..last_small_index {
            let frame = make_meta(index, SMALL_ENCODED_SIZE, 1).to_bytes().unwrap();
            assert!(matches!(
                receiver.ingest(&frame).unwrap(),
                IngestEvent::MetaBound { .. }
            ));
        }
        let first_symbol = Af2Frame {
            frame_type: FrameType::Symbol,
            body: vec![0; t],
            ..make_meta(0, SMALL_ENCODED_SIZE, 1)
        }
        .to_bytes()
        .unwrap();
        assert_eq!(
            receiver.ingest(&first_symbol).unwrap(),
            IngestEvent::SymbolAccepted
        );
        // A shorter-than-RAW descriptor with a consistent object ID must
        // neither replace the live decoder nor erase its progress.
        let live = receiver.progress_bytes();
        assert!(live.1 > 0);
        let mut impossible = make_meta(0, SMALL_ENCODED_SIZE, 1);
        let mut bad = ObjectMetaRecord::parse(&impossible.body).unwrap();
        bad.codec_id = CODEC_RAW;
        impossible.object_id = bad.recompute_object_id();
        impossible.body = bad.encode().unwrap();
        assert_eq!(
            receiver.ingest(&impossible.to_bytes().unwrap()).unwrap(),
            IngestEvent::MetaRejected
        );
        assert_eq!(receiver.progress_bytes(), live);
        let repeated_meta = make_meta(1, SMALL_ENCODED_SIZE, 1).to_bytes().unwrap();
        assert_eq!(
            receiver.ingest(&repeated_meta).unwrap(),
            IngestEvent::Dropped
        );
        let next_meta = make_meta(last_small_index, SMALL_ENCODED_SIZE, 1)
            .to_bytes()
            .unwrap();
        assert!(matches!(
            receiver.ingest(&next_meta).unwrap(),
            IngestEvent::MetaBound { .. }
        ));
        let indices = |rx: &Af2Receiver| {
            rx.chunk_decoders
                .iter()
                .map(|slot| slot.index)
                .collect::<Vec<_>>()
        };
        let after_slot_eviction: Vec<_> =
            (2..last_small_index).chain([0, last_small_index]).collect();
        assert_eq!(indices(&receiver), after_slot_eviction);
        assert_eq!(
            receiver.ingest(&first_symbol).unwrap(),
            IngestEvent::SymbolDuplicate
        );
        assert_eq!(indices(&receiver), after_slot_eviction);

        // At the smallest wire T, the largest legal object must still fit.
        // It evicts several older slots even though only one new slot is needed.
        let largest = make_meta(CHUNK_COUNT - 1, 32 << 20, 255)
            .to_bytes()
            .unwrap();
        assert!(matches!(
            receiver.ingest(&largest).unwrap(),
            IngestEvent::MetaBound { .. }
        ));
        let after_budget_eviction = indices(&receiver);
        assert!(after_budget_eviction.len() < after_slot_eviction.len());
        assert!(after_slot_eviction
            .ends_with(&after_budget_eviction[..after_budget_eviction.len() - 1]));
        assert!(after_budget_eviction.ends_with(&[0, last_small_index, CHUNK_COUNT - 1]));
        assert!(
            receiver
                .chunk_decoders
                .iter()
                .map(|slot| slot.reserved_bytes)
                .sum::<u64>()
                <= CHUNK_DECODER_BUDGET_BYTES
        );
    }

    #[test]
    fn meta_object_id_binding_rejects_spoofed_frames() {
        let data = vec![9u8; 2000];
        let bc = build_broadcast(&data, 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        let _ = rx.ingest(&bc.root_frame).unwrap();
        // Tamper the META's frame object id: recomputation must catch it.
        let mut spoofed = bc.manifest_meta_frame.clone();
        spoofed[4] ^= 0xFF;
        // Fix the frame CRC so only the id binding fails.
        let crc = crc32fast::Hasher::new();
        let mut h = crc;
        h.update(&spoofed[..spoofed.len() - 4]);
        let fixed = h.finalize();
        let n = spoofed.len();
        spoofed[n - 4..].copy_from_slice(&fixed.to_be_bytes());
        assert_eq!(rx.ingest(&spoofed).unwrap(), IngestEvent::MetaRejected); // id mismatch w/ transfer → dropped at binding stage
    }

    #[test]
    fn mismatch_relock_requires_three_consistent_roots() {
        let data = vec![1u8; 1000];
        let bc = build_broadcast(&data, 1 << 20, 1024);
        let other = build_broadcast(&vec![2u8; 1000], 1 << 20, 1024);
        let other_object_id = Af2Frame::from_bytes(&other.root_frame).unwrap().object_id;
        let mut rx = Af2Receiver::new();
        let _ = rx.ingest(&bc.root_frame).unwrap();
        assert_eq!(
            rx.ingest(&other.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 1 }
        );
        assert_eq!(
            rx.ingest(&other.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 2 }
        );
        // Data frames never trigger a re-lock.
        assert_eq!(
            rx.ingest(&other.manifest_symbol_frames[0]).unwrap(),
            IngestEvent::Dropped
        );
        assert_eq!(rx.ingest(&other.root_frame).unwrap(), IngestEvent::Relocked);
        assert_eq!(rx.root().map(RootRecord::transfer), Some(other_object_id));
        // The threshold-crossing ROOT is the lock; another copy is a duplicate.
        assert_eq!(rx.ingest(&other.root_frame).unwrap(), IngestEvent::Dropped);
    }

    #[test]
    fn repeated_genuine_root_recovers_from_same_transfer_poison() {
        let data = vec![1u8; 1000];
        let bc = build_broadcast(&data, 1 << 20, 1024);
        let frame = Af2Frame::from_bytes(&bc.root_frame).unwrap();
        let mut poisoned = RootRecord::parse(&frame.body).unwrap();
        // Transfer ID does not include total_raw_size directly, so this models
        // a validly encoded first ROOT with the right ID but poisoned geometry.
        poisoned.total_raw_size = 999;
        let poisoned_frame = Af2Frame {
            body: poisoned.encode().unwrap(),
            ..frame
        }
        .to_bytes()
        .unwrap();

        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&poisoned_frame).unwrap(), IngestEvent::RootLocked);
        assert_eq!(
            rx.ingest(&bc.manifest_meta_frame).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_MANIFEST,
                object_index: 0
            }
        );
        let mut geometry_rejected = false;
        for symbol in &bc.manifest_symbol_frames {
            if rx.ingest(symbol).unwrap() == IngestEvent::ChunkRejected {
                geometry_rejected = true;
                break;
            }
        }
        assert!(
            geometry_rejected,
            "ROOT/Manifest geometry mismatch must fail"
        );

        assert_eq!(
            rx.ingest(&bc.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 1 }
        );
        assert_eq!(
            rx.ingest(&bc.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 2 }
        );
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::Relocked);
        assert_eq!(rx.root().unwrap().total_raw_size, data.len() as u64);
    }

    #[test]
    fn pre_meta_symbols_are_buffered_and_replayed_on_chunk_meta() {
        let mut s = 0x1357_2468u32;
        let data: Vec<u8> = (0..20_000)
            .map(|_| {
                s ^= s << 13;
                s ^= s >> 17;
                s ^= s << 5;
                (s >> 24) as u8
            })
            .collect();
        let bc = build_broadcast(&data, 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);
        rx.ingest(&bc.manifest_meta_frame).unwrap();
        for f in &bc.manifest_symbol_frames {
            rx.ingest(f).unwrap();
        }
        assert!(rx.manifest().is_some());

        // Feed the first 4 chunk symbols BEFORE CHUNK_META arrives (simulating
        // missed preamble slots 0, 4, 7). They return Dropped externally, but
        // are retained in the bounded 64-slot Pre-META ring.
        assert!(bc.chunk_symbol_frames.len() >= 10);
        for f in &bc.chunk_symbol_frames[..4] {
            assert_eq!(rx.ingest(f).unwrap(), IngestEvent::Dropped);
        }
        assert_eq!(
            rx.ingest(&bc.chunk_meta_frames[0]).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_CHUNK,
                object_index: 0
            }
        );
        // Feed remaining symbols [4..] — the first 4 don't need to be resent!
        let mut recovered = None;
        for f in &bc.chunk_symbol_frames[4..] {
            if let IngestEvent::ChunkReady { index, raw } = rx.ingest(f).unwrap() {
                recovered = Some((index, raw));
            }
        }
        let (idx, raw) = recovered.expect("chunk must recover using pre-META buffered symbols");
        assert_eq!(idx, 0);
        assert_eq!(raw, data);
    }

    #[test]
    fn inline_fec_completes_micro_transfer_and_debounces_foreign_relock() {
        use crate::id::KIND_FILE;
        use crate::sender::{Af2Sender, SenderConfig};
        let mut s1 = 0xDEAD_BEEFu32;
        let payload: Vec<u8> = (0..12_000)
            .map(|_| {
                s1 ^= s1 << 13;
                s1 ^= s1 >> 17;
                s1 ^= s1 << 5;
                (s1 >> 16) as u8
            })
            .collect();
        let mut tx = Af2Sender::new(
            vec![(KIND_FILE, "micro.bin".into(), payload.clone())],
            SenderConfig {
                symbol_size: 1440,
                chunk_raw_size: 1 << 20,
                redundancy_pct: 25,
            },
        )
        .unwrap();
        tx.enable_inline_fec();
        assert!(tx.is_inline());

        let mut s2 = 0x9E37_79B9u32;
        let other: Vec<u8> = (0..8_000)
            .map(|_| {
                s2 ^= s2 << 13;
                s2 ^= s2 >> 17;
                s2 ^= s2 << 5;
                (s2 >> 16) as u8
            })
            .collect();
        let mut tx_b = Af2Sender::new(
            vec![(KIND_FILE, "other.bin".into(), other.clone())],
            SenderConfig {
                symbol_size: 1440,
                chunk_raw_size: 1 << 20,
                redundancy_pct: 25,
            },
        )
        .unwrap();
        tx_b.enable_inline_fec();

        let mut rx = Af2Receiver::new();
        let mut got = None;
        for i in 0..32 {
            let f = tx.next_frame().unwrap();
            assert_eq!(Af2Frame::from_bytes(&f).unwrap().frame_type, FrameType::InlineFec);
            if i % 5 == 0 {
                continue; // drop 20% of frames
            }
            if let IngestEvent::InlineComplete { index, raw, relocked } = rx.ingest(&f).unwrap() {
                assert_eq!(index, 0);
                assert!(!relocked);
                got = Some(raw);
                break;
            }
        }
        assert_eq!(got.as_deref(), Some(payload.as_slice()));

        // Foreign INLINE_FEC debounces 3 frames then relocks and completes.
        let mut got_b = None;
        for i in 0..32 {
            let f = tx_b.next_frame().unwrap();
            let ev = rx.ingest(&f).unwrap();
            if i == 0 {
                assert_eq!(ev, IngestEvent::RootMismatch { streak: 1 });
            } else if i == 1 {
                assert_eq!(ev, IngestEvent::RootMismatch { streak: 2 });
            } else if let IngestEvent::InlineComplete { index, raw, relocked } = ev {
                assert_eq!(index, 0);
                assert!(relocked);
                got_b = Some(raw);
                break;
            }
        }
        assert_eq!(got_b.as_deref(), Some(other.as_slice()));
    }

    #[test]
    fn sweep_info_tlv_updates_telemetry_without_evicting_live_decoder() {
        use crate::id::KIND_FILE;
        use crate::sender::{Af2Sender, SenderConfig};
        let mut seed = 0xCAFE_BABEu32;
        let data: Vec<u8> = (0..(2 * (1 << 20) + 50_000))
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                seed as u8
            })
            .collect();
        let mut tx = Af2Sender::new(
            vec![(KIND_FILE, "multi.bin".into(), data)],
            SenderConfig {
                symbol_size: 1440,
                chunk_raw_size: 1 << 20,
                redundancy_pct: 5,
            },
        )
        .unwrap();
        let mut rx = Af2Receiver::new();
        // Receive chunk 0 partially in Epoch 1, skip chunk 1 & 2, verify Epoch 2 META keeps chunk 0 symbols.
        let mut seen_epoch2 = false;
        let mut chunk0_sym_before_e2 = 0usize;
        for _ in 0..8000 {
            let f = tx.next_frame().unwrap();
            let parsed = Af2Frame::from_bytes(&f).unwrap();
            let cur = tx.current_chunk_index();
            if tx.epoch() == 1 && cur == Some(0) && parsed.frame_type.is_symbol() && chunk0_sym_before_e2 > 20 {
                continue; // leave chunk 0 incomplete in Epoch 1
            }
            if tx.epoch() == 2 {
                seen_epoch2 = true;
            }
            let ev = rx.ingest(&f).unwrap();
            if tx.epoch() == 1 && cur == Some(0) && matches!(ev, IngestEvent::SymbolAccepted) {
                chunk0_sym_before_e2 += 1;
            }
            if seen_epoch2 && cur == Some(0) && rx.sender_epoch() == Some(2) {
                assert_eq!(rx.observed_sender_chunk(), Some(0));
                assert!(!rx.chunk_decoders.is_empty());
                return;
            }
        }
        panic!("did not observe Epoch 2 sweep info TLV");
    }

    #[test]
    fn verified_manifest_rejects_conflicting_same_transfer_roots() {
        let data = vec![1u8; 1000];
        let bc = build_broadcast(&data, 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        rx.ingest(&bc.root_frame).unwrap();
        rx.ingest(&bc.manifest_meta_frame).unwrap();
        for symbol in &bc.manifest_symbol_frames {
            rx.ingest(symbol).unwrap();
        }
        assert!(rx.manifest_done);
        rx.ingest(&bc.chunk_meta_frames[0]).unwrap();
        for symbol in &bc.chunk_symbol_frames {
            rx.ingest(symbol).unwrap();
        }
        assert!(rx.chunk_done.contains(&0));
        let original_root = rx.root().unwrap().clone();

        let frame = Af2Frame::from_bytes(&bc.root_frame).unwrap();
        let mut conflicting = original_root.clone();
        conflicting.total_raw_size -= 1;
        let conflicting_frame = Af2Frame {
            body: conflicting.encode().unwrap(),
            ..frame
        }
        .to_bytes()
        .unwrap();
        for _ in 0..MISMATCH_RELOCK_THRESHOLD * 2 {
            assert_eq!(
                rx.ingest(&conflicting_frame).unwrap(),
                IngestEvent::RootMismatch { streak: 0 }
            );
        }
        assert_eq!(rx.root(), Some(&original_root));
        assert!(rx.manifest_done);
        assert!(rx.chunk_done.contains(&0));
        assert!(rx.verify_chunk(0, &data));
        assert!(rx.verify_final_stream(&data).is_ok());
        assert!(rx.same_transfer_conflict.is_none());

        let rebroadcast = build_broadcast(&data, 1 << 20, 2048);
        assert_eq!(
            rx.ingest(&rebroadcast.root_frame).unwrap(),
            IngestEvent::InstanceSwitched
        );
        assert_eq!(rx.symbol_size(), 2048);
        assert!(rx.manifest_done);
        assert!(rx.chunk_done.contains(&0));
        assert!(rx.verify_final_stream(&data).is_ok());

        let other = build_broadcast(&vec![2u8; 1000], 1 << 20, 2048);
        for streak in 1..MISMATCH_RELOCK_THRESHOLD {
            assert_eq!(
                rx.ingest(&other.root_frame).unwrap(),
                IngestEvent::RootMismatch { streak }
            );
        }
        assert_eq!(rx.ingest(&other.root_frame).unwrap(), IngestEvent::Relocked);
        assert_eq!(rx.root().unwrap().transfer(), other.tid);
    }

    #[test]
    fn manifest_meta_must_match_root_object_id() {
        let bc = build_broadcast(&vec![3u8; 1000], 1 << 20, 1024);
        let frame = Af2Frame::from_bytes(&bc.root_frame).unwrap();
        let mut root = RootRecord::parse(&frame.body).unwrap();
        root.manifest_object_id = [0xA5; 16];
        let root_frame = Af2Frame {
            body: root.encode().unwrap(),
            ..frame
        }
        .to_bytes()
        .unwrap();
        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&root_frame).unwrap(), IngestEvent::RootLocked);
        assert_eq!(
            rx.ingest(&bc.manifest_meta_frame).unwrap(),
            IngestEvent::MetaRejected
        );
    }

    #[test]
    fn v1_frames_are_fail_closed_rejected() {
        let mut rx = Af2Receiver::new();
        // A v1 ET data frame (magic 'ET').
        let mut v1_bytes = vec![0u8; 84];
        v1_bytes[0] = 0x45;
        v1_bytes[1] = 0x54;
        v1_bytes[2] = 1;
        assert_eq!(rx.ingest(&v1_bytes).unwrap(), IngestEvent::Dropped);
        // The rejection is surfaced (F2): hosts show "peer version too old"
        // from the snapshot counter instead of dropping silently.
        assert_eq!(rx.legacy_peer_frames(), 1);
        // Non-v1 garbage does NOT trip the legacy counter.
        let mut junk = vec![0xFFu8; 84];
        junk[0] = 0x12;
        junk[1] = 0x34;
        assert_eq!(rx.ingest(&junk).unwrap(), IngestEvent::Dropped);
        assert_eq!(rx.legacy_peer_frames(), 1);
    }

    fn reframe_with_fixed_crc(frame: &mut [u8]) {
        let mut h = crc32fast::Hasher::new();
        h.update(&frame[..frame.len() - 4]);
        let crc = h.finalize();
        let n = frame.len();
        frame[n - 4..].copy_from_slice(&crc.to_be_bytes());
    }

    #[test]
    fn alternating_foreign_roots_do_not_relock() {
        let bc = build_broadcast(&vec![1u8; 1000], 1 << 20, 1024);
        let other1 = build_broadcast(&vec![2u8; 1000], 1 << 20, 1024);
        let other2 = build_broadcast(&vec![3u8; 1000], 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        let _ = rx.ingest(&bc.root_frame).unwrap();
        // Two foreign streams alternating forever: each new one resets the
        // other's streak, so neither may ever accumulate 3 consistent ROOTs.
        for _ in 0..10 {
            let _ = rx.ingest(&other1.root_frame).unwrap();
            let _ = rx.ingest(&other2.root_frame).unwrap();
        }
        // Still locked to the original transfer: its ROOT is a consistent
        // duplicate (Dropped), not a fresh lock (RootLocked).
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::Dropped);
    }

    #[test]
    fn foreign_roots_must_match_full_record_and_t_to_relock() {
        let bc = build_broadcast(&vec![1u8; 1000], 1 << 20, 1024);
        let foreign = build_broadcast(&vec![2u8; 1000], 1 << 20, 1024);

        // Transfer ID binds manifest_hash + chunk_raw_size, but not every ROOT
        // field. Craft a second legal record with the same Transfer ID and a
        // conflicting content identity, plus a third candidate with another T.
        let foreign_frame = Af2Frame::from_bytes(&foreign.root_frame).unwrap();
        let mut conflicting_root = RootRecord::parse(&foreign_frame.body).unwrap();
        conflicting_root.content_id[0] ^= 0xFF;
        let conflicting_frame = Af2Frame {
            body: conflicting_root.encode().unwrap(),
            ..Af2Frame::from_bytes(&foreign.root_frame).unwrap()
        }
        .to_bytes()
        .unwrap();
        let different_t_frame = Af2Frame {
            t: 2048,
            ..Af2Frame::from_bytes(&foreign.root_frame).unwrap()
        }
        .to_bytes()
        .unwrap();

        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);
        for candidate in [&foreign.root_frame, &conflicting_frame, &different_t_frame] {
            assert_eq!(
                rx.ingest(candidate).unwrap(),
                IngestEvent::RootMismatch { streak: 1 }
            );
        }
        assert_eq!(
            rx.ingest(&foreign.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 1 }
        );
        assert_eq!(
            rx.ingest(&foreign.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 2 }
        );
        assert_eq!(
            rx.ingest(&foreign.root_frame).unwrap(),
            IngestEvent::Relocked
        );
    }

    #[test]
    fn genuine_root_breaks_foreign_relock_streak() {
        let bc = build_broadcast(&vec![1u8; 1000], 1 << 20, 1024);
        let other = build_broadcast(&vec![2u8; 1000], 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);
        assert_eq!(
            rx.ingest(&other.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 1 }
        );
        assert_eq!(
            rx.ingest(&other.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 2 }
        );

        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::Dropped);
        assert_eq!(
            rx.ingest(&other.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 1 }
        );
    }

    #[test]
    fn distinct_root_candidate_classes_break_each_others_streaks() {
        let bc = build_broadcast(&vec![1u8; 1000], 1 << 20, 1024);
        let foreign = build_broadcast(&vec![2u8; 1000], 1 << 20, 1024);
        let frame = Af2Frame::from_bytes(&bc.root_frame).unwrap();
        let mut conflict = RootRecord::parse(&frame.body).unwrap();
        conflict.total_raw_size = 999;
        let conflict_frame = Af2Frame {
            body: conflict.encode().unwrap(),
            ..frame
        }
        .to_bytes()
        .unwrap();

        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);
        let _ = rx.ingest(&foreign.root_frame).unwrap();
        let _ = rx.ingest(&foreign.root_frame).unwrap();
        assert_eq!(
            rx.ingest(&conflict_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 1 }
        );
        assert_eq!(
            rx.ingest(&foreign.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 1 }
        );

        let _ = rx.ingest(&conflict_frame).unwrap();
        let _ = rx.ingest(&conflict_frame).unwrap();
        assert_eq!(
            rx.ingest(&foreign.root_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 1 }
        );
        assert_eq!(
            rx.ingest(&conflict_frame).unwrap(),
            IngestEvent::RootMismatch { streak: 1 }
        );
    }

    #[test]
    fn manifest_verify_failure_unfreezes_and_allows_rebind() {
        let bc = build_broadcast(&vec![7u8; 4000], 1 << 20, 1024);
        // Corrupt EVERY manifest symbol (source + repair, CRCs fixed up) so
        // the decoder is guaranteed to complete on wrong bytes — good repair
        // symbols would otherwise heal a single corrupted source symbol.
        // The flipped byte sits inside the real manifest data area: the tail
        // of a symbol is zero padding that the decoder truncates away.
        let bad_frames: Vec<Vec<u8>> = bc
            .manifest_symbol_frames
            .iter()
            .map(|f| {
                let mut bad = f.clone();
                bad[crate::frame::HEADER_SIZE + 100] ^= 0xFF;
                reframe_with_fixed_crc(&mut bad);
                bad
            })
            .collect();
        let mut rx = Af2Receiver::new();
        let _ = rx.ingest(&bc.root_frame).unwrap();
        assert_eq!(
            rx.ingest(&bc.manifest_meta_frame).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_MANIFEST,
                object_index: 0
            }
        );
        for f in &bad_frames {
            let _ = rx.ingest(f).unwrap();
        }
        assert!(
            rx.manifest().is_none(),
            "corrupted manifest must not verify"
        );
        // Before the unfreeze fix this META was dropped forever (deadlock).
        assert_eq!(
            rx.ingest(&bc.manifest_meta_frame).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_MANIFEST,
                object_index: 0
            }
        );
        let mut ready = false;
        for f in &bc.manifest_symbol_frames {
            if matches!(rx.ingest(f).unwrap(), IngestEvent::ManifestReady) {
                ready = true;
            }
        }
        assert!(ready, "manifest must recover after a fresh bind");
    }

    #[test]
    fn manifest_meta_with_nonzero_object_index_is_dropped() {
        let bc = build_broadcast(&vec![5u8; 1000], 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        let _ = rx.ingest(&bc.root_frame).unwrap();
        // Self-consistent MANIFEST record (binding recomputation passes)
        // carrying object_index = 1: the role forces index 0, so it must be
        // dropped — not bound to a decoder that can never be fed.
        let bad_oid = crate::id::object_id(
            &bc.tid,
            ROLE_MANIFEST,
            1,
            CODEC_RAW,
            FEC_ID_RAPTORQ,
            &bc.manifest_oti,
            &bc.manifest_hash,
        );
        let bad_meta = ObjectMetaRecord {
            role: ROLE_MANIFEST,
            transfer_id: bc.tid,
            object_index: 1,
            codec_id: CODEC_RAW,
            fec_id: FEC_ID_RAPTORQ,
            oti: bc.manifest_oti,
            raw_hash: bc.manifest_hash,
            encoded_hash: bc.manifest_hash,
            extensions: vec![],
        };
        let frame = Af2Frame {
            frame_type: FrameType::ObjectMeta,
            object_id: bad_oid,
            sbn: 0,
            esi: 0,
            body: bad_meta.encode().unwrap(),
            t: 1024,
        }
        .to_bytes()
        .unwrap();
        assert_eq!(rx.ingest(&frame).unwrap(), IngestEvent::Dropped);
    }

    #[test]
    fn instance_switch_accepts_new_broadcast_instance() {
        // §6: a same-transfer re-broadcast with a new T yields a new
        // manifest_object_id (OTI is part of the object id). The receiver must
        // accept the new instance, keep the chunk ledger, drop unfinished
        // decoders, and re-bind T — not wedge on the frozen first META.
        let data = vec![4u8; 3000];
        let bc_t1024 = build_broadcast(&data, 1 << 20, 1024);
        let bc_t2048 = build_broadcast(&data, 1 << 20, 2048);
        assert_eq!(
            bc_t1024.tid, bc_t2048.tid,
            "same manifest + chunk size ⇒ same transfer id"
        );
        let mut rx = Af2Receiver::new();
        assert_eq!(
            rx.ingest(&bc_t1024.root_frame).unwrap(),
            IngestEvent::RootLocked
        );
        assert_eq!(rx.symbol_size(), 1024);
        // Old-instance META binds first and freezes.
        assert!(matches!(
            rx.ingest(&bc_t1024.manifest_meta_frame).unwrap(),
            IngestEvent::MetaBound { .. }
        ));
        // The new instance's ROOT switches (same semantics, new manifest oid).
        assert_eq!(
            rx.ingest(&bc_t2048.root_frame).unwrap(),
            IngestEvent::InstanceSwitched
        );
        assert_eq!(rx.symbol_size(), 2048);
        // Old-T frames are now dropped; new-instance META binds cleanly.
        assert_eq!(
            rx.ingest(&bc_t1024.manifest_meta_frame).unwrap(),
            IngestEvent::Dropped
        );
        assert!(matches!(
            rx.ingest(&bc_t2048.manifest_meta_frame).unwrap(),
            IngestEvent::MetaBound { .. }
        ));
        let mut ready = false;
        for f in &bc_t2048.manifest_symbol_frames {
            if matches!(rx.ingest(f).unwrap(), IngestEvent::ManifestReady) {
                ready = true;
            }
        }
        assert!(ready, "manifest must decode from the new instance");
    }

    #[test]
    fn same_t_chunk_reencoding_replaces_stale_decoder() {
        // Changing only the chunk codec/encoded bytes leaves the Manifest and
        // its object id unchanged. The chunk's new META must therefore replace
        // a stale same-index decoder without waiting for a ROOT instance switch.
        let data = vec![0x41u8; 64 << 10];
        let t = 1024;
        let bc = build_broadcast(&data, 1 << 20, t);
        let new_meta_frame = &bc.chunk_meta_frames[0];
        let new_meta_parsed = Af2Frame::from_bytes(new_meta_frame).unwrap();
        let new_record = ObjectMetaRecord::parse(&new_meta_parsed.body).unwrap();
        assert_ne!(new_record.codec_id, CODEC_RAW, "fixture must compress");

        // Old instance of chunk 0: same Transfer/T/raw bytes, but RAW encoding.
        let (old_meta_obj, _old_symbols) = raptorq_encode_object(&data, t);
        let old_encoded_hash = hash(&data);
        let old_oid = crate::id::object_id(
            &bc.tid,
            ROLE_CHUNK,
            0,
            CODEC_RAW,
            FEC_ID_RAPTORQ,
            &old_meta_obj.oti_bytes,
            &old_encoded_hash,
        );
        let old_record = ObjectMetaRecord {
            role: ROLE_CHUNK,
            transfer_id: bc.tid,
            object_index: 0,
            codec_id: CODEC_RAW,
            fec_id: FEC_ID_RAPTORQ,
            oti: old_meta_obj.oti_bytes,
            raw_hash: hash(&data),
            encoded_hash: old_encoded_hash,
            extensions: vec![],
        };
        let old_meta_frame = Af2Frame {
            frame_type: FrameType::ObjectMeta,
            object_id: old_oid,
            sbn: 0,
            esi: 0,
            body: old_record.encode().unwrap(),
            t,
        }
        .to_bytes()
        .unwrap();

        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);
        assert!(matches!(
            rx.ingest(&old_meta_frame).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_CHUNK,
                object_index: 0
            }
        ));
        assert!(matches!(
            rx.ingest(new_meta_frame).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_CHUNK,
                object_index: 0
            }
        ));

        let mut recovered = None;
        for frame in &bc.chunk_symbol_frames {
            if let IngestEvent::ChunkReady { raw, .. } = rx.ingest(frame).unwrap() {
                recovered = Some(raw);
                break;
            }
        }
        assert_eq!(recovered.as_deref(), Some(data.as_slice()));
    }

    #[test]
    fn foreign_root_with_different_t_can_relock() {
        // A receiver locked at T=1024 must still be able to re-lock onto a
        // foreign transfer broadcasting at another T (e.g. the adjacent
        // sender changed settings). The T filter may not gate ROOT frames.
        let bc = build_broadcast(&vec![1u8; 1000], 1 << 20, 1024);
        let other = build_broadcast(&vec![2u8; 1000], 1 << 20, 2048);
        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);
        assert!(matches!(
            rx.ingest(&other.root_frame).unwrap(),
            IngestEvent::RootMismatch { .. }
        ));
        assert!(matches!(
            rx.ingest(&other.root_frame).unwrap(),
            IngestEvent::RootMismatch { .. }
        ));
        assert_eq!(rx.ingest(&other.root_frame).unwrap(), IngestEvent::Relocked);
        assert_eq!(rx.symbol_size(), 2048, "T re-binds on the re-locking ROOT");
        assert_eq!(rx.ingest(&other.root_frame).unwrap(), IngestEvent::Dropped);
    }

    #[test]
    fn stray_foreign_t_frame_before_lock_does_not_wedge() {
        // The very first decoded frame may be a stray symbol from a DIFFERENT
        // broadcast (another T). Locking T onto it must be impossible: T is
        // only bound at ROOT lock.
        let bc = build_broadcast(&vec![1u8; 1000], 1 << 20, 1024);
        let other = build_broadcast(&vec![2u8; 1000], 1 << 20, 2048);
        let mut rx = Af2Receiver::new();
        assert_eq!(
            rx.ingest(&other.manifest_symbol_frames[0]).unwrap(),
            IngestEvent::Dropped
        );
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);
        assert_eq!(rx.symbol_size(), 1024);
    }

    #[test]
    fn resume_restores_ledger_and_lock() {
        let data: Vec<u8> = (0..4000u32).map(|i| (i % 251) as u8).collect();
        let bc = build_broadcast(&data, 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        assert_eq!(
            rx.resume(&bc.root_frame, &[0, 7]).expect("resume"),
            1,
            "out-of-range index ignored"
        );
        assert_eq!(rx.symbol_size(), 1024, "T bound from the stored ROOT");
        // The ledger's completed chunk is ignored cheaply on replay.
        assert_eq!(
            rx.ingest(&bc.chunk_meta_frames[0]).unwrap(),
            IngestEvent::Dropped
        );
        // The manifest still decodes and binds.
        assert!(matches!(
            rx.ingest(&bc.manifest_meta_frame).unwrap(),
            IngestEvent::MetaBound { .. }
        ));
        let mut ready = false;
        for f in &bc.manifest_symbol_frames {
            if matches!(rx.ingest(f).unwrap(), IngestEvent::ManifestReady) {
                ready = true;
            }
        }
        assert!(ready);
        // Late resume into a live session: the SAME transfer's ledger merges
        // (index 0 was already applied above → zero novel bits); a foreign
        // transfer stays refused (covered by late_resume_merges… below).
        assert_eq!(rx.resume(&bc.root_frame, &[0]).unwrap(), 0);
        // Resuming with a non-ROOT stored frame is refused.
        let mut rx2 = Af2Receiver::new();
        assert!(rx2.resume(&bc.manifest_meta_frame, &[]).is_err());
    }

    #[test]
    fn resumed_chunk_failing_reverify_is_invalidated_and_healed() {
        // §12 crash-gap semantics: a host crash after a chunk was pwrite'd
        // (or bit rot) leaves the ledger bit intact while the spill bytes are
        // wrong. On recovery the host re-verifies every resumed bit against
        // the manifest; a mismatch must fail verify_chunk, be invalidated,
        // and be re-supplied by a later epoch — never left as "done".
        let data: Vec<u8> = (0..((1 << 20) + 4000u32))
            .map(|i| (i % 251) as u8)
            .collect();
        let bc = build_broadcast(&data, 1 << 20, 1024);

        // Phase 1 ("before the crash"): chunk 0 completes cleanly.
        let mut rx1 = Af2Receiver::new();
        rx1.ingest(&bc.root_frame).unwrap();
        rx1.ingest(&bc.chunk_meta_frames[0]).unwrap();
        let mut raw0 = Vec::new();
        for f in &bc.chunk_symbol_frames {
            if let IngestEvent::ChunkReady { index, raw } = rx1.ingest(f).unwrap() {
                if index == 0 {
                    raw0 = raw;
                    break;
                }
            }
        }
        assert!(!raw0.is_empty(), "chunk 0 must complete before the crash");

        // Phase 2 ("recovery"): a fresh session resumes from the stored ROOT
        // + completed bits (what Af2LedgerStore.loadMostRecent hands over).
        let mut rx2 = Af2Receiver::new();
        assert!(rx2.resume(&bc.root_frame, &[0]).is_ok());
        rx2.ingest(&bc.manifest_meta_frame).unwrap();
        for f in &bc.manifest_symbol_frames {
            rx2.ingest(f).unwrap();
        }
        // The spill bytes came back corrupted (crash mid-pwrite / torn tail):
        // re-verification fails, the ledger bit is invalidated.
        let mut corrupted = raw0.clone();
        corrupted[0] ^= 0xFF;
        assert!(
            !rx2.verify_chunk(0, &corrupted),
            "corrupted spill must fail manifest-bound re-verification"
        );
        assert!(rx2.invalidate_chunk(0), "resumed bit must be dropped");
        assert!(
            !rx2.invalidate_chunk(0),
            "double invalidation of a cleared bit must report false"
        );

        // Phase 3: a later epoch re-supplies chunk 0; the healed receiver
        // accepts it and the clean bytes verify against the manifest.
        rx2.ingest(&bc.chunk_meta_frames[0]).unwrap();
        let mut healed = None;
        for f in &bc.chunk_symbol_frames {
            if let IngestEvent::ChunkReady { index, raw } = rx2.ingest(f).unwrap() {
                if index == 0 {
                    healed = Some(raw);
                    break;
                }
            }
        }
        assert_eq!(healed.expect("chunk 0 must be re-received"), raw0);
        assert!(
            rx2.verify_chunk(0, &raw0),
            "re-verified chunk must pass the manifest table"
        );
    }

    #[test]
    fn verify_final_stream_end_to_end() {
        // Full receive → reassemble → §13 ⑧⑨ gate passes; any tamper fails.
        // build_broadcast tags the entry UTF8_TEXT, so the payload must be
        // valid UTF-8 for the clean pass (ASCII here).
        let data: Vec<u8> = (0..5000u32).map(|i| b'a' + (i % 26) as u8).collect();
        let bc = build_broadcast(&data, 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        rx.ingest(&bc.root_frame).unwrap();
        rx.ingest(&bc.manifest_meta_frame).unwrap();
        for f in &bc.manifest_symbol_frames {
            rx.ingest(f).unwrap();
        }
        rx.ingest(&bc.chunk_meta_frames[0]).unwrap();
        for f in &bc.chunk_symbol_frames {
            rx.ingest(f).unwrap();
        }
        // verify_final_stream needs root+manifest only; pass the exact stream.
        rx.verify_final_stream(&data)
            .expect("clean stream must verify");
        let mut tampered = data.clone();
        tampered[0] ^= 0xFF;
        assert_eq!(
            rx.verify_final_stream(&tampered),
            Err(FinalizeError::EntryHash { index: 0 })
        );
        let short = data[..data.len() - 1].to_vec();
        assert!(matches!(
            rx.verify_final_stream(&short),
            Err(FinalizeError::Length { .. })
        ));
    }

    #[test]
    fn verify_stream_rejects_bad_utf8_text_and_wrong_content_id() {
        use crate::manifest::ManifestEntry;
        let bad = [0xFFu8, 0xFE, 0x01, 0x02]; // invalid UTF-8
        let m = Manifest {
            entries: vec![ManifestEntry {
                kind: KIND_UTF8_TEXT,
                path: "t.txt".into(),
                content_offset: 0,
                content_size: bad.len() as u64,
                content_hash: hash(&bad),
                extensions: vec![],
            }],
            chunk_count: 1,
            chunk_raw_size: 1 << 20,
            total_raw_size: bad.len() as u64,
            chunk_hashes: vec![hash(&bad)],
            extensions: vec![],
        };
        let inputs = vec![EntryIdInput {
            kind: KIND_UTF8_TEXT,
            path: "t.txt",
            size: bad.len() as u64,
            entry_hash: hash(&bad),
        }];
        let root = RootRecord {
            content_id: content_id(&inputs),
            manifest_object_id: [0; 16],
            manifest_hash: [0; 32],
            total_raw_size: bad.len() as u64,
            entry_count: 1,
            chunk_count: 1,
            chunk_raw_size: 1 << 20,
            extensions: vec![],
        };
        assert_eq!(
            verify_stream(&root, &m, &bad),
            Err(FinalizeError::NotUtf8 { index: 0 })
        );
        // Valid UTF-8 payload but ROOT announcing a different content id → ⑨ fails.
        let good_data = b"clean-text-content";
        let m_good = Manifest {
            entries: vec![ManifestEntry {
                kind: KIND_UTF8_TEXT,
                path: "t.txt".into(),
                content_offset: 0,
                content_size: good_data.len() as u64,
                content_hash: hash(good_data),
                extensions: vec![],
            }],
            chunk_count: 1,
            chunk_raw_size: 1 << 20,
            total_raw_size: good_data.len() as u64,
            chunk_hashes: vec![hash(good_data)],
            extensions: vec![],
        };
        let mut wrong = root.clone();
        wrong.total_raw_size = good_data.len() as u64;
        wrong.content_id = [0x77; 32];
        assert_eq!(
            verify_stream(&wrong, &m_good, good_data),
            Err(FinalizeError::ContentId)
        );
    }

    /// Build one self-consistent chunk object (META + symbol frames) for a
    /// given transfer — the bytes are entirely the caller's choice, so this
    /// also models a malicious broadcast whose chunks contradict the Manifest.
    fn build_chunk_object(
        tid: [u8; 16],
        index: u32,
        raw: &[u8],
        t: usize,
    ) -> (Vec<u8>, Vec<Vec<u8>>, Vec<u8>) {
        let (codec, encoded) = crate::chunk::encode_chunk(raw);
        let (c_meta_obj, c_symbols) = raptorq_encode_object(&encoded, t);
        let encoded_hash = hash(&encoded);
        let chunk_oid = crate::id::object_id(
            &tid,
            ROLE_CHUNK,
            index,
            codec,
            FEC_ID_RAPTORQ,
            &c_meta_obj.oti_bytes,
            &encoded_hash,
        );
        let c_meta = ObjectMetaRecord {
            role: ROLE_CHUNK,
            transfer_id: tid,
            object_index: index,
            codec_id: codec,
            fec_id: FEC_ID_RAPTORQ,
            oti: c_meta_obj.oti_bytes,
            raw_hash: hash(raw),
            encoded_hash,
            extensions: vec![],
        };
        let meta_frame = Af2Frame {
            frame_type: FrameType::ObjectMeta,
            object_id: chunk_oid,
            sbn: 0,
            esi: 0,
            body: c_meta.encode().unwrap(),
            t,
        }
        .to_bytes()
        .unwrap();
        let symbol_frames: Vec<Vec<u8>> = c_symbols
            .iter()
            .map(|(sbn, esi, body)| {
                Af2Frame {
                    frame_type: FrameType::Symbol,
                    object_id: chunk_oid,
                    sbn: *sbn,
                    esi: *esi,
                    body: body.clone(),
                    t,
                }
                .to_bytes()
                .unwrap()
            })
            .collect();
        (meta_frame, symbol_frames, raw.to_vec())
    }

    #[test]
    fn malicious_chunk_contradicting_manifest_is_rejected() {
        let good_data = vec![1u8; 4000];
        let bc = build_broadcast(&good_data, 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        // Lock ROOT and fully recover the Manifest first.
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);
        assert_eq!(
            rx.ingest(&bc.manifest_meta_frame).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_MANIFEST,
                object_index: 0
            }
        );
        for f in &bc.manifest_symbol_frames {
            let _ = rx.ingest(f).unwrap();
        }
        assert!(rx.manifest().is_some(), "manifest must be ready");
        // A self-consistent chunk object for the SAME transfer id whose bytes
        // differ from what the manifest's chunk-hash table declares.
        let evil = vec![2u8; 4000];
        let (meta_f, sym_f, evil_raw) = build_chunk_object(bc.tid, 0, &evil, 1024);
        assert_eq!(rx.ingest(&meta_f).unwrap(), IngestEvent::MetaRejected);
        let mut accepted = false;
        for f in &sym_f {
            if rx.ingest(f).unwrap() == IngestEvent::SymbolAccepted {
                accepted = true;
            }
        }
        assert!(
            !accepted,
            "chunk contradicting the manifest must be rejected before decoder allocation"
        );
        assert!(!rx.verify_chunk(0, &evil_raw));
        assert!(rx.verify_chunk(0, &good_data));
    }

    #[test]
    fn chunk_staged_before_manifest_is_verified_when_manifest_arrives() {
        let good_data = vec![1u8; 4000];
        let bc = build_broadcast(&good_data, 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);
        // A chunk object arrives BEFORE the Manifest: there is no table to
        // check against yet, so it is staged (ChunkReady), not rejected.
        let evil = vec![2u8; 4000];
        let (meta_f, sym_f, evil_raw) = build_chunk_object(bc.tid, 0, &evil, 1024);
        assert_eq!(
            rx.ingest(&meta_f).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_CHUNK,
                object_index: 0
            }
        );
        let mut staged = false;
        for f in &sym_f {
            if matches!(
                rx.ingest(f).unwrap(),
                IngestEvent::ChunkReady { .. } | IngestEvent::ChunkRejected
            ) {
                staged = true;
            }
        }
        assert!(staged, "pre-manifest chunk is staged (no table yet)");
        assert!(!rx.verify_chunk(0, &evil_raw), "no manifest yet");
        // Manifest arrives: the host can now decide with the ROOT-bound table.
        assert_eq!(
            rx.ingest(&bc.manifest_meta_frame).unwrap(),
            IngestEvent::MetaBound {
                role: ROLE_MANIFEST,
                object_index: 0
            }
        );
        for f in &bc.manifest_symbol_frames {
            let _ = rx.ingest(f).unwrap();
        }
        assert!(rx.manifest().is_some());
        assert!(!rx.verify_chunk(0, &evil_raw), "evil chunk fails the table");
        assert!(rx.verify_chunk(0, &good_data), "good chunk passes");
    }

    /// Hosts (Web/Android/Windows) now finish a transfer by feeding the
    /// canonical stream chunk-by-chunk into [`FinalStreamVerifier`] instead
    /// of materializing the whole stream. This walks the exact same sequence
    /// for a multi-entry bundle (directories, an empty file, a UTF-8 text
    /// whose multibyte char straddles a chunk boundary, and a binary file)
    /// and requires the same verdicts as the whole-stream gate.
    #[test]
    fn incremental_final_verifier_accepts_bundle_and_rejects_corruption() {
        use crate::sender::{Af2Sender, SenderConfig};

        let chunk_raw_size: u32 = 1 << 20; // minimum legal chunk size
                                           // "é" (0xC3 0xA9) must straddle the first 1 MiB chunk boundary.
        let mut note = vec![b'x'; (chunk_raw_size - 1) as usize];
        note.extend_from_slice("é跨块边界 tail".as_bytes());
        note.extend_from_slice(b";");
        note.extend(std::iter::repeat_n(b'n', 100_000));
        let bin: Vec<u8> = (0..1_300_000u32).map(|i| (i % 251) as u8).collect();

        let items = vec![
            (crate::id::KIND_DIRECTORY, "a".to_string(), Vec::new()),
            (crate::id::KIND_FILE, "a/empty.dat".to_string(), Vec::new()),
            (crate::id::KIND_DIRECTORY, "a/sub".to_string(), Vec::new()),
            (
                crate::id::KIND_UTF8_TEXT,
                "a/sub/note.txt".to_string(),
                note,
            ),
            (crate::id::KIND_FILE, "b/data.bin".to_string(), bin),
        ];
        let config = SenderConfig {
            chunk_raw_size,
            ..SenderConfig::default()
        };
        let mut sender = Af2Sender::new(items, config).unwrap();
        let expected_chunks = {
            let (_m, rest) = crate::manifest::Manifest::parse(sender.manifest_bytes()).unwrap();
            let _ = rest;
            _m.chunk_count as usize
        };
        assert!(expected_chunks >= 3, "bundle must span several chunks");

        let mut rx = Af2Receiver::new();
        let mut chunks: Vec<Option<Vec<u8>>> = vec![None; expected_chunks];
        let mut done = false;
        for _ in 0..20000 {
            let f = sender.next_frame().unwrap();
            if let IngestEvent::ChunkReady { index, raw } = rx.ingest(&f).unwrap() {
                chunks[index as usize] = Some(raw);
            }
            done = rx.manifest().is_some() && chunks.iter().all(|c| c.is_some());
            if done {
                break;
            }
        }
        assert!(done, "manifest and all chunks must decode");
        let chunks: Vec<Vec<u8>> = chunks.into_iter().map(Option::unwrap).collect();

        // The host assemble flow: begin → per-chunk feed → finish.
        let mut verifier = rx.final_stream_verifier().unwrap();
        for c in &chunks {
            verifier.feed(c).unwrap();
        }
        verifier.finish().unwrap();

        // Identical verdict to the whole-stream §13 gate.
        let stream = chunks.concat();
        assert!(rx.verify_final_stream(&stream).is_ok());

        // A corrupted staged copy (e.g. storage bit rot after verify_chunk)
        // must fail the incremental entry-hash gate — either during feed (the
        // entry completes inside the flipped chunk) or at finish.
        let mut bad = chunks.clone();
        let last = bad.last_mut().unwrap();
        last[16] ^= 0xFF;
        let mut verifier = rx.final_stream_verifier().unwrap();
        let mut rejected = false;
        for c in &bad {
            if verifier.feed(c).is_err() {
                rejected = true;
                break;
            }
        }
        assert!(
            rejected || verifier.finish().is_err(),
            "corrupt bundle must fail"
        );
    }

    #[test]
    fn late_resume_merges_same_transfer_ledger() {
        // §12 ordering race: live frames lock the receiver BEFORE the host's
        // resume task runs (both serialized on the ingest lock — order still
        // decides). The host cannot distinguish the resulting "already
        // locked" error from an invalid ROOT and would delete valid
        // breakpoint data; the core must therefore MERGE a same-transfer
        // ledger instead of erroring.
        let data: Vec<u8> = (0..((1 << 20) + 4000u32))
            .map(|i| (i % 251) as u8)
            .collect();
        let bc = build_broadcast(&data, 1 << 20, 1024);
        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&bc.root_frame).unwrap(), IngestEvent::RootLocked);
        for frame in &bc.chunk_meta_frames {
            assert!(matches!(
                rx.ingest(frame).unwrap(),
                IngestEvent::MetaBound { .. }
            ));
        }
        assert_eq!(rx.resume(&bc.root_frame, &[0]).unwrap(), 1);
        assert_eq!(rx.chunk_decoders.len(), 1);
        assert_eq!(rx.chunk_decoders[0].index, 1);
        assert_eq!(
            rx.ingest(&bc.chunk_symbol_frames[0]).unwrap(),
            IngestEvent::Dropped
        );
        // The merged bit is honored: chunk 0's META is a cheap duplicate.
        assert_eq!(
            rx.ingest(&bc.chunk_meta_frames[0]).unwrap(),
            IngestEvent::Dropped
        );
        // A ledger for a DIFFERENT transfer stays an error (no cross-transfer
        // poisoning through the resume path).
        let other = build_broadcast(&vec![9u8; 1000], 1 << 20, 1024);
        assert!(rx.resume(&other.root_frame, &[]).is_err());
    }
}
