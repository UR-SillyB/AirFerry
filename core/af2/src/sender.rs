//! AF2 Sender and Automatic Playlist Generator (protocol 2, §9).
//!
//! Handles single-pass preprocessing, lazy per-chunk compression, RaptorQ encoding
//! (OTI-only), and continuous emission via the §9.2 standard automatic playlist:
//!
//! ```text
//! Bootstrap:  ROOT × 4 → MANIFEST META × 4 → Manifest sources (pad to four with repairs)
//! Each Chunk i:
//!   Epoch 1: source symbols + configured repair redundancy
//!   Epoch 2: progressive repairs for retained chunks, longer windows on overflow
//!   Epoch ≥3 odd: robust 4K+R windows (8K+R at 5,9,… on pool overflow)
//!   Epoch ≥4 even: short K+R windows (fast missing-chunk revisit)
//! Between epochs: a self-contained Manifest K+R recovery window.
//!   Interleaving: rotate ROOT, META and Manifest repairs through all QR positions.
//!     Larger Manifests receive additional repair slots.
//! On fresh repair-ESI exhaustion, explicitly replay the legal Repair
//! namespace instead of stopping, panicking, or degrading to source-only.
//! ```
//!
//! Infinite generator: loops indefinitely until user stops playback.

use crate::chunk::encode_chunk;
use crate::frame::{
    encode_control_bundle, encode_inline_fec_body, encode_inline_small, Af2Frame, FrameType,
    FRAME_TYPE_OBJECT_META, FRAME_TYPE_ROOT, INLINE_FEC_HEADER_SIZE, MAX_ESI, MAX_T, MIN_T,
};
use crate::id::{hash, object_id, transfer_id, EntryIdInput, ROLE_CHUNK, ROLE_MANIFEST};
use crate::manifest::{build_manifest, Manifest};
use crate::meta::{
    encode_sweep_info_tlv, ObjectMetaRecord, CODEC_RAW, CODEC_XZ, CODEC_ZSTD, FEC_ID_RAPTORQ,
};
use crate::receiver::{
    object_meta_from_oti, CHUNK_DECODER_BUDGET_BYTES, MAX_ACTIVE_CHUNK_DECODERS,
};
use crate::root::RootRecord;
use raptorq::{
    calculate_block_offsets, EncodingPacket, ObjectTransmissionInformation, SourceBlockEncoder,
    SourceBlockEncodingPlan,
};
use std::borrow::Cow;

#[derive(Debug, thiserror::Error)]
pub enum SenderError {
    #[error("manifest error: {0}")]
    Manifest(#[from] crate::manifest::ManifestError),
    #[error("root error: {0}")]
    Root(#[from] crate::root::RootError),
    #[error("meta error: {0}")]
    Meta(#[from] crate::meta::MetaError),
    #[error("frame error: {0}")]
    Frame(#[from] crate::frame::FrameError),
    #[error("oti error: {0}")]
    Oti(String),
    #[error("config error: {0}")]
    Config(String),
    #[error("chunk {0} not staged — streamed senders require stage_chunk before playback reaches a chunk")]
    ChunkNotStaged(u32),
    #[error("empty content: AF2 wire v2 cannot encode a zero-byte canonical stream (receiver OTI gate rejects F=0)")]
    EmptyContent,
}

#[derive(Debug, Clone)]
pub struct SenderConfig {
    pub symbol_size: usize,
    pub chunk_raw_size: u32,
    pub redundancy_pct: u8,
}

/// A host pre-encoded chunk for the prep-time balanced policy
/// ([`crate::chunk::encode_chunk_balanced`]). Keeps compression off the
/// play path entirely; the wire format is untouched (a chunk's codec_id and
/// bytes are whatever they are).
#[derive(Debug, Clone)]
pub enum PreencodedChunk {
    /// "Compression cannot win" — skip the play-time codec attempts and
    /// stream the raw slice as RAW. Carries no bytes, so RAW-heavy media
    /// transfers pay zero duplicated memory.
    RawMarker,
    /// Pre-encoded chunk bytes with their wire codec tag. MUST be strictly
    /// smaller than the chunk's raw slice (§10.1 dual-end invariant); the
    /// build rejects violations.
    Encoded(u8, Vec<u8>),
}

/// One `(item index, offset within item, length)` slice of the canonical
/// stream — the host assembles chunk bytes from these without re-implementing
/// the NFC-path ordering rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChunkSegment {
    pub item: u32,
    pub start: u64,
    pub len: u64,
}

impl Default for SenderConfig {
    fn default() -> Self {
        Self {
            symbol_size: 1024,
            chunk_raw_size: 8 << 20,
            redundancy_pct: 25,
        }
    }
}

// Account for RaptorQ SourceBlockEncoder retaining both source_symbols (1x)
// and intermediate_symbols (~1.1x) -> ~2.1x encoded_bytes actual heap.
// Bound wasm32/android tightly to prevent browser tab bloat or Android LMK kills.
#[cfg(any(target_arch = "wasm32", target_os = "android"))]
const MAX_CACHED_CHUNK_ENCODERS: usize = 6;
#[cfg(any(target_arch = "wasm32", target_os = "android"))]
const MAX_CACHED_ENCODER_HEAP_BYTES: u64 = 104 * 1024 * 1024;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
const MAX_CACHED_CHUNK_ENCODERS: usize = 10;
#[cfg(not(any(target_arch = "wasm32", target_os = "android")))]
const MAX_CACHED_ENCODER_HEAP_BYTES: u64 = 176 * 1024 * 1024;

#[inline]
fn estimated_encoder_heap(encoded_bytes: u64) -> u64 {
    encoded_bytes.saturating_mul(21).div_ceil(10)
}

struct ObjectEncoder {
    object_id: [u8; 16],
    meta_frame_bytes: Vec<u8>,
    /// Optional `CONTROL_BUNDLE` (`AFB2`) packing `ROOT + MANIFEST_META + CHUNK_META`
    /// into one frame when `T` is large enough (`T >= 360`).
    bundle_frame_bytes: Option<Vec<u8>>,
    blocks: Vec<SourceBlockEncoder>,
    /// Source packets cached once at construction (all blocks, emission
    /// order — byte-identical to `get_encoded_packets(0)`, which regenerates
    /// the whole O(K) block pass on every call). Per-frame emission is O(1)
    /// instead of O(K); mirrors raptorq-core's CachedBlock.
    source_packets: Vec<EncodingPacket>,
    source_symbol_count: u32,
    /// Per-source-block K. `raptorq::repair_packets(r, 1)` places `K_block + r`
    /// on the wire, so the 24-bit ESI guard must account for this offset.
    block_source_symbol_counts: Vec<u32>,
    /// Repair ordinal passed to raptorq (starts at zero; it is NOT a wire ESI).
    next_repair_esi: u32,
    /// Encoded object byte length, codec tag and BLAKE3 digest for bounded LRU
    /// cache accounting and redundant-stage deduplication.
    codec_id: u8,
    encoded_bytes: u64,
    encoded_hash: [u8; 32],
    meta_record: ObjectMetaRecord,
}

struct InlineFecState {
    data_codec: u8,
    manifest_len: u16,
    data_len: u16,
    encoder: SourceBlockEncoder,
    source_packets: Vec<EncodingPacket>,
    k: u32,
    cursor: u32,
    replay_cursor: u64,
}

const MAX_BLOCK_K: u32 = 8192;

/// Derive AF2 RaptorQ OTI with bounded per-block `K <= 8192` (`Z <= 255`,
/// `sub_blocks = 1`, `alignment = 8`). Keeps `Z = 1` for 1–8 MiB chunks at
/// standard `T ~ 1400` (zero multi-block coupon-collector penalty under half-rate
/// or blocked-lane capture) while automatically splitting huge-K small-T chunks
/// (`T <= 512`, `8 MiB`) before matrix inactivation stalls mobile/WASM decoders.
fn build_af2_oti(encoded_len: u64, symbol_size: u16) -> ObjectTransmissionInformation {
    let kt = encoded_len.div_ceil(u64::from(symbol_size)).max(1);
    let z = kt
        .div_ceil(u64::from(MAX_BLOCK_K))
        .clamp(1, crate::frame::MAX_SOURCE_BLOCKS as u64) as u8;
    ObjectTransmissionInformation::new(encoded_len, symbol_size, z, 1, 8)
}

/// Same OTI, block partition and zero padding as raptorq::Encoder::new.
/// Cache up to 4 elimination plans (covering KL/KS pairs and tail chunks) so
/// multi-SBN chunks never thrash plan regeneration.
fn encode_blocks(
    data: &[u8],
    oti: &ObjectTransmissionInformation,
    plans: &mut Vec<(u16, SourceBlockEncodingPlan)>,
) -> Vec<SourceBlockEncoder> {
    calculate_block_offsets(data, oti)
        .into_iter()
        .enumerate()
        .map(|(sbn, (start, end))| {
            let padded;
            let block = if end <= data.len() {
                &data[start..end]
            } else {
                let mut buf = Vec::with_capacity(end - start);
                buf.extend_from_slice(&data[start..]);
                buf.resize(end - start, 0);
                padded = buf;
                &padded
            };
            let k = (block.len() / usize::from(oti.symbol_size())) as u16;
            let pos = if let Some(idx) = plans.iter().position(|(prev, _)| *prev == k) {
                idx
            } else {
                if plans.len() >= 4 {
                    plans.remove(0);
                }
                plans.push((k, SourceBlockEncodingPlan::generate(k)));
                plans.len() - 1
            };
            SourceBlockEncoder::with_encoding_plan(sbn as u8, oti, block, &plans[pos].1)
        })
        .collect()
}

// Switching the leading block every round gives ABBA ABBA for Z=2.
// A fixed missing tile then removes only A or only B. Hold each permutation
// over complete screen cycles before rotating, for both data and repairs.
const ROUNDS_PER_ROTATION: usize = 8;

fn rotated_block(ordinal: u32, count: usize) -> usize {
    let i = ordinal as usize;
    (i + i / count / ROUNDS_PER_ROTATION) % count
}

fn source_packets(blocks: &[SourceBlockEncoder]) -> Vec<EncodingPacket> {
    if blocks.len() <= 1 {
        return blocks
            .first()
            .map(SourceBlockEncoder::source_packets)
            .unwrap_or_default();
    }
    let per_block: Vec<Vec<EncodingPacket>> =
        blocks.iter().map(SourceBlockEncoder::source_packets).collect();
    let total: usize = per_block.iter().map(Vec::len).sum();
    let max_len = per_block.iter().map(Vec::len).max().unwrap_or(0);
    let num_blocks = per_block.len();
    let mut packets = Vec::with_capacity(total);
    for i in 0..max_len {
        for step in 0..num_blocks {
            let b = &per_block[(i / ROUNDS_PER_ROTATION + step) % num_blocks];
            if let Some(pkt) = b.get(i) {
                packets.push(pkt.clone());
            }
        }
    }
    packets
}

/// Revisit every retained object quickly for light loss, then cover a
/// missing tile before spending the full budget on larger gaps. A receiver
/// joining late is most likely to miss the beginning of the first window.
/// Give that window up to two startup rotations from its final sweep.
fn repair_slices(total: u32, first_chunk: bool) -> [u32; 3] {
    let first = total.div_ceil(10);
    let guard = if first_chunk {
        (total * 3).div_ceil(20).min(2 * 61)
    } else {
        0
    };
    // Even a tiny tail needs one symbol per sweep. Otherwise the three
    // windows partition the original K + R budget exactly.
    let second = ((total * 7).div_ceil(20) + guard)
        .min(total.saturating_sub(first + 1))
        .max(1);
    [first, second, total.saturating_sub(first + second).max(1)]
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Interleave {
    Data,
    Root,
    ChunkMeta,
    ManifestMeta,
    ControlBundle,
    ManifestRepair,
}

/// Both prime periods rotate every control role across all 1/2/4/6-tile
/// layouts, even when a camera only catches alternate screens. Tables
/// avoid per-symbol schedule construction or a variable divisor.
#[derive(Clone, Copy)]
struct ManifestCadence {
    initial: [Interleave; 61],
    steady: [Interleave; 113],
    warmup_codes: u64,
}

impl ManifestCadence {
    fn new(k: u32, use_bundle: bool) -> Self {
        use Interleave::*;
        let peak = k.div_ceil(8).clamp(1, 8);
        let rotations = (3 * u64::from(k)).div_ceil(u64::from(peak)).max(32);
        let mut initial = [Data; 61];
        let mut steady = [Data; 113];
        let per_61 = peak.div_ceil(2).max(k.div_ceil(96)).min(peak);
        let count = if k <= 1 {
            1
        } else {
            (113 * per_61).div_ceil(61)
        };

        if use_bundle {
            // One CONTROL_BUNDLE carries ROOT + MANIFEST_META + CHUNK_META together,
            // cutting steady-state control overhead for k=1 to 3/113 (2.65%) while
            // letting a fixed alternate-screen tile lock + recover in 0 -> 8.
            initial[0] = ControlBundle;
            initial[31] = ControlBundle;
            for &i in &[8, 39, 16, 47, 24, 55, 4, 20][..peak as usize] {
                initial[i] = ManifestRepair;
            }

            // Emit 3 CONTROL_BUNDLEs per 113 steady frames (~every 38 frames) so
            // receivers joining late after long repair epochs lock 1.5x faster
            // while still keeping control overhead below 3.6%.
            steady[0] = ControlBundle;
            steady[38] = ControlBundle;
            steady[76] = ControlBundle;
            let slots = [
                8, 46, 84, 24, 62, 100, 16, 54, 92, 32, 70, 108, 12, 50, 88,
            ];
            for &i in &slots[..count as usize] {
                steady[i] = ManifestRepair;
            }
        } else {
            initial[0] = Root;
            initial[8] = ChunkMeta;
            initial[38] = ChunkMeta;
            initial[16] = ManifestMeta;
            for &i in &[24, 46, 4, 20, 42, 12, 30, 54][..peak as usize] {
                initial[i] = ManifestRepair;
            }

            // Keep ROOT and chunk META at most 60 positions apart. A one-symbol
            // manifest can lock on 0 -> 8 -> 16 -> 24 in one rotation. For
            // larger manifests preserve at least the previous repair rate.
            steady[0] = Root;
            steady[60] = Root;
            steady[8] = ChunkMeta;
            steady[68] = ChunkMeta;
            steady[16] = ManifestMeta;
            let slots = [24, 84, 46, 104, 36, 96, 12, 72, 54, 6, 28, 88, 42, 102, 50];
            for &i in &slots[..count as usize] {
                steady[i] = ManifestRepair;
            }
        }
        Self {
            initial,
            steady,
            warmup_codes: 61 * rotations,
        }
    }

    #[inline]
    fn role(&self, code: u64) -> Interleave {
        if code <= self.warmup_codes {
            self.initial[(code % 61) as usize]
        } else {
            self.steady[((code - self.warmup_codes) % 113) as usize]
        }
    }
}

impl SenderConfig {
    // The last group can use scratch. Close every earlier group while it
    // still fits in RAM, even when the peer has no writable scratch file.
    // Compute from configuration only: staged encoders may not exist yet.
    fn groups(&self, n: usize) -> Option<(usize, usize)> {
        let raw = u64::from(self.chunk_raw_size);
        let t = self.symbol_size as u64;
        let ram = ((raw.div_ceil(t) * 5).div_ceil(4) + 64) * (t + 128) + 65536;
        let ram_cap = (CHUNK_DECODER_BUDGET_BYTES / ram)
            .clamp(1, MAX_ACTIVE_CHUNK_DECODERS as u64) as usize;
        let joint = ram_cap + crate::receiver::scratch::capacity(self.chunk_raw_size);
        // One free slot is needed while swapping a live decoder onto disk.
        if n < joint || self.redundancy_pct >= 38 {
            return None;
        }
        // A receiver without scratch has to reconstruct the whole suffix
        // if the short repairs overflow RAM. Bound that worst-case replay by
        // the in-memory pool plus one checkpoint budget, even on long plans.
        let spill = (crate::receiver::MAX_CHECKPOINT_BYTES / raw).max(1) as usize;
        let tail = joint.saturating_sub(4).min(ram_cap + spill).clamp(1, 64);
        Some((n - tail, tail))
    }

    fn protected_repairs(&self, total: u64, n: usize, ord: usize, k: u32, parity: u32) -> u32 {
        // Protect the selected restart point even in speed mode. Large
        // plans also protect the tail against light loss without scratch.
        let tail = self.groups(n).is_some_and(|(start, _)| ord >= start);
        // On a long broadcast, avoid leaving the first visible progress
        // dependent on an entire pass. Charge this once per transfer, not
        // once per group. Also applies to a user-selected repair start.
        let minimum = if ord == 0 && n >= 32 && total >= 256 << 20 {
            k + k.div_ceil(100).max(16) // alternate screens
        } else if ord == 0 && n >= 8 && total >= 64 << 20 {
            Af2Sender::lane_repair_target(k) - k
        } else if tail || (ord == 0 && total >= 32 << 20 && n > 1) {
            (k * 15).div_ceil(100)
        } else {
            0
        };
        parity.max(minimum)
    }

    /// First-pass estimate for RAW input including group repairs, preambles
    /// and cadence. No source bytes, OTI allocation or encoder simulation.
    pub fn raw_pass_codes(&self, total: u64, manifest_len: usize, first: usize) -> Option<u64> {
        if !(MIN_T..=MAX_T).contains(&self.symbol_size)
            || !self.symbol_size.is_multiple_of(8)
            || total > crate::root::MAX_TOTAL_RAW_SIZE
            || !crate::root::CHUNK_SIZES.contains(&self.chunk_raw_size)
            || self.redundancy_pct > 100 || total == 0
            || manifest_len > crate::manifest::MAX_MANIFEST_BYTES
        {
            return None;
        }
        let chunk = u64::from(self.chunk_raw_size);
        let count = total.div_ceil(chunk);
        if count > u64::from(crate::root::MAX_CHUNK_COUNT) || first >= count as usize {
            return None;
        }
        let n = count as usize;
        let k = manifest_len.div_ceil(self.symbol_size).max(1) as u32;
        let bundle = self.symbol_size >= 360;
        let cadence = ManifestCadence::new(k, bundle);
        let preamble = if bundle { 3 } else { 5 };
        let mut overhead = u64::from(k.max(4)) + if bundle { 4 } else { 8 };
        let mut data = 0u64;
        let prefix = self.groups(n).map_or(0, |(start, _)| start);
        for ord in 0..n {
            let index = (first + ord) % n;
            let len = chunk.min(total - index as u64 * chunk);
            let k = len.div_ceil(self.symbol_size as u64) as u32;
            let parity = (k * u32::from(self.redundancy_pct) / 100).max(1);
            let mut sent = k + self.protected_repairs(total, n, ord, k, parity);
            overhead += preamble;
            if ord < prefix {
                sent = Af2Sender::lane_repair_target(k).max(sent + 1);
                overhead += preamble;
            }
            data += u64::from(sent);
        }
        let slots = |period: &[Interleave]| period.iter()
            .filter(|v| matches!(v, Interleave::Data)).count() as u64;
        let initial = slots(&cadence.initial);
        let steady = slots(&cadence.steady);
        let warm = data.min(cadence.warmup_codes / 61 * initial);
        Some(overhead + (warm * 61).div_ceil(initial) + ((data - warm) * 113).div_ceil(steady))
    }
}

pub struct Af2Sender {
    config: SenderConfig,
    /// Payload-area size for 30-byte control frames (`ROOT`/`META`/`CONTROL_BUNDLE`/
    /// `INLINE_SMALL`). Compact streams use `symbol_size - 8` for aligned
    /// controls (22 B overhead), versus 20 B overhead for compact symbols.
    control_t: usize,
    use_compact_symbols: bool,
    transfer_id: [u8; 16],
    root_record: RootRecord,
    root_body: Vec<u8>,
    root_frame_bytes: Vec<u8>,
    /// Encoded Manifest bytes (§9.3 resend cache: the whole hash pass —
    /// entry hashes, chunk hash table, content_id — is contained in these
    /// bytes, so a cached manifest rebuilds a sender without re-hashing).
    manifest_bytes: Vec<u8>,
    manifest_codec: u8,
    manifest_encoded_bytes: Vec<u8>,
    manifest_meta_body: Vec<u8>,
    bootstrap_bundle_frame: Option<Vec<u8>>,
    inline_small_frame: Option<Vec<u8>>,
    inline_fec_enabled: bool,
    inline_fec_state: Option<InlineFecState>,
    manifest_encoder: ObjectEncoder,
    manifest_cadence: ManifestCadence,
    /// Canonical content stream (single copy, entries concatenated). Empty in
    /// streamed mode — chunks arrive at play time via [`Self::stage_chunk`].
    stream: Vec<u8>,
    /// Bounded LRU cache of live chunk encoders (up to 16 chunks / 128 MiB):
    /// keeps repair-ready `SourceBlockEncoder`s hot across Epoch 2+ sweeps so
    /// switching chunks during progressive repair costs 0 ms instead of a
    /// multi-second matrix rebuild freeze.
    chunk_encoders: Vec<Option<ObjectEncoder>>,
    encoder_lru: Vec<usize>,
    encoder_bytes: u64,
    // Plans depend only on K. Keep up to 4 per session (KL/KS pairs + tail).
    chunk_plan: Vec<(u16, SourceBlockEncodingPlan)>,
    /// Per-chunk next repair ESI, surviving encoder free/rebuild (§9.2:
    /// later epochs send only repair ordinals never used before). Zero is the
    /// correct first ordinal; raptorq adds each block's K to form the wire ESI.
    chunk_repair_esi: Vec<u32>,
    /// Explicit replay cursor used only after the finite fresh-Repair namespace
    /// is exhausted. It is separate from `chunk_repair_esi`: the latter stays
    /// pinned at exhaustion (never wraps), while this cursor walks the legal
    /// Repair namespace cyclically so a late joiner still receives a
    /// self-sufficient fountain stream rather than only 1/4 of the sources in
    /// a fixed four-code capture pattern.
    chunk_repair_replay_cursor: Vec<u64>,
    /// Host pre-encoded chunks (balanced sender policy). `None` chunks fall
    /// back to lazy `encode_chunk` at play time, so partially-provisioned
    /// hosts (and all native/tests paths) keep working unchanged.
    preencoded_chunks: Vec<Option<PreencodedChunk>>,
    /// ROOT-bound chunk hash table from the manifest. In streamed mode this
    /// is the only per-chunk trust anchor: staged bytes are validated
    /// against it, and the chunk META's raw_hash is taken from it (no
    /// play-time decompression needed to recover the raw hash).
    chunk_hashes: Vec<[u8; 32]>,
    /// Streamed mode: the canonical stream never materializes here; each
    /// chunk must be staged via [`Self::stage_chunk`] before the playlist
    /// reaches it, and is dropped again when the window moves on.
    staged_mode: bool,
    staged_chunks: Vec<Option<(u8, Vec<u8>)>>,
    /// 1-based broadcast epoch. Epoch 1 sends each chunk's source symbols
    /// once; later epochs prefer fresh repair symbols and explicitly replay
    /// the legal repair namespace after it is exhausted.
    epoch: u32,
    /// Physical index at which each traversal starts. Chunk identities and
    /// the Manifest are independent of the playback order.
    first_chunk: usize,
    // Playlist emission state
    state: PlaylistState,
    global_frame_count: u64,
    /// Reservation for the first pass, using the same OTI accounting as the receiver.
    first_pass_bytes: u64,
    largest_reservation: u64,
    /// Sweep inside the second epoch. The first pass always stays unchanged.
    repair_sweep: u8,
    /// Second visit within a RAM-sized group in either of the first two epochs.
    local_repair: bool,
    /// Explicit cyclic Repair replay after the finite fresh Manifest namespace
    /// is exhausted. The fresh cursor remains pinned and never wraps.
    manifest_repair_replay_cursor: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PlaylistState {
    InlineSmall,
    InlineFec,
    BootstrapBundle(u8),
    BootstrapRoot(u8),
    BootstrapManifestMeta(u8),
    BootstrapManifestSymbols(u32),
    /// A self-contained Manifest recovery window between chunk epochs. Late
    /// joiners no longer depend on the very low-rate background interleave.
    EpochManifestWindow {
        meta_count: u8,
        symbols_remaining: u32,
    },
    ChunkLoop {
        chunk_index: usize,
        /// Next slot in the eight-QR preamble. Eight means steady state.
        preamble: u8,
        symbol_index: u32,
        symbols_target: u32,
    },
}

impl Af2Sender {
    /// Create an AF2 sender from pre-built items. Preprocessing (manifest build,
    /// entry hashes, content id, chunk table) runs in a single pass; per-chunk
    /// RaptorQ encoders are constructed lazily on first playback.
    pub fn new(
        items: Vec<(u8, String, Vec<u8>)>,
        config: SenderConfig,
    ) -> Result<Self, SenderError> {
        Self::new_with_preencoded(items, config, Vec::new())
    }

    /// [`Self::new`] plus host pre-encoded chunks (balanced sender policy):
    /// every provisioned chunk skips play-time compression; the rest behave
    /// exactly like [`Self::new`].
    pub fn new_with_preencoded(
        items: Vec<(u8, String, Vec<u8>)>,
        config: SenderConfig,
        preencoded: Vec<(u32, PreencodedChunk)>,
    ) -> Result<Self, SenderError> {
        let mut entry_refs = Vec::new();
        for (kind, path, content) in &items {
            entry_refs.push((*kind, path.as_str(), content.as_slice()));
        }
        let manifest = build_manifest(entry_refs, config.chunk_raw_size)?;
        Self::from_manifest_with_preencoded(manifest, items, config, preencoded)
    }

    /// Build a sender from a **pre-built, already-trusted Manifest** — the
    /// §9.3 resend-cache path. Every hash pass (per-entry BLAKE3, chunk hash
    /// table, content_id derivation) is skipped; everything else (manifest
    /// encode, ROOT/META frames, lazy chunk encoders, canonical stream
    /// assembly) is identical to [`Self::new`], so the emitted frame stream
    /// is byte-for-byte the same as a full rebuild from the same items.
    ///
    /// The cache is advisory (SPEC §10.2): validity is keyed by the caller's
    /// `(path, size, mtime)` fingerprint, and a stale manifest produces a
    /// transfer whose receivers fail §13 verification — never a wire crash.
    /// Hosts MUST fall back to [`Self::new`] when the cache is unavailable
    /// or untrusted.
    pub fn from_manifest(
        manifest: Manifest,
        items: Vec<(u8, String, Vec<u8>)>,
        config: SenderConfig,
    ) -> Result<Self, SenderError> {
        Self::from_manifest_with_preencoded(manifest, items, config, Vec::new())
    }

    /// [`Self::from_manifest`] plus host pre-encoded chunks. Validation is
    /// fail-closed on the §10.1 invariant: an `Encoded` chunk must carry a
    /// Zstd/Xz tag, be strictly smaller, and bounded-decode byte-for-byte to
    /// its canonical raw slice — a host bug cannot put an unusable object on
    /// the air.
    pub fn from_manifest_with_preencoded(
        manifest: Manifest,
        items: Vec<(u8, String, Vec<u8>)>,
        config: SenderConfig,
        preencoded: Vec<(u32, PreencodedChunk)>,
    ) -> Result<Self, SenderError> {
        Self::build_from_manifest(manifest, Some(items), config, preencoded)
    }

    /// Bounded-memory streamed construction: the manifest already carries the
    /// complete entry table and chunk hash table, so the sender never holds
    /// the canonical stream. Each chunk must be provided at play time via
    /// [`Self::stage_chunk`] (validated against the manifest's chunk hashes);
    /// [`Self::next_frame`] fails closed with [`SenderError::ChunkNotStaged`]
    /// when the playlist reaches an unstaged chunk. Re-staging may choose a
    /// different valid encoding: the chunk META's encoded_hash (and thus its
    /// object_id) changes, and receivers replace an unfinished decoder for
    /// that index after validating the new META. Deterministic encoding is
    /// still preferred because it preserves useful symbols already captured.
    ///
    /// Use [`crate::manifest::build_manifest_from_hashes`] (or the §9.3
    /// resend cache) to build `manifest` without ever holding content bytes.
    pub fn from_manifest_streamed(
        manifest: Manifest,
        config: SenderConfig,
    ) -> Result<Self, SenderError> {
        Self::build_from_manifest(manifest, None, config, Vec::new())
    }

    /// Streamed resend-cache construction with a metadata binding check.
    /// Unlike [`Self::from_manifest_streamed`], this entry point proves that
    /// the cached Manifest still covers the caller's complete current
    /// selection. Content/chunk hashes remain cache-provided and are checked
    /// later when each raw chunk is staged, but a swapped/corrupt cache record
    /// cannot silently omit or rename selected entries.
    pub fn from_manifest_streamed_checked(
        manifest: Manifest,
        items: Vec<(u8, String, u64)>,
        config: SenderConfig,
    ) -> Result<Self, SenderError> {
        use std::collections::HashMap;
        use unicode_normalization::UnicodeNormalization;

        let mut item_index: HashMap<String, (u8, u64)> = HashMap::with_capacity(items.len());
        for (kind, path, size) in items {
            let normalized_path = path.nfc().collect::<String>();
            if item_index
                .insert(normalized_path.clone(), (kind, size))
                .is_some()
            {
                return Err(SenderError::Config(format!(
                    "selected items contain duplicate normalized path {normalized_path:?}"
                )));
            }
        }
        if item_index.len() != manifest.entries.len() {
            return Err(SenderError::Config(format!(
                "selected item count {} != cached manifest entry count {}",
                item_index.len(),
                manifest.entries.len()
            )));
        }
        for entry in &manifest.entries {
            let Some(&(kind, size)) = item_index.get(&entry.path) else {
                return Err(SenderError::Config(format!(
                    "cached manifest entry {:?} is missing from the selected items",
                    entry.path
                )));
            };
            if kind != entry.kind {
                return Err(SenderError::Config(format!(
                    "cached manifest entry {:?} kind {} != selected item kind {kind}",
                    entry.path, entry.kind
                )));
            }
            if size != entry.content_size {
                return Err(SenderError::Config(format!(
                    "cached manifest entry {:?} size {} != selected item size {size}",
                    entry.path, entry.content_size
                )));
            }
        }
        Self::build_from_manifest(manifest, None, config, Vec::new())
    }

    fn build_from_manifest(
        manifest: Manifest,
        items: Option<Vec<(u8, String, Vec<u8>)>>,
        config: SenderConfig,
        preencoded: Vec<(u32, PreencodedChunk)>,
    ) -> Result<Self, SenderError> {
        let t = config.symbol_size;
        // Fail fast on bad config: `to_bytes` would otherwise reject every
        // produced frame and the error would surface as an empty QR stream.
        if !(MIN_T..=MAX_T).contains(&t) || !t.is_multiple_of(8) {
            return Err(SenderError::Config(format!(
                "symbol_size {t} must be in {MIN_T}..={MAX_T} and 8-aligned"
            )));
        }
        if config.redundancy_pct > 100 {
            return Err(SenderError::Config(format!(
                "redundancy_pct {} must be 0..=100",
                config.redundancy_pct
            )));
        }
        // The manifest is the authoritative chunking (its chunk hash table was
        // built with ITS chunk_raw_size); a caller-supplied mismatch would
        // desync stream slicing and the transfer_id derivation.
        if config.chunk_raw_size != manifest.chunk_raw_size {
            return Err(SenderError::Config(format!(
                "chunk_raw_size {} does not match manifest's {}",
                config.chunk_raw_size, manifest.chunk_raw_size
            )));
        }
        if manifest.total_raw_size == 0 {
            return Err(SenderError::EmptyContent);
        }
        let manifest_bytes = manifest.encode()?;
        let manifest_hash = hash(&manifest_bytes);
        let tid = transfer_id(&manifest_hash, config.chunk_raw_size);
        let use_compact_symbols = t >= MIN_T + 8;
        let control_t = if use_compact_symbols { t - 8 } else { t };

        // 1. Build Manifest Object Encoder (allow Zstd when strictly smaller)
        let (manifest_codec, manifest_encoded_bytes) = if manifest_bytes.len() >= 64 {
            match qr_protocol::compress::compress(&manifest_bytes, 6) {
                Ok(compressed) if compressed.len() < manifest_bytes.len() => {
                    (CODEC_ZSTD, compressed)
                }
                _ => (CODEC_RAW, manifest_bytes.clone()),
            }
        } else {
            (CODEC_RAW, manifest_bytes.clone())
        };
        let oti = build_af2_oti(manifest_encoded_bytes.len() as u64, t as u16);
        let manifest_oti = oti.serialize();
        let manifest_meta_obj = object_meta_from_oti(&manifest_oti, 16 << 20)
            .map_err(|e| SenderError::Oti(format!("{e}")))?;
        let manifest_encoded_hash = if manifest_codec == CODEC_RAW {
            manifest_hash
        } else {
            hash(&manifest_encoded_bytes)
        };
        let manifest_oid = object_id(
            &tid,
            ROLE_MANIFEST,
            0,
            manifest_codec,
            FEC_ID_RAPTORQ,
            &manifest_meta_obj.oti_bytes,
            &manifest_encoded_hash,
        );
        let manifest_meta = ObjectMetaRecord {
            role: ROLE_MANIFEST,
            transfer_id: tid,
            object_index: 0,
            codec_id: manifest_codec,
            fec_id: FEC_ID_RAPTORQ,
            oti: manifest_meta_obj.oti_bytes,
            raw_hash: manifest_hash,
            encoded_hash: manifest_encoded_hash,
            extensions: vec![],
        };
        let manifest_meta_body = manifest_meta.encode()?;
        let manifest_meta_frame = Af2Frame {
            frame_type: FrameType::ObjectMeta,
            object_id: manifest_oid,
            sbn: 0,
            esi: 0,
            body: manifest_meta_body.clone(),
            t: control_t,
        }
        .to_bytes()?;

        let manifest_source_count = manifest_meta_obj
            .blocks
            .iter()
            .map(|b| b.num_source_symbols)
            .sum();
        let mut manifest_plans = Vec::new();
        let blocks = encode_blocks(&manifest_encoded_bytes, &oti, &mut manifest_plans);
        let manifest_source_packets = source_packets(&blocks);
        debug_assert_eq!(manifest_source_packets.len() as u32, manifest_source_count);

        let manifest_obj_encoder = ObjectEncoder {
            object_id: manifest_oid,
            meta_frame_bytes: manifest_meta_frame,
            bundle_frame_bytes: None,
            blocks,
            source_packets: manifest_source_packets,
            source_symbol_count: manifest_source_count,
            block_source_symbol_counts: manifest_meta_obj
                .blocks
                .iter()
                .map(|b| b.num_source_symbols)
                .collect(),
            next_repair_esi: 0,
            codec_id: manifest_codec,
            encoded_bytes: manifest_encoded_bytes.len() as u64,
            encoded_hash: manifest_encoded_hash,
            meta_record: manifest_meta,
        };

        // 2. Build Root Record & Frame (+ optional CONTROL_BUNDLE for bootstrap)
        let entries_inputs = manifest
            .entries
            .iter()
            .map(|e| EntryIdInput {
                kind: e.kind,
                path: &e.path,
                size: e.content_size,
                entry_hash: e.content_hash,
            })
            .collect::<Vec<_>>();
        let cid = crate::id::content_id(&entries_inputs);

        let root_extensions = if use_compact_symbols {
            vec![crate::tlv::Tlv {
                type_id: crate::root::ROOT_TLV_COMPACT_SYMBOL_T,
                value: (t as u16).to_be_bytes().to_vec(),
            }]
        } else {
            vec![]
        };
        let root_record = RootRecord {
            content_id: cid,
            manifest_object_id: manifest_oid,
            manifest_hash,
            total_raw_size: manifest.total_raw_size,
            entry_count: manifest.entries.len() as u32,
            chunk_count: manifest.chunk_count,
            chunk_raw_size: manifest.chunk_raw_size,
            extensions: root_extensions,
        };
        let root_body = root_record.encode()?;
        let root_frame = Af2Frame {
            frame_type: FrameType::Root,
            object_id: root_record.transfer(),
            sbn: 0,
            esi: 0,
            body: root_body.clone(),
            t: control_t,
        }
        .to_bytes()?;
        let bootstrap_bundle_frame = encode_control_bundle(&[
            (FRAME_TYPE_ROOT, &root_body),
            (FRAME_TYPE_OBJECT_META, &manifest_meta_body),
        ])
        .ok()
        .filter(|b| b.len() <= control_t)
        .and_then(|body| {
            Af2Frame {
                frame_type: FrameType::ControlBundle,
                object_id: tid,
                sbn: 0,
                esi: 0,
                body,
                t: control_t,
            }
            .to_bytes()
            .ok()
        });
        // A 3-record chunk CONTROL_BUNDLE needs 8 + (4+root) + (4+manifest_meta) + (4+chunk_meta)
        // ≈ 362 bytes when ROOT carries the 6-byte compact-symbol TLV.
        let use_bundle =
            8 + (4 + root_body.len()) + (4 + manifest_meta_body.len()) + (4 + 128) <= control_t;

        // 3. Assemble single Canonical Content Stream (non-directory entries only).
        // Manifest entry paths are NFC-normalized (build_manifest), while the
        // caller's items may still carry NFD names (macOS) — match through an
        // NFC-normalized index, never a raw path comparison (a silent miss here
        // would desync every chunk hash from the manifest table).
        //
        // Streamed mode (items == None) skips the stream entirely: chunks are
        // staged at play time and validated against the manifest chunk table.
        let staged_mode = items.is_none();
        let mut stream = Vec::new();
        if let Some(items) = items {
            use std::collections::HashMap;
            use unicode_normalization::UnicodeNormalization;
            let mut item_index: HashMap<String, usize> = HashMap::with_capacity(items.len());
            for (i, (_, path, _)) in items.iter().enumerate() {
                let normalized_path = path.nfc().collect::<String>();
                if item_index.insert(normalized_path.clone(), i).is_some() {
                    return Err(SenderError::Config(format!(
                        "selected items contain duplicate normalized path {normalized_path:?}"
                    )));
                }
            }
            if item_index.len() != manifest.entries.len() {
                return Err(SenderError::Config(format!(
                    "selected item count {} != cached manifest entry count {}",
                    item_index.len(),
                    manifest.entries.len()
                )));
            }
            // Preflight the cached Manifest against the actual item geometry
            // before reserving its attacker/corruption-controlled total. A stale
            // cache that claims GiB/TiB for a tiny selection must return a normal
            // error instead of reaching Vec::reserve and potentially aborting the
            // process (workspace release builds use panic=abort).
            let mut assembled_len = 0u64;
            for e in &manifest.entries {
                let Some(&item_pos) = item_index.get(&e.path) else {
                    return Err(SenderError::Config(format!(
                        "cached manifest entry {:?} is missing from the selected items",
                        e.path
                    )));
                };
                let (item_kind, _, item_bytes) = &items[item_pos];
                if *item_kind != e.kind {
                    return Err(SenderError::Config(format!(
                        "cached manifest entry {:?} kind {} != selected item kind {item_kind}",
                        e.path, e.kind
                    )));
                }
                let item_len = item_bytes.len() as u64;
                if item_len != e.content_size {
                    return Err(SenderError::Config(format!(
                        "cached manifest entry {:?} size {} != selected item size {item_len}",
                        e.path, e.content_size
                    )));
                }
                if e.kind != crate::id::KIND_DIRECTORY {
                    assembled_len = assembled_len.checked_add(item_len).ok_or_else(|| {
                        SenderError::Config("assembled stream length overflow".into())
                    })?;
                }
            }
            if assembled_len != manifest.total_raw_size {
                return Err(SenderError::Config(format!(
                    "assembled stream length {assembled_len} != manifest total_raw_size {} — item set inconsistent with manifest",
                    manifest.total_raw_size
                )));
            }
            let stream_capacity = usize::try_from(assembled_len).map_err(|_| {
                SenderError::Config(format!(
                    "assembled stream length {assembled_len} does not fit this host"
                ))
            })?;
            stream.try_reserve_exact(stream_capacity).map_err(|e| {
                SenderError::Config(format!(
                    "cannot reserve {stream_capacity} bytes for canonical stream: {e}"
                ))
            })?;
            for e in &manifest.entries {
                if e.kind != crate::id::KIND_DIRECTORY {
                    if let Some(&i) = item_index.get(&e.path) {
                        stream.extend_from_slice(&items[i].2);
                    }
                }
            }
            // The manifest is authoritative for total_raw_size; a silently-skipped
            // item (e.g. a stale §9.3 cached manifest replayed against a mutated
            // selection) must fail the build loudly instead of producing tail
            // chunks sliced from `&[]` that only die at play time.
            if stream.len() as u64 != manifest.total_raw_size {
                return Err(SenderError::Config(format!(
                    "assembled stream length {} != manifest total_raw_size {} — item set inconsistent with manifest",
                    stream.len(),
                    manifest.total_raw_size
                )));
            }
        }

        let chunk_count = manifest.chunk_count as usize;
        let mut chunk_encoders = Vec::with_capacity(chunk_count);
        chunk_encoders.resize_with(chunk_count, || None);
        let chunk_repair_esi = vec![0u32; chunk_count];
        let chunk_repair_replay_cursor = vec![0u64; chunk_count];

        // Validate + index the host pre-encoded chunks against the assembled
        // canonical stream (the authoritative chunking lives in the manifest).
        let mut preencoded_chunks: Vec<Option<PreencodedChunk>> =
            (0..chunk_count).map(|_| None).collect();
        for (index, pc) in preencoded {
            let idx = index as usize;
            if idx >= chunk_count {
                return Err(SenderError::Config(format!(
                    "preencoded chunk index {index} out of range (chunk_count {chunk_count})"
                )));
            }
            if preencoded_chunks[idx].is_some() {
                return Err(SenderError::Config(format!(
                    "preencoded chunk {index} provided twice"
                )));
            }
            if let PreencodedChunk::Encoded(codec, bytes) = &pc {
                if *codec != CODEC_ZSTD && *codec != CODEC_XZ {
                    return Err(SenderError::Config(format!(
                        "preencoded chunk {index} codec {codec} must be Zstd/Xz (send RawMarker for RAW)"
                    )));
                }
                let start = idx as u64 * u64::from(manifest.chunk_raw_size);
                let raw_len = (manifest.total_raw_size.saturating_sub(start))
                    .min(u64::from(manifest.chunk_raw_size)) as usize;
                if bytes.len() >= raw_len {
                    return Err(SenderError::Config(format!(
                        "preencoded chunk {index} violates strictly-smaller ({} >= {raw_len})",
                        bytes.len()
                    )));
                }
                let start_usize = usize::try_from(start).map_err(|_| {
                    SenderError::Config(format!(
                        "preencoded chunk {index} offset does not fit this host"
                    ))
                })?;
                let end = start_usize.checked_add(raw_len).ok_or_else(|| {
                    SenderError::Config(format!(
                        "preencoded chunk {index} canonical range overflow"
                    ))
                })?;
                let raw = stream.get(start_usize..end).ok_or_else(|| {
                    SenderError::Config(format!(
                        "preencoded chunk {index} canonical range is unavailable"
                    ))
                })?;
                let decoded =
                    crate::chunk::decode_chunk(*codec, bytes, raw_len, manifest.chunk_raw_size)
                        .map_err(|e| {
                            SenderError::Config(format!(
                                "preencoded chunk {index} failed bounded decode: {e}"
                            ))
                        })?;
                if decoded.as_slice() != raw {
                    return Err(SenderError::Config(format!(
                        "preencoded chunk {index} does not decode to its canonical raw slice"
                    )));
                }
            }
            preencoded_chunks[idx] = Some(pc);
        }

        let mut inline_small_frame = None;
        if !staged_mode && chunk_count == 1 {
            let (chunk_codec, chunk_encoded): (u8, Cow<'_, [u8]>) = match &preencoded_chunks[0] {
                Some(PreencodedChunk::RawMarker) => (CODEC_RAW, Cow::Borrowed(&stream)),
                Some(PreencodedChunk::Encoded(c, bytes)) => (*c, Cow::Borrowed(bytes)),
                None => {
                    let (c, e) = encode_chunk(&stream);
                    (c, Cow::Owned(e))
                }
            };
            inline_small_frame = Self::build_inline_small_frame(
                tid,
                control_t,
                config.chunk_raw_size,
                manifest_codec,
                &manifest_encoded_bytes,
                chunk_codec,
                chunk_encoded.as_ref(),
            );
        }

        let initial_state = if inline_small_frame.is_some() {
            PlaylistState::InlineSmall
        } else if bootstrap_bundle_frame.is_some() {
            PlaylistState::BootstrapBundle(4)
        } else {
            PlaylistState::BootstrapRoot(4)
        };

        Ok(Self {
            config,
            control_t,
            use_compact_symbols,
            transfer_id: tid,
            root_record,
            root_body,
            root_frame_bytes: root_frame,
            manifest_bytes,
            manifest_codec,
            manifest_encoded_bytes,
            manifest_meta_body,
            bootstrap_bundle_frame,
            inline_small_frame,
            inline_fec_enabled: false,
            inline_fec_state: None,
            manifest_encoder: manifest_obj_encoder,
            manifest_cadence: ManifestCadence::new(manifest_source_count, use_bundle),
            stream,
            chunk_encoders,
            encoder_lru: Vec::new(),
            encoder_bytes: 0,
            chunk_plan: Vec::new(),
            chunk_repair_esi,
            chunk_repair_replay_cursor,
            preencoded_chunks,
            chunk_hashes: manifest.chunk_hashes,
            staged_mode,
            staged_chunks: vec![None; chunk_count],
            epoch: 1,
            first_chunk: 0,
            state: initial_state,
            global_frame_count: 0,
            first_pass_bytes: 0,
            largest_reservation: 0,
            repair_sweep: 0,
            local_repair: false,
            manifest_repair_replay_cursor: 0,
        })
    }

    fn build_inline_small_frame(
        tid: [u8; 16],
        t: usize,
        chunk_raw_size: u32,
        manifest_codec: u8,
        manifest_encoded: &[u8],
        chunk_codec: u8,
        chunk_encoded: &[u8],
    ) -> Option<Vec<u8>> {
        let body = encode_inline_small(
            manifest_codec,
            chunk_codec,
            chunk_raw_size,
            manifest_encoded,
            chunk_encoded,
        )?;
        if body.len() > t {
            return None;
        }
        Af2Frame {
            frame_type: FrameType::InlineSmall,
            object_id: tid,
            sbn: 0,
            esi: 0,
            body,
            t,
        }
        .to_bytes()
        .ok()
    }

    fn build_inline_fec_state(
        t: usize,
        manifest_encoded: &[u8],
        chunk_codec: u8,
        chunk_encoded: &[u8],
    ) -> Option<InlineFecState> {
        let sym_t = t.checked_sub(INLINE_FEC_HEADER_SIZE)?;
        if sym_t < 240 || !sym_t.is_multiple_of(8) {
            return None;
        }
        let manifest_len = u16::try_from(manifest_encoded.len()).ok()?;
        let data_len = u16::try_from(chunk_encoded.len()).ok()?;
        if manifest_len == 0 || data_len == 0 {
            return None;
        }
        let combined_len = manifest_encoded.len().checked_add(chunk_encoded.len())?;
        if combined_len > 16 * sym_t {
            return None;
        }
        let mut combined = Vec::with_capacity(combined_len);
        combined.extend_from_slice(manifest_encoded);
        combined.extend_from_slice(chunk_encoded);
        let oti = ObjectTransmissionInformation::new(combined_len as u64, sym_t as u16, 1, 1, 8);
        let mut plans = Vec::new();
        let mut blocks = encode_blocks(&combined, &oti, &mut plans);
        let encoder = blocks.pop()?;
        let source_packets = encoder.source_packets();
        let k = source_packets.len() as u32;
        if k == 0 || k > 16 {
            return None;
        }
        Some(InlineFecState {
            data_codec: chunk_codec,
            manifest_len,
            data_len,
            encoder,
            source_packets,
            k,
            cursor: 0,
            replay_cursor: 0,
        })
    }

    /// Enable the multi-tile `INLINE_FEC` (`frame_type = 7`, `AFF2`) fast path
    /// for single-chunk micro-transfers up to `16 × (T - 16)` bytes (when not
    /// already using 1-frame `INLINE_SMALL`). Must be called before playback.
    pub fn enable_inline_fec(&mut self) {
        if self.global_frame_count != 0 {
            return;
        }
        self.inline_fec_enabled = true;
        if self.inline_small_frame.is_some() || self.staged_mode || self.chunk_encoders.len() != 1 {
            return;
        }
        let (chunk_codec, chunk_encoded): (u8, Cow<'_, [u8]>) = match &self.preencoded_chunks[0] {
            Some(PreencodedChunk::RawMarker) => (CODEC_RAW, Cow::Borrowed(&self.stream)),
            Some(PreencodedChunk::Encoded(c, bytes)) => (*c, Cow::Borrowed(bytes)),
            None => {
                let (c, e) = encode_chunk(&self.stream);
                (c, Cow::Owned(e))
            }
        };
        if let Some(state) = Self::build_inline_fec_state(
            self.config.symbol_size,
            &self.manifest_encoded_bytes,
            chunk_codec,
            chunk_encoded.as_ref(),
        ) {
            self.inline_fec_state = Some(state);
            self.state = PlaylistState::InlineFec;
        }
    }

    fn try_activate_inline_small_staged(&mut self) -> bool {
        if !self.staged_mode || self.chunk_encoders.len() != 1 {
            return false;
        }
        let Some((codec, bytes)) = self.staged_chunks[0].as_ref() else {
            return false;
        };
        if let Some(frame) = Self::build_inline_small_frame(
            self.transfer_id,
            self.control_t,
            self.config.chunk_raw_size,
            self.manifest_codec,
            &self.manifest_encoded_bytes,
            *codec,
            bytes,
        ) {
            self.staged_chunks[0] = None;
            self.inline_small_frame = Some(frame);
            self.state = PlaylistState::InlineSmall;
            return true;
        }
        if self.inline_fec_enabled {
            if let Some(state) = Self::build_inline_fec_state(
                self.config.symbol_size,
                &self.manifest_encoded_bytes,
                *codec,
                bytes,
            ) {
                self.staged_chunks[0] = None;
                self.inline_fec_state = Some(state);
                self.state = PlaylistState::InlineFec;
                return true;
            }
        }
        false
    }

    pub fn transfer_id(&self) -> [u8; 16] {
        self.transfer_id
    }

    pub fn content_id(&self) -> [u8; 32] {
        self.root_record.content_id
    }

    /// Encoded Manifest bytes — the §9.3 resend-cache payload. Deterministic:
    /// the same items + chunk_raw_size always produce the same bytes, so a
    /// cached copy can be handed back to [`Self::from_manifest`] to rebuild
    /// this sender without re-running the hash pass.
    pub fn manifest_bytes(&self) -> &[u8] {
        &self.manifest_bytes
    }

    /// Choose the first chunk before bootstrap. The rest of the pass wraps
    /// around, so even receivers without a checkpoint see every source once.
    pub fn set_start_chunk(&mut self, index: u32) -> Result<(), SenderError> {
        if self.global_frame_count != 0 || index as usize >= self.chunk_encoders.len() {
            return Err(SenderError::Config(
                "invalid start chunk or playback already started".into(),
            ));
        }
        self.first_chunk = index as usize;
        Ok(())
    }

    /// First-pass position in canonical bytes, prorated within the active
    /// window (including its repairs). Only a real epoch wrap reaches 100%.
    pub fn first_pass_position(&self) -> u64 {
        let total = self.root_record.total_raw_size;
        if self.epoch > 1 {
            return total;
        }
        if matches!(self.state, PlaylistState::InlineSmall | PlaylistState::InlineFec) {
            return if self.global_frame_count > 0 { total } else { 0 };
        }
        let PlaylistState::ChunkLoop {
            chunk_index,
            symbol_index,
            symbols_target,
            ..
        } = self.state
        else {
            return 0;
        };
        let n = self.chunk_encoders.len();
        let chunk = u64::from(self.config.chunk_raw_size);
        let ord = (chunk_index + n - self.first_chunk) % n;
        if self.local_repair {
            if let Some((_, g_end)) = self.epoch1_group_bounds(ord) {
                // Prefix length before the next physical chunk, including a
                // possibly short wrapped tail. Never walk a 128 GiB plan per UI tick.
                let covered = g_end as u64 * chunk;
                let includes_tail = self.first_chunk + g_end >= n;
                return covered - if includes_tail { n as u64 * chunk - total } else { 0 };
            }
        }
        let start = self.first_chunk as u64 * chunk;
        let offset = chunk_index as u64 * chunk;
        let prior = if offset >= start {
            offset - start
        } else {
            total - start + offset
        };
        let length = chunk.min(total - offset);
        prior + length * u64::from(symbol_index) / u64::from(symbols_target)
    }

    /// True when a complete small object uses the inline fast path.
    pub fn is_inline(&self) -> bool {
        matches!(self.state, PlaylistState::InlineSmall | PlaylistState::InlineFec)
    }

    fn emit_inline_fec_frame(&mut self) -> Result<Vec<u8>, SenderError> {
        let t = self.config.symbol_size;
        let sym_t = t - INLINE_FEC_HEADER_SIZE;
        let st = self.inline_fec_state.as_mut().unwrap();
        let (esi, sym_bytes) = if st.cursor < st.k {
            let pkt = &st.source_packets[st.cursor as usize];
            st.cursor += 1;
            (pkt.payload_id().encoding_symbol_id(), pkt.data().to_vec())
        } else {
            let repair_ord = st.cursor - st.k;
            if st.cursor > MAX_ESI {
                let replay_space = MAX_ESI.saturating_sub(st.k).saturating_add(1).max(1);
                let ord = (st.replay_cursor % u64::from(replay_space)) as u32;
                st.replay_cursor = st.replay_cursor.wrapping_add(1);
                let pkt = &st.encoder.repair_packets(ord, 1)[0];
                (pkt.payload_id().encoding_symbol_id(), pkt.data().to_vec())
            } else {
                st.cursor += 1;
                let pkt = &st.encoder.repair_packets(repair_ord, 1)[0];
                (pkt.payload_id().encoding_symbol_id(), pkt.data().to_vec())
            }
        };
        let mut padded_sym = sym_bytes;
        padded_sym.resize(sym_t, 0);
        let body = encode_inline_fec_body(
            self.manifest_codec,
            st.data_codec,
            self.config.chunk_raw_size,
            st.manifest_len,
            st.data_len,
            &padded_sym,
        );
        let red = (st.k * u32::from(self.config.redundancy_pct)).div_ceil(100).max(1);
        let epoch_len = u64::from((st.k + red).max(6));
        if self.global_frame_count.is_multiple_of(epoch_len) {
            self.epoch = self.epoch.saturating_add(1);
        }
        Ok(Af2Frame {
            frame_type: FrameType::InlineFec,
            object_id: self.transfer_id,
            sbn: 0,
            esi,
            body,
            t,
        }
        .to_bytes()?)
    }

    /// Playlist position: `Some(chunk)` once playback is inside a chunk's
    /// window, `None` during bootstrap. Streamed hosts use this to prefetch
    /// the upcoming chunk (stage current + next).
    pub fn current_chunk_index(&self) -> Option<u32> {
        match self.state {
            PlaylistState::ChunkLoop { chunk_index, .. } => Some(chunk_index as u32),
            _ => None,
        }
    }

    /// 1-based broadcast epoch. Together with [`Self::current_chunk_index`]
    /// this distinguishes consecutive windows — a single-chunk transfer
    /// keeps the same chunk index across every epoch wrap, so hosts keying
    /// per-window prefetch state on the index alone go stale.
    pub fn epoch(&self) -> u32 {
        self.epoch
    }

    /// True while `staged_chunks[index]` still holds prefetched bytes. Hosts
    /// reconcile their armed-set against this instead of guessing consumption
    /// timing: staged bytes are consumed lazily — for a multi-chunk advance
    /// inside `advance_past_chunk` (before the state flips), but for an epoch
    /// wrap on the single chunk at the NEW window's first META emission (the
    /// wrap's `ensure(0)` early-returns while the encoder is still alive).
    /// Keying armed-invalidation on the window change alone therefore either
    /// re-requests redundantly (burning a worker round-trip per epoch) or
    /// stalls; asking the core is exact.
    pub fn is_staged(&self, index: u32) -> bool {
        let idx = index as usize;
        self.staged_chunks.get(idx).is_some_and(|s| s.is_some())
            || self.chunk_encoders.get(idx).is_some_and(|e| e.is_some())
    }

    /// Provide one chunk's ENCODED bytes to a streamed sender
    /// ([`Self::from_manifest_streamed`]). Fail-closed against the manifest
    /// chunk table: RAW bytes must be exactly the canonical slice length and
    /// hash to the table entry; Zstd/Xz bytes must be strictly smaller AND
    /// either carry a host-precomputed RAW digest (`stage_chunk_with_raw_hash`)
    /// matching the table entry or bounded-decompress here to bytes hashing to
    /// that entry. The staged bytes are consumed when the playlist reaches the
    /// chunk and dropped when the window moves on. A deterministic re-encode
    /// keeps the object_id stable and preserves receiver progress; a different
    /// valid encoding is safe but restarts any unfinished decoder for that
    /// chunk index.
    pub fn stage_chunk(
        &mut self,
        index: u32,
        codec_id: u8,
        bytes: Vec<u8>,
    ) -> Result<(), SenderError> {
        self.stage_chunk_inner(index, codec_id, bytes, None)
    }

    /// [`Self::stage_chunk`] with a host-precomputed BLAKE3-256 of the RAW
    /// chunk bytes (32 bytes; empty slice = none). The digest path exists so
    /// browser hosts hash on the worker thread instead of the render thread
    /// (an 8 MiB in-core hash costs ~20 ms of main-thread jank per stage).
    /// Trust boundary: the digest proves the worker assembled the exact
    /// bytes it hashed — a buggy worker corrupting content is still caught
    /// by the receiver's §11 manifest gate; this is an own-host sanity
    /// check, not an adversarial boundary.
    pub fn stage_chunk_with_raw_hash(
        &mut self,
        index: u32,
        codec_id: u8,
        bytes: Vec<u8>,
        raw_hash: [u8; 32],
    ) -> Result<(), SenderError> {
        self.stage_chunk_inner(index, codec_id, bytes, Some(raw_hash))
    }

    fn stage_chunk_inner(
        &mut self,
        index: u32,
        codec_id: u8,
        bytes: Vec<u8>,
        precomputed_raw_hash: Option<[u8; 32]>,
    ) -> Result<(), SenderError> {
        if !self.staged_mode {
            return Err(SenderError::Config(
                "stage_chunk is only valid for streamed senders (from_manifest_streamed)".into(),
            ));
        }
        let idx = index as usize;
        if idx >= self.chunk_encoders.len() {
            return Err(SenderError::Config(format!(
                "stage_chunk index {index} out of range (chunk_count {})",
                self.chunk_encoders.len()
            )));
        }
        if self.staged_chunks[idx].is_some() {
            // Already armed for this chunk's next need (the host prefetches
            // the next epoch's copy while the current window is still live —
            // see retire_chunk, which keeps the slot).
            return Ok(());
        }
        if let Some(enc) = self.chunk_encoders[idx].as_ref() {
            if enc.codec_id == codec_id && enc.encoded_bytes == bytes.len() as u64 {
                let encoded_digest = if codec_id == CODEC_RAW {
                    precomputed_raw_hash.unwrap_or_else(|| hash(&bytes))
                } else {
                    hash(&bytes)
                };
                if enc.encoded_hash == encoded_digest {
                    return Ok(());
                }
            }
        }
        let start = u64::from(idx as u32) * u64::from(self.config.chunk_raw_size);
        let canonical_len = self
            .root_record
            .total_raw_size
            .saturating_sub(start)
            .min(u64::from(self.config.chunk_raw_size)) as usize;
        let raw_hash = match codec_id {
            CODEC_RAW => {
                if bytes.len() != canonical_len {
                    return Err(SenderError::Config(format!(
                        "staged RAW chunk {index} length {} != canonical {canonical_len}",
                        bytes.len()
                    )));
                }
                // Worker-precomputed digest when provided (main-thread
                // friendliness); in-core hash otherwise (native/tests).
                precomputed_raw_hash.unwrap_or_else(|| hash(&bytes))
            }
            CODEC_ZSTD | CODEC_XZ => {
                // §10.1 dual-end invariant. Browser hosts may supply the RAW
                // digest computed on their worker thread and avoid a redundant
                // 30-80 ms render-thread decompression here. Native/no-digest
                // callers retain the strict bounded-decode + hash gate below.
                // A zero-length "encoded object" must never be armed: the
                // digest fast path would accept it without decoding, and the
                // encoder build later divides by zero inside raptorq.
                if bytes.is_empty() {
                    return Err(SenderError::Config(format!(
                        "staged chunk {index}: empty compressed payload (encoded object must be >= 1 byte)"
                    )));
                }
                if bytes.len() >= canonical_len {
                    return Err(SenderError::Config(format!(
                        "staged chunk {index} violates strictly-smaller ({} >= {canonical_len})",
                        bytes.len()
                    )));
                }
                match precomputed_raw_hash {
                    Some(digest) => digest,
                    None => {
                        let raw = crate::chunk::decode_chunk(
                            codec_id,
                            &bytes,
                            canonical_len,
                            self.config.chunk_raw_size,
                        )
                        .map_err(|e| {
                            SenderError::Config(format!("staged chunk {index} decode: {e}"))
                        })?;
                        hash(&raw)
                    }
                }
            }
            other => {
                return Err(SenderError::Config(format!(
                    "staged chunk {index} codec {other} must be RAW/Zstd/Xz"
                )));
            }
        };
        if raw_hash != self.chunk_hashes[idx] {
            return Err(SenderError::Config(format!(
                "staged chunk {index} hash mismatch — bytes disagree with the manifest chunk table"
            )));
        }
        self.staged_chunks[idx] = Some((codec_id, bytes));
        Ok(())
    }

    /// Produce the next wire frame according to the standard automatic playlist.
    ///
    /// Transactional: a failed call (e.g. [`SenderError::ChunkNotStaged`] in
    /// streamed mode) leaves EVERY piece of emission state untouched — the
    /// interleave counters, the per-chunk repair ESI cursor and the playlist
    /// position. Hosts may therefore "stage-and-retry" on error and get the
    /// exact frame sequence an always-staged sender would have produced;
    /// without the rollback every failed attempt would silently consume one
    /// interleave beat and desync the schedule.
    pub fn next_frame(&mut self) -> Result<Vec<u8>, SenderError> {
        let counters = (
            self.global_frame_count,
            self.manifest_repair_replay_cursor,
            self.local_repair,
        );
        let cursor_chunk = match self.state {
            PlaylistState::ChunkLoop { chunk_index, .. } => Some(chunk_index),
            _ => None,
        };
        let cursor_checkpoint =
            cursor_chunk.map(|i| (self.chunk_repair_esi[i], self.chunk_repair_replay_cursor[i]));
        let manifest_repair_checkpoint = self.manifest_encoder.next_repair_esi;
        self.global_frame_count = self.global_frame_count.wrapping_add(1);
        let result = self.step();
        if result.is_err() {
            (
                self.global_frame_count,
                self.manifest_repair_replay_cursor,
                self.local_repair,
            ) = counters;
            self.manifest_encoder.next_repair_esi = manifest_repair_checkpoint;
            if let (Some(i), Some((cursor, replay_cursor))) = (cursor_chunk, cursor_checkpoint) {
                self.chunk_repair_esi[i] = cursor;
                self.chunk_repair_replay_cursor[i] = replay_cursor;
                // The LIVE encoder's internal cursor is the authoritative
                // value while its window is active (the persisted array only
                // feeds encoder rebuilds). Without restoring it too, a failed
                // advance AFTER a symbol fetch permanently burned repair
                // ordinals — the retry resumed past ESIs that were never
                // displayed, silently shrinking the receiver's fountain pool.
                if let Some(enc) = &mut self.chunk_encoders[i] {
                    enc.next_repair_esi = cursor;
                }
            }
        }
        result
    }

    fn step(&mut self) -> Result<Vec<u8>, SenderError> {
        match self.state {
            PlaylistState::InlineSmall => {
                // Advance one logical epoch every 6 frames (one full 6-QR or
                // 1.5x 4-QR screen) so bounded-repeat exporters (e.g. MP4) stop
                // deterministically after `6 * repeats` frames.
                if self.global_frame_count.is_multiple_of(6) {
                    self.epoch = self.epoch.saturating_add(1);
                }
                Ok(self.inline_small_frame.as_ref().unwrap().clone())
            }
            PlaylistState::InlineFec => self.emit_inline_fec_frame(),
            PlaylistState::BootstrapBundle(rem) => {
                if self.global_frame_count == 1
                    && self.staged_mode
                    && self.chunk_encoders.len() == 1
                {
                    if self.staged_chunks[0].is_none() {
                        return Err(SenderError::ChunkNotStaged(0));
                    }
                    if self.try_activate_inline_small_staged() {
                        return match self.state {
                            PlaylistState::InlineSmall => {
                                Ok(self.inline_small_frame.as_ref().unwrap().clone())
                            }
                            PlaylistState::InlineFec => self.emit_inline_fec_frame(),
                            _ => unreachable!(),
                        };
                    }
                }
                if rem <= 1 {
                    let target = self.manifest_encoder.source_symbol_count.max(4);
                    self.state = PlaylistState::BootstrapManifestSymbols(target);
                } else {
                    self.state = PlaylistState::BootstrapBundle(rem - 1);
                }
                Ok(self.bootstrap_bundle_frame.as_ref().unwrap().clone())
            }
            PlaylistState::BootstrapRoot(rem) => {
                if self.global_frame_count == 1
                    && self.staged_mode
                    && self.chunk_encoders.len() == 1
                {
                    if self.staged_chunks[0].is_none() {
                        return Err(SenderError::ChunkNotStaged(0));
                    }
                    if self.try_activate_inline_small_staged() {
                        return match self.state {
                            PlaylistState::InlineSmall => {
                                Ok(self.inline_small_frame.as_ref().unwrap().clone())
                            }
                            PlaylistState::InlineFec => self.emit_inline_fec_frame(),
                            _ => unreachable!(),
                        };
                    }
                }
                if rem <= 1 {
                    self.state = PlaylistState::BootstrapManifestMeta(4);
                } else {
                    self.state = PlaylistState::BootstrapRoot(rem - 1);
                }
                Ok(self.root_frame_bytes.clone())
            }
            PlaylistState::BootstrapManifestMeta(rem) => {
                if rem <= 1 {
                    // A Manifest is required to materialize even a transfer whose
                    // chunks are already complete. Send its full source pass at
                    // channel rate instead of leaving all but 32 symbols to the
                    // background interleave.
                    let target = self.manifest_encoder.source_symbol_count.max(4);
                    self.state = PlaylistState::BootstrapManifestSymbols(target);
                } else {
                    self.state = PlaylistState::BootstrapManifestMeta(rem - 1);
                }
                Ok(self.manifest_encoder.meta_frame_bytes.clone())
            }
            PlaylistState::BootstrapManifestSymbols(rem) => {
                let target = self.manifest_encoder.source_symbol_count;
                let symbol_idx = target.max(4) - rem;
                // A large Manifest can span many seconds. Allow late lock without
                // skipping any of the source symbols in this initial pass.
                if symbol_idx >= 24 {
                    if let Some(bundle) = &self.bootstrap_bundle_frame {
                        if self.global_frame_count.is_multiple_of(31) {
                            return Ok(bundle.clone());
                        }
                    } else {
                        match self.global_frame_count % 31 {
                            0 => return Ok(self.root_frame_bytes.clone()),
                            8 => return Ok(self.manifest_encoder.meta_frame_bytes.clone()),
                            _ => {}
                        }
                    }
                }
                if rem <= 1 && !self.chunk_encoders.is_empty() {
                    // Preserve next_frame's transactional guarantee before consuming
                    // the final Manifest symbol/repair ESI.
                    if self.try_activate_inline_small_staged() {
                        return match self.state {
                            PlaylistState::InlineSmall => {
                                Ok(self.inline_small_frame.as_ref().unwrap().clone())
                            }
                            PlaylistState::InlineFec => self.emit_inline_fec_frame(),
                            _ => unreachable!(),
                        };
                    }
                    self.ensure_chunk_encoder_inner(self.first_chunk, true)?;
                    self.refresh_chunk_control_frames(self.first_chunk);
                }
                // Cover all four positions even when the manifest fits in one
                // QR. Remaining slots carry fresh repairs, never duplicate ESIs.
                let frame = if symbol_idx < target {
                    self.get_manifest_symbol_frame(symbol_idx)?
                } else {
                    self.get_manifest_interleave_frame()?
                };
                if rem <= 1 {
                    if !self.chunk_encoders.is_empty() {
                        let total_target = self.chunk_target_symbols(self.first_chunk);
                        self.state = PlaylistState::ChunkLoop {
                            chunk_index: self.first_chunk,
                            preamble: 0,
                            symbol_index: 0,
                            symbols_target: total_target,
                        };
                    } else if self.bootstrap_bundle_frame.is_some() {
                        // Manifest-only transfer: cycle back
                        self.state = PlaylistState::BootstrapBundle(4);
                    } else {
                        self.state = PlaylistState::BootstrapRoot(4);
                    }
                } else {
                    self.state = PlaylistState::BootstrapManifestSymbols(rem - 1);
                }
                Ok(frame)
            }
            PlaylistState::EpochManifestWindow {
                meta_count,
                symbols_remaining,
            } => {
                // Long recovery windows must repeat ROOT/META so a receiver that
                // joins inside the window can immediately bind the object.
                if let Some(bundle) = &self.bootstrap_bundle_frame {
                    if meta_count > 0 || self.global_frame_count.is_multiple_of(31) {
                        self.state = PlaylistState::EpochManifestWindow {
                            meta_count: 0,
                            symbols_remaining,
                        };
                        return Ok(bundle.clone());
                    }
                } else {
                    if self.global_frame_count.is_multiple_of(31) {
                        return Ok(self.root_frame_bytes.clone());
                    }
                    if meta_count > 0 || self.global_frame_count.is_multiple_of(17) {
                        self.state = PlaylistState::EpochManifestWindow {
                            meta_count: meta_count.saturating_sub(1),
                            symbols_remaining,
                        };
                        return Ok(self.manifest_encoder.meta_frame_bytes.clone());
                    }
                }

                let start = self.sweep_start(self.epoch, self.repair_sweep);
                // Preserve next_frame's transactional guarantee: staging may
                // fail in streamed mode, so perform that fallible check before
                // consuming the final Manifest repair ESI.
                if symbols_remaining <= 1 {
                    self.ensure_chunk_encoder_inner(start, false)?;
                    self.refresh_chunk_control_frames(start);
                }
                let frame = self.get_manifest_interleave_frame()?;
                if symbols_remaining <= 1 {
                    let k = self.chunk_encoders[start]
                        .as_ref()
                        .map(|e| e.source_symbol_count)
                        .unwrap_or(1);
                    let target = self.chunk_target_symbols(start);
                    self.state = PlaylistState::ChunkLoop {
                        chunk_index: start,
                        preamble: 0,
                        symbol_index: k,
                        symbols_target: target,
                    };
                } else {
                    self.state = PlaylistState::EpochManifestWindow {
                        meta_count: 0,
                        symbols_remaining: symbols_remaining - 1,
                    };
                }
                Ok(frame)
            }
            PlaylistState::ChunkLoop {
                chunk_index,
                preamble,
                symbol_index,
                symbols_target,
            } => {
                let has_bundle = self.chunk_encoders[chunk_index]
                    .as_ref()
                    .is_some_and(|e| e.bundle_frame_bytes.is_some());
                if has_bundle {
                    // Compact CONTROL_BUNDLE preamble: slots 0, 4, 7 carry
                    // ROOT + MANIFEST_META + CHUNK_META across two consecutive
                    // 4-QR and 6-QR display ticks (0 & 4 span 4-QR ticks; 0 & 7
                    // span 6-QR ticks), so alternate-screen capture always locks
                    // immediately with only 3 control frames (2 for short tails).
                    if matches!(preamble, 0 | 4 | 7) {
                        let next = if preamble == 7
                            || (preamble == 4 && symbols_target - symbol_index < 64)
                        {
                            8
                        } else {
                            preamble + 1
                        };
                        self.state = PlaylistState::ChunkLoop {
                            chunk_index,
                            preamble: next,
                            symbol_index,
                            symbols_target,
                        };
                        let enc = self.chunk_encoders[chunk_index].as_ref().unwrap();
                        return Ok(enc.bundle_frame_bytes.as_ref().unwrap().clone());
                    }
                } else if matches!(preamble, 0 | 1 | 2 | 4 | 7) {
                    // Fallback for small T (< 360): ROOT, META, META, data, META, data, data, META.
                    let next = if preamble == 2 && symbols_target - symbol_index < 64 {
                        8 // keep short tails cheap
                    } else {
                        preamble + 1
                    };
                    self.state = PlaylistState::ChunkLoop {
                        chunk_index,
                        preamble: next,
                        symbol_index,
                        symbols_target,
                    };
                    if preamble == 0 {
                        return Ok(self.root_frame_bytes.clone());
                    }
                    let enc = self.chunk_encoders[chunk_index].as_ref().unwrap();
                    return Ok(enc.meta_frame_bytes.clone());
                }

                if preamble == 8 {
                    match self.manifest_cadence.role(self.global_frame_count) {
                        Interleave::ControlBundle => {
                            let enc = self.chunk_encoders[chunk_index].as_ref().unwrap();
                            if let Some(bundle) = &enc.bundle_frame_bytes {
                                return Ok(bundle.clone());
                            }
                            return Ok(enc.meta_frame_bytes.clone());
                        }
                        Interleave::Root => return Ok(self.root_frame_bytes.clone()),
                        Interleave::ChunkMeta => {
                            let enc = self.chunk_encoders[chunk_index].as_ref().unwrap();
                            return Ok(enc.meta_frame_bytes.clone());
                        }
                        Interleave::ManifestMeta => {
                            return Ok(self.manifest_encoder.meta_frame_bytes.clone())
                        }
                        Interleave::ManifestRepair => return self.get_manifest_interleave_frame(),
                        Interleave::Data => {}
                    }
                }

                let frame = match self.get_chunk_symbol_frame(chunk_index, symbol_index)? {
                    Some(f) => f,
                    None => {
                        // Defensive only: repair exhaustion normally falls back
                        // to source replay. If an encoder cannot emit anything,
                        // advance rather than wedge the playlist.
                        self.advance_past_chunk(chunk_index)?;
                        if let PlaylistState::ChunkLoop { preamble, .. } = &mut self.state {
                            *preamble = 1;
                        }
                        return Ok(self.root_frame_bytes.clone());
                    }
                };
                let next_idx = symbol_index + 1;
                if next_idx >= symbols_target {
                    self.advance_past_chunk(chunk_index)?;
                } else {
                    self.state = PlaylistState::ChunkLoop {
                        chunk_index,
                        preamble: (preamble + 1).min(8),
                        symbol_index: next_idx,
                        symbols_target,
                    };
                }
                Ok(frame)
            }
        }
    }

    /// Chunk `chunk_index` is finished (symbol target reached, or its repair
    /// window target reached: move the playlist to the next chunk —
    /// or, at wraparound, restart at the selected first chunk. Later epochs
    /// skip the normal source-symbol pass and send fresh repair ESIs (§9.2),
    /// resuming from the persisted ordinal (source replay only at exhaustion).
    ///
    /// The next chunk's encoder is built BEFORE the current one is freed and
    /// the state moves: in streamed mode an unstaged next chunk fails here
    /// with [`SenderError::ChunkNotStaged`] while the playlist state stays
    /// intact, so the host can stage the chunk and resume exactly where it
    /// stopped.
    fn advance_past_chunk(&mut self, chunk_index: usize) -> Result<(), SenderError> {
        if let Some((next, local_repair)) = self.window_successor(chunk_index) {
            let sources = self.epoch == 1 && !local_repair;
            // Fallible staging must precede all playlist state changes.
            self.ensure_chunk_encoder_inner(next, sources)?;
            self.local_repair = local_repair;
            self.refresh_chunk_control_frames(next);
            let k = self.chunk_encoders[next].as_ref().unwrap().source_symbol_count;
            let target = self.chunk_target_symbols(next);
            self.retire_chunk(chunk_index);
            self.state = PlaylistState::ChunkLoop {
                chunk_index: next,
                preamble: 0,
                symbol_index: if sources { 0 } else { k },
                symbols_target: target,
            };
        } else {
            self.retire_chunk(chunk_index);
            self.local_repair = false;
            if self.epoch == 2 && self.repair_sweep < self.extra_sweeps() {
                self.repair_sweep += 1;
            } else {
                self.epoch = self.epoch.saturating_add(1);
                self.repair_sweep = 0;
            }
            let manifest_k = self.manifest_encoder.source_symbol_count;
            let redundancy =
                (u64::from(manifest_k) * u64::from(self.config.redundancy_pct) / 100).max(1) as u32;
            self.state = PlaylistState::EpochManifestWindow {
                meta_count: 2,
                symbols_remaining: manifest_k.saturating_add(redundancy),
            };
        }
        Ok(())
    }

    /// Drop the Pass-1 `source_packets` copy (Epoch 2+ only emits repair
    /// symbols) while keeping the `SourceBlockEncoder` hot in the bounded LRU
    /// cache so progressive repair sweeps switch chunks in 0 ms without
    /// multi-second matrix rebuild stalls.
    fn retire_chunk(&mut self, chunk_index: usize) {
        if let Some(enc) = self.chunk_encoders[chunk_index].as_mut() {
            enc.source_packets = Vec::new();
        }
        self.touch_encoder_lru(chunk_index);
        self.evict_encoder_cache(Some(chunk_index));
    }

    fn touch_encoder_lru(&mut self, index: usize) {
        if let Some(pos) = self.encoder_lru.iter().position(|&i| i == index) {
            self.encoder_lru.remove(pos);
        }
        self.encoder_lru.push(index);
    }

    fn evict_encoder_cache(&mut self, keep: Option<usize>) {
        let mut cursor = 0;
        while (self.encoder_lru.len() > MAX_CACHED_CHUNK_ENCODERS
            || self.encoder_bytes > MAX_CACHED_ENCODER_HEAP_BYTES)
            && cursor < self.encoder_lru.len()
        {
            let cand = self.encoder_lru[cursor];
            if keep == Some(cand) {
                cursor += 1;
                continue;
            }
            self.encoder_lru.remove(cursor);
            if let Some(evicted) = self.chunk_encoders[cand].take() {
                self.encoder_bytes = self
                    .encoder_bytes
                    .saturating_sub(estimated_encoder_heap(evicted.encoded_bytes));
            }
        }
    }

    fn remaining_chunks_for_index(&self, index: usize) -> u32 {
        let n = self.chunk_encoders.len();
        if n == 0 {
            return 0;
        }
        let start = self.sweep_start(self.epoch, self.repair_sweep);
        let ord = (index + n - start) % n;
        (n.saturating_sub(1 + ord)) as u32
    }

    fn refresh_chunk_control_frames(&mut self, index: usize) {
        if self.control_t < 376 {
            return;
        }
        let remaining = self.remaining_chunks_for_index(index);
        let epoch = self.epoch;
        let control_t = self.control_t;
        let Some(enc) = self.chunk_encoders[index].as_mut() else {
            return;
        };
        enc.meta_record
            .extensions
            .retain(|t| t.type_id != crate::meta::META_TLV_SWEEP_INFO);
        enc.meta_record
            .extensions
            .push(encode_sweep_info_tlv(epoch, remaining));
        let Ok(body) = enc.meta_record.encode() else {
            return;
        };
        if let Ok(meta_frame) = (Af2Frame {
            frame_type: FrameType::ObjectMeta,
            object_id: enc.object_id,
            sbn: 0,
            esi: 0,
            body: body.clone(),
            t: control_t,
        })
        .to_bytes()
        {
            enc.meta_frame_bytes = meta_frame;
        }
        if let Some(bundle_frame) = encode_control_bundle(&[
            (FRAME_TYPE_ROOT, &self.root_body),
            (FRAME_TYPE_OBJECT_META, &self.manifest_meta_body),
            (FRAME_TYPE_OBJECT_META, &body),
        ])
        .ok()
        .filter(|b| b.len() <= control_t)
        .and_then(|b| {
            Af2Frame {
                frame_type: FrameType::ControlBundle,
                object_id: self.transfer_id,
                sbn: 0,
                esi: 0,
                body: b,
                t: control_t,
            }
            .to_bytes()
            .ok()
        }) {
            enc.bundle_frame_bytes = Some(bundle_frame);
        }
    }

    /// Lazily construct the RaptorQ encoder for chunk `index` if not built yet.
    fn ensure_chunk_encoder(&mut self, index: usize) -> Result<(), SenderError> {
        let is_first_pass = self.epoch == 1 && !self.local_repair;
        self.ensure_chunk_encoder_inner(index, is_first_pass)
    }

    fn ensure_chunk_encoder_inner(
        &mut self,
        index: usize,
        is_first_pass: bool,
    ) -> Result<(), SenderError> {
        if self.staged_chunks[index].is_none() && self.chunk_encoders[index].is_some() {
            if is_first_pass {
                if let Some(enc) = self.chunk_encoders[index].as_mut() {
                    if enc.source_packets.is_empty() {
                        enc.source_packets = source_packets(&enc.blocks);
                    }
                }
            }
            self.touch_encoder_lru(index);
            return Ok(());
        }
        let t = self.config.symbol_size;
        // Streamed mode: the staged bytes ARE the encoded chunk (already
        // validated against the manifest chunk table at stage time). The
        // canonical raw never materializes here; the META's raw_hash comes
        // straight from the table (no play-time decompression).
        let (codec, encoded, raw_hash): (u8, Cow<'_, [u8]>, [u8; 32]) = if self.staged_mode {
            let (codec, bytes) = self.staged_chunks[index]
                .take()
                .ok_or(SenderError::ChunkNotStaged(index as u32))?;
            (codec, Cow::Owned(bytes), self.chunk_hashes[index])
        } else {
            let start64 = u64::from(index as u32) * u64::from(self.config.chunk_raw_size);
            let end64 =
                (start64 + u64::from(self.config.chunk_raw_size)).min(self.stream.len() as u64);
            let raw = if start64 < self.stream.len() as u64 {
                &self.stream[start64 as usize..end64 as usize]
            } else {
                &[]
            };
            let (codec, encoded): (u8, Cow<'_, [u8]>) = match &self.preencoded_chunks[index] {
                // Balanced policy provisioned this chunk at prep time — no codec
                // runs on the play path (the rAF/QR loop must never block on
                // compression).
                Some(PreencodedChunk::RawMarker) => (CODEC_RAW, Cow::Borrowed(raw)),
                Some(PreencodedChunk::Encoded(c, bytes)) => (*c, Cow::Borrowed(bytes)),
                None => {
                    let (c, e) = encode_chunk(raw);
                    (c, Cow::Owned(e))
                }
            };
            (codec, encoded, hash(raw))
        };
        if encoded.is_empty() {
            // Defensive: the stage-time gate rejects empty compressed
            // payloads and encoding a non-empty raw chunk never yields zero
            // bytes, so this is unreachable — but a zero-length object would
            // divide by zero inside raptorq, never panic the sender.
            return Err(SenderError::Config(format!(
                "chunk {index}: empty encoded payload (encoded object must be >= 1 byte)"
            )));
        }
        let oti = build_af2_oti(encoded.len() as u64, t as u16);
        let chunk_oti = oti.serialize();
        let chunk_meta_obj = object_meta_from_oti(&chunk_oti, 32 << 20)
            .map_err(|e| SenderError::Oti(format!("{e}")))?;
        let encoded_hash = if !self.staged_mode && codec == CODEC_RAW {
            raw_hash
        } else {
            hash(encoded.as_ref())
        };
        let chunk_oid = object_id(
            &self.transfer_id,
            ROLE_CHUNK,
            index as u32,
            codec,
            FEC_ID_RAPTORQ,
            &chunk_meta_obj.oti_bytes,
            &encoded_hash,
        );
        let mut extensions = Vec::new();
        if self.control_t >= 376 {
            let remaining = self.remaining_chunks_for_index(index);
            extensions.push(encode_sweep_info_tlv(self.epoch, remaining));
        }
        let c_meta = ObjectMetaRecord {
            role: ROLE_CHUNK,
            transfer_id: self.transfer_id,
            object_index: index as u32,
            codec_id: codec,
            fec_id: FEC_ID_RAPTORQ,
            oti: chunk_meta_obj.oti_bytes,
            raw_hash,
            encoded_hash,
            extensions,
        };
        let control_t = self.control_t;
        let chunk_meta_body = c_meta.encode()?;
        let chunk_meta_frame = Af2Frame {
            frame_type: FrameType::ObjectMeta,
            object_id: chunk_oid,
            sbn: 0,
            esi: 0,
            body: chunk_meta_body.clone(),
            t: control_t,
        }
        .to_bytes()?;
        let chunk_bundle_frame = encode_control_bundle(&[
            (FRAME_TYPE_ROOT, &self.root_body),
            (FRAME_TYPE_OBJECT_META, &self.manifest_meta_body),
            (FRAME_TYPE_OBJECT_META, &chunk_meta_body),
        ])
        .ok()
        .filter(|b| b.len() <= control_t)
        .and_then(|body| {
            Af2Frame {
                frame_type: FrameType::ControlBundle,
                object_id: self.transfer_id,
                sbn: 0,
                esi: 0,
                body,
                t: control_t,
            }
            .to_bytes()
            .ok()
        });

        let chunk_source_count = chunk_meta_obj
            .blocks
            .iter()
            .map(|b| b.num_source_symbols)
            .sum();
        let blocks = encode_blocks(&encoded, &oti, &mut self.chunk_plan);
        let chunk_source_packets = if is_first_pass {
            let packets = source_packets(&blocks);
            debug_assert_eq!(packets.len() as u32, chunk_source_count);
            let reserved = raptorq_core::Decoder::estimated_retained_bytes(&chunk_meta_obj);
            self.first_pass_bytes = self.first_pass_bytes.saturating_add(reserved);
            self.largest_reservation = self.largest_reservation.max(reserved);
            packets
        } else {
            // Recovery and ESI replay both use repair packets exclusively.
            Vec::new()
        };

        if let Some(old) = self.chunk_encoders[index].take() {
            self.encoder_bytes = self
                .encoder_bytes
                .saturating_sub(estimated_encoder_heap(old.encoded_bytes));
            if let Some(pos) = self.encoder_lru.iter().position(|&i| i == index) {
                self.encoder_lru.remove(pos);
            }
        }
        let enc_len = encoded.len() as u64;
        self.chunk_encoders[index] = Some(ObjectEncoder {
            object_id: chunk_oid,
            meta_frame_bytes: chunk_meta_frame,
            bundle_frame_bytes: chunk_bundle_frame,
            blocks,
            source_packets: chunk_source_packets,
            source_symbol_count: chunk_source_count,
            block_source_symbol_counts: chunk_meta_obj
                .blocks
                .iter()
                .map(|b| b.num_source_symbols)
                .collect(),
            next_repair_esi: self.chunk_repair_esi[index],
            codec_id: codec,
            encoded_bytes: enc_len,
            encoded_hash,
            meta_record: c_meta,
        });
        self.encoder_bytes = self
            .encoder_bytes
            .saturating_add(estimated_encoder_heap(enc_len));
        self.touch_encoder_lru(index);
        self.evict_encoder_cache(Some(index));
        Ok(())
    }

    fn epoch1_groups(&self) -> Option<(usize, usize)> {
        self.config.groups(self.chunk_encoders.len())
    }

    fn epoch1_group_bounds(&self, ord: usize) -> Option<(usize, usize)> {
        let (last_start, _) = self.epoch1_groups()?;
        if ord >= last_start {
            return Some((last_start, self.chunk_encoders.len()));
        }
        // At T >= 256 one 8 MiB RAW decoder needs at most ~15.1 MiB.
        // Bound larger chunks too. Keep repair visits in the encoder LRU.
        let width = (32 * 1024 * 1024 / self.config.chunk_raw_size as usize).clamp(1, 4);
        let start = ord / width * width;
        Some((start, last_start.min(start + width)))
    }

    fn pass_one_repairs(&self, index: usize, k: u32, redundancy: u32) -> u32 {
        let n = self.chunk_encoders.len();
        let ord = (index + n - self.first_chunk) % n;
        self.config.protected_repairs(self.root_record.total_raw_size, n, ord, k, redundancy)
    }

    fn lane_repair_target(k: u32) -> u32 {
        (k * 4).div_ceil(3) + k.div_ceil(52).max(16)
    }

    fn fits_receiver_pool(&self) -> bool {
        self.chunk_encoders.len() <= MAX_ACTIVE_CHUNK_DECODERS
            && self.first_pass_bytes <= CHUNK_DECODER_BUDGET_BYTES
    }

    fn progressive_repair(&self) -> bool {
        self.chunk_encoders.len() > 1
            && self.fits_receiver_pool()
            && self.first_pass_bytes >= 512 * 1024
    }

    // The suffix fits in RAM even without a scratch file. It can be
    // revisited in shorter passes without losing the half-rate guarantee.
    fn tail_count(&self) -> usize {
        (CHUNK_DECODER_BUDGET_BYTES / self.largest_reservation.max(1))
            .min(MAX_ACTIVE_CHUNK_DECODERS as u64)
            .min(self.chunk_encoders.len() as u64) as usize
    }

    fn extra_sweeps(&self) -> u8 {
        if self.progressive_repair() || !self.fits_receiver_pool() {
            2
        } else {
            0
        }
    }

    fn sweep_start(&self, epoch: u32, sweep: u8) -> usize {
        let n = self.chunk_encoders.len();
        if epoch == 2 {
            if let Some((last_start, _)) = self.epoch1_groups() {
                // The earlier groups had in-place lane repairs. Revisit the
                // lighter tail first, even for the independent long windows.
                if !self.fits_receiver_pool() {
                    return (self.first_chunk + last_start) % n;
                }
            }
            if sweep == 0 && !self.fits_receiver_pool() {
                // Finish with the first RAM-sized group. The lane sweep
                // starts there, preserving their light repairs without disk.
                return (self.first_chunk + self.tail_count()) % n;
            }
            if sweep == 2 && !self.fits_receiver_pool() {
                // Visit the still-live RAM suffix before the long prefix.
                return (self.first_chunk + n - self.tail_count()) % n;
            }
        }
        self.first_chunk
    }

    /// One source of truth for stepping and streamed prefetch. None means
    /// an intervening Manifest window, not the end of the broadcast.
    fn window_successor(&self, index: usize) -> Option<(usize, bool)> {
        let n = self.chunk_encoders.len();
        let next = (index + 1) % n;
        if self.epoch == 1 {
            let ord = (index + n - self.first_chunk) % n;
            if let Some((start, end)) = self.epoch1_group_bounds(ord) {
                if ord + 1 < end {
                    return Some((next, self.local_repair));
                }
                if end < n {
                    return Some(if self.local_repair {
                        (next, false)
                    } else {
                        ((self.first_chunk + start) % n, true)
                    });
                }
                return None;
            }
        }
        if self.epoch == 2 && self.repair_sweep == 2 && !self.fits_receiver_pool() {
            let start = self.sweep_start(2, 2);
            let ord = (index + n - start) % n;
            let width = self.tail_count().max(1);
            // Place a partial group immediately after the suffix so the
            // last group gets a full short visit before long windows.
            if ord + 1 == width || (ord >= width && (n - ord - 1).is_multiple_of(width)) {
                let group_start = if ord < width { 0 } else { width.max(ord + 1 - width) };
                if !self.local_repair {
                    return Some(((start + group_start) % n, true));
                }
                return (ord + 1 < n).then_some((next, false));
            }
            return Some((next, self.local_repair));
        }
        let end = if self.epoch == 2 && self.repair_sweep == 0 {
            self.epoch1_groups().map_or_else(|| self.sweep_start(2, 0), |_| self.first_chunk)
        } else {
            self.first_chunk
        };
        (next != end).then_some((next, false))
    }

    pub fn next_chunk_index(&self) -> u32 {
        let Some(i) = self.current_chunk_index() else {
            return self.sweep_start(self.epoch, self.repair_sweep) as u32;
        };
        if let Some((index, _)) = self.window_successor(i as usize) {
            index as u32
        } else if self.epoch == 2 && self.repair_sweep < self.extra_sweeps() {
            self.sweep_start(2, self.repair_sweep + 1) as u32
        } else {
            self.sweep_start(self.epoch.saturating_add(1), 0) as u32
        }
    }

    fn overflow_repairs(&self, index: usize, k: u32, redundancy: u32) -> u32 {
        // First close ~10% screen loss, then one missing tile in four.
        // Do not pay a full 2K window on each spilled chunk before the
        // other chunks have had their short repair visit.
        let sent = k + self.pass_one_repairs(index, k, redundancy);
        let light = if self.config.redundancy_pct >= 14 {
            // At R=25%, K/12 targets exactly K received after losing a tile.
            // Give each source block slack before a partial solve is evicted.
            k.div_ceil(12) + if k > MAX_BLOCK_K { k.div_ceil(32) } else { 0 }
        } else {
            (k * 114).div_ceil(100).saturating_sub(sent).max(1)
        };
        let lane = Self::lane_repair_target(k).saturating_sub(sent + light).max(1);
        match self.repair_sweep {
            0 => light,
            1 => lane,
            _ => {
                let n = self.chunk_encoders.len();
                let ordinal = (index + n - self.first_chunk) % n;
                let overlap = ordinal < self.tail_count() && self.epoch1_groups().is_none();
                let keep_suffix = self.epoch1_groups().is_none_or(|(_, tail)| tail <= self.tail_count());
                let retained = if keep_suffix && ordinal >= n - self.tail_count() {
                    lane + if overlap { light } else { 0 }
                } else { 0 };
                // Even without scratch, the RAM suffix retains the prior
                // sweep. All other chunks get an independent half-rate window.
                let total = 2 * k + k.div_ceil(150).max(16) - retained.min(k);
                // Split into two visits while the whole group is resident.
                // A peer with scratch can finish at 50% capture on visit 1.
                let a = (k * 68).div_ceil(100).min(total - 1);
                if self.local_repair { total - a } else { a }
            }
        }
    }

    fn chunk_target_symbols(&self, chunk_index: usize) -> u32 {
        self.chunk_target_symbols_at(chunk_index, self.epoch)
    }

    fn chunk_target_symbols_at(&self, chunk_index: usize, epoch: u32) -> u32 {
        let k = self.chunk_encoders[chunk_index]
            .as_ref()
            .map(|e| e.source_symbol_count)
            .unwrap_or(1);
        let redundancy = (k as u64 * self.config.redundancy_pct as u64 / 100).max(1) as u32;
        if epoch == 1 {
            if self.local_repair {
                k + Self::lane_repair_target(k)
                    .saturating_sub(k + self.pass_one_repairs(chunk_index, k, redundancy)).max(1)
            } else {
                // Epoch 1: the source-symbol pass plus the configured redundancy.
                k + self.pass_one_repairs(chunk_index, k, redundancy)
            }
        } else if epoch == 2 && !self.fits_receiver_pool() {
            k + self.overflow_repairs(chunk_index, k, redundancy)
        } else if epoch == 2 && self.progressive_repair() {
            let slices = repair_slices(k + redundancy, chunk_index == self.first_chunk);
            k + slices[self.repair_sweep as usize]
        } else if epoch % 4 == 1 && !self.fits_receiver_pool() {
            // Every fourth recovery cycle, support a single visible tile on
            // a half-rate camera even if no prior decoder survived eviction.
            k.saturating_mul(9).saturating_add(redundancy)
        } else if epoch % 2 == 1 {
            // Multi-chunk transfers whose chunks fit inside receiver RAM or
            // grouped scratch retain progress across epochs: keep Epoch 3+
            // windows at K+R so late joiners starting after long repair runs
            // do not stall at 0 KB/s for 3K (75s+) per chunk after finishing
            // it in 1K. Keep 4K+R for single-chunk transfers (no chunk switch
            // penalty) and ungrouped overflow transfers (eviction resilience).
            if self.chunk_encoders.len() > 1
                && (self.fits_receiver_pool() || self.epoch1_groups().is_some())
            {
                k.saturating_mul(2) + redundancy
            } else {
                k.saturating_mul(5) + redundancy
            }
        } else {
            // Alternate robust and short recovery windows. Low-capture peers
            // complete inside an odd robust window; common high-capture peers
            // regain the fast missing-chunk revisit cadence on even epochs.
            k.saturating_mul(2) + redundancy
        }
    }

    #[inline]
    fn encode_symbol_wire(
        use_compact: bool,
        object_id: [u8; 16],
        sbn: u8,
        esi: u32,
        body: &[u8],
        t: usize,
    ) -> Result<Vec<u8>, crate::frame::FrameError> {
        if use_compact {
            Af2Frame::encode_compact_symbol_bytes(object_id, sbn, esi, body, t)
        } else {
            Af2Frame::encode_symbol_bytes(object_id, sbn, esi, body, t)
        }
    }

    fn get_manifest_symbol_frame(&self, symbol_index: u32) -> Result<Vec<u8>, SenderError> {
        let t = self.config.symbol_size;
        let packets = &self.manifest_encoder.source_packets;
        // Defensive: an empty packet cache would panic the modulo below. The
        // EmptyContent gate plus RaptorQ's ceil(F/T) ≥ 1 packets make this
        // unreachable today, but panic = abort makes the guard cheaper than
        // the crash it prevents.
        let pkt = packets
            .get(symbol_index as usize % packets.len().max(1))
            .ok_or_else(|| SenderError::Config("manifest encoder has no source packets".into()))?;
        Ok(Self::encode_symbol_wire(
            self.use_compact_symbols,
            self.manifest_encoder.object_id,
            pkt.payload_id().source_block_number(),
            pkt.payload_id().encoding_symbol_id(),
            pkt.data(),
            t,
        )?)
    }

    /// Produce a fresh repair symbol for the Manifest (§9.1 monotonic ESI,
    /// never repeated). At the 24-bit boundary, keep that cursor pinned and
    /// explicitly replay the legal Repair namespace instead of wrapping it or
    /// falling back to a source-only stream that fixed four-code capture can
    /// observe only partially.
    fn get_manifest_interleave_frame(&mut self) -> Result<Vec<u8>, SenderError> {
        let t = self.config.symbol_size;
        let current_esi = self.manifest_encoder.next_repair_esi;
        let block_encoders = &self.manifest_encoder.blocks;
        // Defensive empty-block guard (panic = abort; see get_manifest_symbol_frame).
        if block_encoders.is_empty() {
            return Err(SenderError::Config(
                "manifest encoder exposes no source blocks".into(),
            ));
        }
        let block_idx = rotated_block(current_esi, block_encoders.len());
        let block_k = self.manifest_encoder.block_source_symbol_counts[block_idx];
        if current_esi
            .checked_add(block_k)
            .is_none_or(|wire_esi| wire_esi > MAX_ESI)
        {
            let max_k = self
                .manifest_encoder
                .block_source_symbol_counts
                .iter()
                .copied()
                .max()
                .unwrap_or(1);
            let replay_space = MAX_ESI.saturating_sub(max_k).saturating_add(1).max(1);
            let replay_ordinal =
                (self.manifest_repair_replay_cursor % u64::from(replay_space)) as u32;
            self.manifest_repair_replay_cursor = self.manifest_repair_replay_cursor.wrapping_add(1);
            let replay_block = rotated_block(replay_ordinal, block_encoders.len());
            let pkt = &block_encoders[replay_block].repair_packets(replay_ordinal, 1)[0];
            return Ok(Self::encode_symbol_wire(
                self.use_compact_symbols,
                self.manifest_encoder.object_id,
                pkt.payload_id().source_block_number(),
                pkt.payload_id().encoding_symbol_id(),
                pkt.data(),
                t,
            )?);
        }
        self.manifest_encoder.next_repair_esi += 1;
        let repair_pkts = block_encoders[block_idx].repair_packets(current_esi, 1);
        let pkt = &repair_pkts[0];
        Ok(Self::encode_symbol_wire(
            self.use_compact_symbols,
            self.manifest_encoder.object_id,
            pkt.payload_id().source_block_number(),
            pkt.payload_id().encoding_symbol_id(),
            pkt.data(),
            t,
        )?)
    }

    /// Produce the chunk's `symbol_index`-th symbol frame. Source symbols are
    /// replayable; repair symbols use a monotonically advancing ESI that is
    /// persisted across encoder free/rebuild so later epochs never re-issue a
    /// repair ESI (§9.1/§9.2). At exhaustion the fresh cursor stays pinned and
    /// an independent cursor explicitly replays the legal Repair namespace;
    /// the optional return remains only as a defensive playlist escape hatch.
    fn get_chunk_symbol_frame(
        &mut self,
        chunk_index: usize,
        symbol_index: u32,
    ) -> Result<Option<Vec<u8>>, SenderError> {
        self.ensure_chunk_encoder(chunk_index)?;
        let t = self.config.symbol_size;
        let use_compact = self.use_compact_symbols;
        let (frame_bytes, esi_cursor) = {
            let enc = self.chunk_encoders[chunk_index].as_mut().unwrap();
            let k = enc.source_symbol_count;
            let frame_bytes = if symbol_index < k {
                // Source symbol — O(1) from the construction-time packet cache.
                let packets = &enc.source_packets;
                let pkt = packets
                    .get(symbol_index as usize % packets.len().max(1))
                    .ok_or_else(|| {
                        SenderError::Config("chunk encoder has no source packets".into())
                    })?;
                Self::encode_symbol_wire(
                    use_compact,
                    enc.object_id,
                    pkt.payload_id().source_block_number(),
                    pkt.payload_id().encoding_symbol_id(),
                    pkt.data(),
                    t,
                )?
            } else {
                // Fresh repair symbol (monotonic ESI, never repeated, stop at 2^24 §9.1)
                let current_repair_esi = enc.next_repair_esi;
                let block_encoders = &enc.blocks;
                // Defensive empty-block guard (panic = abort; see get_manifest_symbol_frame).
                if block_encoders.is_empty() {
                    return Err(SenderError::Config(
                        "chunk encoder exposes no source blocks".into(),
                    ));
                }
                let block_idx = rotated_block(current_repair_esi, block_encoders.len());
                let block_k = enc.block_source_symbol_counts[block_idx];
                if current_repair_esi
                    .checked_add(block_k)
                    .is_none_or(|wire_esi| wire_esi > MAX_ESI)
                {
                    let max_k = enc
                        .block_source_symbol_counts
                        .iter()
                        .copied()
                        .max()
                        .unwrap_or(1);
                    let replay_space = MAX_ESI.saturating_sub(max_k).saturating_add(1).max(1);
                    let replay_ordinal = (self.chunk_repair_replay_cursor[chunk_index]
                        % u64::from(replay_space)) as u32;
                    self.chunk_repair_replay_cursor[chunk_index] =
                        self.chunk_repair_replay_cursor[chunk_index].wrapping_add(1);
                    let replay_block = rotated_block(replay_ordinal, block_encoders.len());
                    let pkt = &block_encoders[replay_block].repair_packets(replay_ordinal, 1)[0];
                    return Ok(Some(Self::encode_symbol_wire(
                        use_compact,
                        enc.object_id,
                        pkt.payload_id().source_block_number(),
                        pkt.payload_id().encoding_symbol_id(),
                        pkt.data(),
                        t,
                    )?));
                }
                enc.next_repair_esi += 1;
                let repair_pkts = block_encoders[block_idx].repair_packets(current_repair_esi, 1);
                let pkt = &repair_pkts[0];
                Self::encode_symbol_wire(
                    use_compact,
                    enc.object_id,
                    pkt.payload_id().source_block_number(),
                    pkt.payload_id().encoding_symbol_id(),
                    pkt.data(),
                    t,
                )?
            };
            (frame_bytes, enc.next_repair_esi)
        };
        // Persist the cursor after the encoder borrow ends — the encoder may
        // be freed at any moment by the playlist and must rebuild with the
        // same never-repeated ESI sequence.
        self.chunk_repair_esi[chunk_index] = esi_cursor;

        Ok(Some(frame_bytes))
    }
}

/// Canonical-stream chunk layout WITHOUT reading or hashing any content:
/// NFC-normalize paths, drop directories, sort by path bytes — exactly
/// [`build_manifest`]'s ordering — then cut the cumulative stream into
/// `chunk_raw_size` chunks. Hosts use this during prep to assemble each
/// chunk's bytes for pre-encoding; `from_manifest_with_preencoded` validates
/// the resulting encodings against the same slices, so a layout mismatch can
/// never reach the wire.
pub fn plan_chunks(
    metas: &[(u8, String, u64)],
    chunk_raw_size: u32,
) -> Result<Vec<Vec<ChunkSegment>>, SenderError> {
    use unicode_normalization::UnicodeNormalization;
    if chunk_raw_size == 0 {
        return Err(SenderError::Config("chunk_raw_size must be > 0".into()));
    }
    if metas.len() > crate::root::MAX_ENTRY_COUNT as usize {
        return Err(SenderError::Config(
            "too many entries for an AF2 manifest".into(),
        ));
    }
    let mut ordered: Vec<(String, u32, u64)> = metas
        .iter()
        .enumerate()
        .filter(|(_, (kind, _, _))| *kind != crate::id::KIND_DIRECTORY)
        .map(|(i, (_, path, size))| (path.nfc().collect::<String>(), i as u32, *size))
        .collect();
    ordered.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    let total = ordered
        .iter()
        .try_fold(0u64, |sum, (_, _, size)| sum.checked_add(*size))
        .ok_or_else(|| SenderError::Config("canonical stream size overflow".into()))?;
    if total == 0 {
        return Err(SenderError::EmptyContent);
    }
    if total > crate::root::MAX_TOTAL_RAW_SIZE {
        return Err(SenderError::Config(format!(
            "canonical stream size {total} exceeds protocol limit {}",
            crate::root::MAX_TOTAL_RAW_SIZE
        )));
    }
    let chunk = u64::from(chunk_raw_size);
    // This helper also supports small synthetic chunk sizes used by
    // layout callers. Always bound the number of allocations before walking.
    let count = total.div_ceil(chunk);
    if count > u64::from(crate::root::MAX_CHUNK_COUNT) {
        return Err(SenderError::Config(format!(
            "chunk count {count} exceeds protocol limit {}",
            crate::root::MAX_CHUNK_COUNT
        )));
    }
    let mut out: Vec<Vec<ChunkSegment>> = Vec::with_capacity(count as usize);
    let mut cur: Vec<ChunkSegment> = Vec::new();
    let mut cur_len: u64 = 0;
    for (_, item, size) in ordered {
        let mut pos: u64 = 0;
        while pos < size {
            let take = (chunk - cur_len).min(size - pos);
            cur.push(ChunkSegment {
                item,
                start: pos,
                len: take,
            });
            cur_len += take;
            pos += take;
            if cur_len == chunk {
                out.push(std::mem::take(&mut cur));
                cur_len = 0;
            }
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::id::{KIND_FILE, KIND_UTF8_TEXT};
    use crate::receiver::{Af2Receiver, IngestEvent};

    #[test]
    fn repair_slices_preserve_budgets_and_prioritize_late_join() {
        for total in 2..=65536 {
            let regular = repair_slices(total, false);
            let first = repair_slices(total, true);
            assert_eq!(regular[0], first[0]);
            assert!((regular[1]..=regular[1] + 122).contains(&first[1]));
            for parts in [regular, first] {
                assert!(!parts.contains(&0));
                assert_eq!(parts.iter().sum::<u32>(), total.max(3));
            }
        }
        assert_eq!(repair_slices(6000, false), [600, 2100, 3300]);
        assert_eq!(repair_slices(6000, true), [600, 2222, 3178]);
    }

    #[test]
    fn manifest_taper_preserves_late_join_and_all_capture_phases() {
        use Interleave::*;
        for (k, peak, steady) in [
            (1, 1, 1),
            (8, 1, 2),
            (9, 2, 2),
            (24, 3, 4),
            (47, 6, 6),
            (57, 8, 8),
            (367, 8, 8),
            (385, 8, 10),
            (1000, 8, 15),
        ] {
            for use_bundle in [false, true] {
                let cadence = ManifestCadence::new(k, use_bundle);
                let end = cadence.warmup_codes;
                assert!(end >= 61 * 32);
                assert!(end / 61 * peak >= u64::from(k) * 3);
                for (base, period, count) in [(0, 61, peak), (end, 113, steady)] {
                    for phase in 0..8 {
                        let codes = (base..base + period * 8).filter(|n| n % 8 == phase);
                        assert_eq!(
                            codes
                                .clone()
                                .filter(|&n| cadence.role(n) == ManifestRepair)
                                .count() as u64,
                            count
                        );
                        let start = codes.clone().find(|&n| (n - base) % period == 0).unwrap();
                        if use_bundle {
                            assert_eq!(cadence.role(start), ControlBundle);
                            assert_eq!(cadence.role(start + 8), ManifestRepair);
                        } else {
                            for (d, role) in [
                                (0, Root),
                                (8, ChunkMeta),
                                (16, ManifestMeta),
                                (24, ManifestRepair),
                            ] {
                                assert_eq!(cadence.role(start + d), role);
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn cached_plans_match_reference_for_padding_subblocks_and_size_changes() {
        let mut plan = Vec::new();
        for (len, blocks, sub_blocks) in [(8193, 1, 1), (8301, 1, 2), (25601, 3, 2), (4096, 1, 1)] {
            let bytes: Vec<_> = (0..len).map(|i| (i % 251) as u8).collect();
            let oti = ObjectTransmissionInformation::new(len, 512, blocks, sub_blocks, 8);
            let reference = raptorq::Encoder::new(&bytes, oti);
            let encoded = encode_blocks(&bytes, &oti, &mut plan);
            let mut got = source_packets(&encoded);
            let mut expected_pkts = reference.get_encoded_packets(0);
            if blocks > 1 {
                // Verify round-robin interleaving across source blocks.
                assert_eq!(got[0].payload_id().source_block_number(), 0);
                assert_eq!(got[1].payload_id().source_block_number(), 1);
            }
            got.sort_by_key(|p| {
                (
                    p.payload_id().source_block_number(),
                    p.payload_id().encoding_symbol_id(),
                )
            });
            expected_pkts.sort_by_key(|p| {
                (
                    p.payload_id().source_block_number(),
                    p.payload_id().encoding_symbol_id(),
                )
            });
            assert_eq!(got, expected_pkts);
            for (block, expected) in encoded.iter().zip(reference.get_block_encoders()) {
                assert_eq!(block.repair_packets(37, 3), expected.repair_packets(37, 3));
            }
        }
    }

    #[test]
    fn multi_chunk_transfer_completes_after_epoch1_window_loss() {
        // Regression: the reported "63573/46016, never completes" multi-item
        // bundle stall. Root cause: the receiver keeps ONE chunk decoder and
        // drops it (zero symbol cache) when the next chunk's META arrives;
        // pre-fix, epoch ≥ 2 windows carried only `redundancy` fresh repair
        // symbols, so any chunk that missed more than the redundancy budget in
        // its epoch-1 window could never gather K symbols again in any single
        // later window — received_symbols kept climbing past total_symbols
        // forever while the transfer never completed.
        // Content must be INCOMPRESSIBLE (pseudorandom): compressible filler
        // collapses each chunk's encoded size to a handful of symbols, which
        // any epoch can trivially re-collect — real media files do not.
        let mut seed = 0x9E3779B97F4A7C15u64;
        let mut next_bytes = |n: usize| {
            let mut v = Vec::with_capacity(n);
            while v.len() < n {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                v.extend_from_slice(&seed.to_le_bytes());
            }
            v.truncate(n);
            v
        };
        let items = vec![
            (KIND_FILE, "a.bin".to_string(), next_bytes(1_200_000)),
            (KIND_FILE, "b.bin".to_string(), next_bytes(1_200_000)),
            (KIND_FILE, "c.bin".to_string(), next_bytes(1_200_000)),
        ];
        let config = SenderConfig {
            symbol_size: 2400,
            chunk_raw_size: 1 << 20,
            redundancy_pct: 5,
        };
        let mut sender = Af2Sender::new(items, config).unwrap();
        let mut receiver = Af2Receiver::new();
        let mut chunk_count = 0usize;
        let mut ready_chunks = std::collections::HashSet::new();
        // Burst-loss window: drop EVERY symbol frame from the moment chunk 2's
        // META binds until a chunk OUTSIDE {2, 3} is announced — a single
        // camera-miss event spans two adjacent chunk windows. TWO starved
        // chunks is the real deadlock shape: with one missing chunk the
        // receiver's decoder survives into the next epoch (done chunks' METAs
        // early-return and never replace it) and slowly re-collects, but two
        // incomplete chunks destroy each other's decoder at every window
        // boundary — each restarts from zero symbols forever.
        let mut drop_window = false;
        let mut burst_armed = false;
        for _ in 0..12_000 {
            let frame = sender.next_frame().unwrap();
            if drop_window {
                let parsed = Af2Frame::from_bytes(&frame).unwrap();
                if parsed.frame_type == FrameType::ObjectMeta {
                    if let Ok(rec) = ObjectMetaRecord::parse(&parsed.body) {
                        if rec.role == ROLE_CHUNK && rec.object_index != 2 && rec.object_index != 3
                        {
                            drop_window = false;
                        }
                    }
                } else if parsed.frame_type == FrameType::ControlBundle {
                    if let Some(records) = crate::frame::parse_control_bundle(&parsed.body) {
                        for (kind, rec_bytes) in records {
                            if kind == FRAME_TYPE_OBJECT_META {
                                if let Ok(rec) = ObjectMetaRecord::parse(rec_bytes) {
                                    if rec.role == ROLE_CHUNK
                                        && rec.object_index != 2
                                        && rec.object_index != 3
                                    {
                                        drop_window = false;
                                    }
                                }
                            }
                        }
                    }
                } else if parsed.frame_type.is_symbol() {
                    continue;
                }
            }
            match receiver.ingest(&frame).unwrap() {
                IngestEvent::ManifestReady => {
                    chunk_count = receiver.manifest().unwrap().chunk_count as usize;
                }
                IngestEvent::MetaBound { role, object_index } if role == ROLE_CHUNK => {
                    if object_index == 2 && !burst_armed {
                        burst_armed = true;
                        drop_window = true;
                    }
                }
                IngestEvent::ChunkReady { index, .. } => {
                    ready_chunks.insert(index as usize);
                }
                _ => {}
            }
            if chunk_count > 0 && ready_chunks.len() == chunk_count {
                break;
            }
        }
        assert!(chunk_count > 3, "scenario must span at least 4 chunks");
        assert!(
            ready_chunks.contains(&2) && ready_chunks.contains(&3),
            "the burst-loss chunks must eventually complete (ready: {:?}/{chunk_count})",
            {
                let mut v: Vec<_> = ready_chunks.into_iter().collect();
                v.sort_unstable();
                v
            }
        );
    }

    #[test]
    fn streamed_sender_matches_buffered_frames() {
        // The streamed (bounded-memory) construction must be wire-identical
        // to the buffered one: same manifest, same chunk metas, same symbol
        // frames — including across an epoch boundary where every chunk is
        // retired and re-staged from scratch.
        let mut seed = 0x0DDB_EA07_5C0F_1A33u64;
        let mut next_bytes = |n: usize| {
            let mut v = Vec::with_capacity(n);
            while v.len() < n {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                v.extend_from_slice(&seed.to_le_bytes());
            }
            v.truncate(n);
            v
        };
        let items = vec![
            (KIND_FILE, "a.bin".to_string(), next_bytes(300_000)),
            (
                KIND_UTF8_TEXT,
                "b.txt".to_string(),
                b"streamed text entry".to_vec(),
            ),
        ];
        let config = SenderConfig {
            symbol_size: 512,
            chunk_raw_size: 1 << 20,
            redundancy_pct: 5,
        };
        let mut buffered = Af2Sender::new(items.clone(), config.clone()).unwrap();
        let (manifest, _) = crate::manifest::Manifest::parse(buffered.manifest_bytes()).unwrap();
        let mut streamed = Af2Sender::from_manifest_streamed(manifest, config).unwrap();

        // Canonical stream for RAW staging, assembled exactly like the
        // manifest orders it (NFC path bytes, non-directory entries only).
        let mut sorted = items;
        sorted.sort_by(|a, b| a.1.as_bytes().cmp(b.1.as_bytes()));
        let mut stream = Vec::new();
        for (kind, _, content) in &sorted {
            if *kind != crate::id::KIND_DIRECTORY {
                stream.extend_from_slice(content);
            }
        }
        let crs = 1usize << 20;
        let stage = |s: &mut Af2Sender, index: u32| {
            let start = index as usize * crs;
            let end = ((index as usize + 1) * crs).min(stream.len());
            s.stage_chunk(index, CODEC_RAW, stream[start..end].to_vec())
                .unwrap();
        };
        let next = |s: &mut Af2Sender| -> Vec<u8> {
            loop {
                match s.next_frame() {
                    Ok(f) => return f,
                    Err(SenderError::ChunkNotStaged(i)) => stage(s, i),
                    Err(e) => panic!("unexpected sender error: {e}"),
                }
            }
        };
        for frame_no in 0..4_000 {
            assert_eq!(
                buffered.next_frame().unwrap(),
                next(&mut streamed),
                "streamed frame {frame_no} differs from buffered"
            );
        }
    }

    #[test]
    fn streamed_sender_fails_closed_on_unstaged_and_bad_hashes() {
        let items = vec![(KIND_FILE, "a.bin".to_string(), vec![0x5Au8; 4096])];
        let config = SenderConfig {
            symbol_size: 512,
            ..SenderConfig::default()
        };
        let buffered = Af2Sender::new(items, config.clone()).unwrap();
        let (manifest, _) = crate::manifest::Manifest::parse(buffered.manifest_bytes()).unwrap();
        let mut streamed = Af2Sender::from_manifest_streamed(manifest, config).unwrap();

        // Bootstrap (ROOT/MANIFEST frames) flows without any chunk staged…
        let mut saw_chunk_zero = false;
        for _ in 0..80 {
            match streamed.next_frame() {
                Err(SenderError::ChunkNotStaged(0)) => {
                    saw_chunk_zero = true;
                    break;
                }
                Ok(_) => {}
                other => panic!("unexpected: {other:?}"),
            }
        }
        assert!(saw_chunk_zero, "must fail closed with ChunkNotStaged(0)");

        // …and staging WRONG bytes is rejected against the manifest table.
        let bad = vec![0u8; 4096];
        assert!(matches!(
            streamed.stage_chunk(0, CODEC_RAW, bad),
            Err(SenderError::Config(_))
        ));

        // Compressed staging stays fail-closed too. Native/no-digest callers
        // must bounded-decode + hash the encoded bytes; corrupt compressed
        // bytes therefore cannot be accepted just because they are smaller
        // than the canonical chunk.
        let raw = vec![0x5Au8; 4096];
        let (compressed_codec, compressed) = crate::chunk::encode_chunk(&raw);
        assert!(
            matches!(compressed_codec, CODEC_ZSTD | CODEC_XZ),
            "repetitive test payload must compress"
        );
        let mut corrupt_compressed = compressed.clone();
        corrupt_compressed[0] ^= 0x5A;
        assert!(matches!(
            streamed.stage_chunk(0, compressed_codec, corrupt_compressed),
            Err(SenderError::Config(_))
        ));
        // Browser fast path: the worker-provided RAW digest is still checked
        // against the manifest table before the compressed bytes are armed.
        assert!(matches!(
            streamed.stage_chunk_with_raw_hash(0, compressed_codec, compressed, [0u8; 32]),
            Err(SenderError::Config(_))
        ));

        // Correct RAW bytes are accepted and playback proceeds — across an
        // epoch boundary (the tiny chunk's window is ~15 frames), which
        // retires the encoder and requires the documented stage-and-retry.
        streamed
            .stage_chunk(0, CODEC_RAW, vec![0x5Au8; 4096])
            .unwrap();
        for frame_no in 0..40 {
            loop {
                match streamed.next_frame() {
                    Ok(_) => break,
                    Err(SenderError::ChunkNotStaged(0)) => streamed
                        .stage_chunk(0, CODEC_RAW, vec![0x5Au8; 4096])
                        .unwrap(),
                    Err(e) => panic!("frame {frame_no}: unexpected error {e}"),
                }
            }
        }
    }

    #[test]
    fn streamed_sender_rejects_empty_compressed_payload() {
        // Regression: an empty Zstd/Xz "encoded chunk" carrying a digest
        // that matches the manifest table used to be accepted at stage time
        // (the strictly-smaller check passes trivially for 0 bytes and the
        // digest fast path skips decoding), then panicked inside raptorq
        // when the playlist reached the chunk — a zero-length object divides
        // by zero in the OTI derivation. The stage gate must reject it up
        // front instead.
        let raw = vec![0x5Au8; 4096];
        let items = vec![(KIND_FILE, "a.bin".to_string(), raw.clone())];
        let config = SenderConfig {
            symbol_size: 512,
            ..SenderConfig::default()
        };
        let buffered = Af2Sender::new(items, config.clone()).unwrap();
        let (manifest, _) = crate::manifest::Manifest::parse(buffered.manifest_bytes()).unwrap();
        let mut streamed = Af2Sender::from_manifest_streamed(manifest, config).unwrap();
        // The CORRECT raw digest: the empty-payload gate must fire even
        // though the browser fast path would otherwise trust the digest.
        let raw_hash = hash(&raw);
        for codec in [CODEC_ZSTD, CODEC_XZ] {
            assert!(
                matches!(
                    streamed.stage_chunk_with_raw_hash(0, codec, vec![], raw_hash),
                    Err(SenderError::Config(_))
                ),
                "codec {codec}: empty compressed payload must be rejected"
            );
            // The rejected stage must not have armed the slot.
            assert!(!streamed.is_staged(0));
        }
    }

    #[test]
    fn streamed_sender_proactive_staging_never_stalls() {
        // Mirrors the web ChunkStager exactly: stage the next chunk with
        // wraparound every tick, seed chunk 0 before bootstrap ends. A missed
        // prefetch surfaces as ChunkNotStaged — on the wire that is a
        // periodic playback stall (frozen QR frame, receiver rate drops to
        // zero until the stage completes). Zero stalls must hold for the
        // single-chunk case, whose EVERY window boundary is an epoch wrap,
        // and for multi-chunk transfers.
        let cases: &[usize] = &[1, 3]; // chunk counts (via content sizing)
        for &case in cases {
            // 3 × 900 KB at 1 MiB chunks ⇒ 3 chunks; 1 × 900 KB ⇒ 1 chunk.
            // Deliberately repetitive bytes (zstd collapses them) keep each
            // window to a handful of symbols, so the 6000-frame budget walks
            // through MANY window/epoch boundaries — exactly the transitions
            // a missed prefetch would stall on.
            let per = 900_000;
            let mut items = Vec::new();
            for i in 0..case {
                items.push((
                    KIND_FILE,
                    format!("f{i}.bin"),
                    (0..per)
                        .map(|j| ((i * 37 + j * 31) & 0xff) as u8)
                        .collect::<Vec<u8>>(),
                ));
            }
            let config = SenderConfig {
                symbol_size: 2400,
                chunk_raw_size: 1 << 20,
                redundancy_pct: 5,
            };
            let mut buffered = Af2Sender::new(items.clone(), config.clone()).unwrap();
            let (manifest, _) =
                crate::manifest::Manifest::parse(buffered.manifest_bytes()).unwrap();
            let chunk_count = manifest.chunk_count as usize;
            assert_eq!(
                chunk_count, case,
                "case setup must produce the wanted chunk count"
            );
            let mut streamed = Af2Sender::from_manifest_streamed(manifest, config).unwrap();

            let mut sorted = items;
            sorted.sort_by(|a, b| a.1.as_bytes().cmp(b.1.as_bytes()));
            let mut stream = Vec::new();
            for (kind, _, content) in &sorted {
                if *kind != crate::id::KIND_DIRECTORY {
                    stream.extend_from_slice(content);
                }
            }
            let crs = 1usize << 20;
            let stage = |s: &mut Af2Sender, index: u32| {
                if index as usize >= chunk_count || s.is_staged(index) {
                    return; // mirrors ChunkStager's bounds & is_staged guards
                }
                let start = index as usize * crs;
                let end = ((index as usize + 1) * crs).min(stream.len());
                let _ = s.stage_chunk(index, CODEC_RAW, stream[start..end].to_vec());
            };

            let mut stalls = 0usize;
            let mut frames = 0usize;
            for _ in 0..6_000 {
                // ChunkStager.tick(): bootstrap seeds 0/1; each window tick
                // arms the WRAPPED next chunk (== current for single-chunk).
                match streamed.current_chunk_index() {
                    Some(cur) => stage(&mut streamed, (cur + 1) % chunk_count as u32),
                    None => {
                        stage(&mut streamed, 0);
                        stage(&mut streamed, 1);
                    }
                }
                match streamed.next_frame() {
                    Ok(_) => frames += 1,
                    Err(SenderError::ChunkNotStaged(_)) => stalls += 1,
                    Err(e) => panic!("case {case}: unexpected error {e}"),
                }
                let _ = buffered.next_frame().unwrap();
            }
            assert!(frames > 5_000, "case {case}: playback must progress");
            assert_eq!(
                stalls, 0,
                "case {case}: proactive staging must cover every window/epoch boundary"
            );
        }
    }

    #[test]
    fn streamed_sender_multi_frame_batches_match_buffered_across_epochs() {
        // Reproduces, at the core level, the exact host playback shape:
        // `next_qr_scratch(4)` pulls up to 4 frames per screen tick, keeps a
        // mid-batch ChunkNotStaged as a PARTIAL batch (frames already pulled
        // stay rendered; the marker defers to the next tick's first frame),
        // and the ChunkStager arms the WRAPPED next chunk every tick. Two
        // audit bugs are locked out by the sequence-equality + zero-stall
        // assertions:
        //   1. swallowing a partially-generated batch would consume fountain
        //      state (symbol_index / repair ESI) without displaying it — the
        //      streamed sequence would then skip frames vs the buffered one;
        //   2. a prefetch that misses the epoch wrap (or the single-chunk
        //      case, where every boundary IS a wrap) surfaces as a
        //      first-frame ChunkNotStaged — a visible playback stall.
        // Two host scenarios per shape:
        //  - proactive: the real ChunkStager arms the WRAPPED next chunk every
        //    tick — zero not-staged events are tolerated (each would be a
        //    visible playback freeze);
        //  - reactive: prefetch never lands in time (slow disk) and staging
        //    happens strictly on the not-staged marker — every window
        //    boundary walks the PARTIAL-BATCH path, and the sequence must
        //    still stay byte-identical (this is the scenario where the old
        //    "swallow the partial batch" bug dropped fountain frames).
        for chunk_count in [1usize, 2] {
            for proactive in [true, false] {
                let per = 900_000;
                let mut items = Vec::new();
                for i in 0..chunk_count {
                    items.push((
                        KIND_FILE,
                        format!("f{i}.bin"),
                        (0..per)
                            .map(|j| ((i * 37 + j * 31) & 0xff) as u8)
                            .collect::<Vec<u8>>(),
                    ));
                }
                let config = SenderConfig {
                    symbol_size: 2400,
                    chunk_raw_size: 1 << 20,
                    redundancy_pct: 5,
                };
                let mut buffered = Af2Sender::new(items.clone(), config.clone()).unwrap();
                let (manifest, _) =
                    crate::manifest::Manifest::parse(buffered.manifest_bytes()).unwrap();
                assert_eq!(manifest.chunk_count as usize, chunk_count, "case setup");
                let mut streamed = Af2Sender::from_manifest_streamed(manifest, config).unwrap();

                let mut sorted = items;
                sorted.sort_by(|a, b| a.1.as_bytes().cmp(b.1.as_bytes()));
                let mut stream = Vec::new();
                for (kind, _, content) in &sorted {
                    if *kind != crate::id::KIND_DIRECTORY {
                        stream.extend_from_slice(content);
                    }
                }
                let crs = 1usize << 20;
                // Stage FAITHFULLY: run the same lazy codec decision the
                // buffered sender's rebuild will make (encode_chunk), so the
                // rebuilt chunk META — codec_id, encoded_hash, OTI, K —
                // matches byte-for-byte.
                let stage = |s: &mut Af2Sender, index: u32| {
                    if index as usize >= chunk_count {
                        return;
                    }
                    let start = index as usize * crs;
                    let end = ((index as usize + 1) * crs).min(stream.len());
                    let (codec, encoded) = encode_chunk(&stream[start..end]);
                    let _ = s.stage_chunk(index, codec, encoded);
                };

                let mut buffered_seq: Vec<Vec<u8>> = Vec::new();
                let mut streamed_seq: Vec<Vec<u8>> = Vec::new();
                let mut verified = 0usize;
                let mut not_staged_events = 0usize;
                // 600 ticks × ≤4 frames ≈ 2400 frames; the compressible
                // content makes windows a handful of symbols, so this walks
                // dozens of epochs — far past the "3 consecutive epochs" bar.
                for _tick in 0..600 {
                    if proactive {
                        match streamed.current_chunk_index() {
                            Some(cur) => stage(&mut streamed, (cur + 1) % chunk_count as u32),
                            None => {
                                stage(&mut streamed, 0);
                                stage(&mut streamed, 1);
                            }
                        }
                    }
                    // next_qr_scratch(4) equivalent with the partial-batch
                    // rule: a mid-batch not-staged keeps the already-pulled
                    // frames and defers the marker to the next tick.
                    let mut produced = 0usize;
                    while produced < 4 {
                        match streamed.next_frame() {
                            Ok(f) => {
                                streamed_seq.push(f);
                                produced += 1;
                            }
                            Err(SenderError::ChunkNotStaged(i)) => {
                                not_staged_events += 1;
                                if produced == 0 {
                                    stage(&mut streamed, i);
                                    continue;
                                }
                                break; // partial batch: keep frames, defer marker
                            }
                            Err(e) => panic!("case {chunk_count}: unexpected error {e}"),
                        }
                    }
                    for _ in 0..4 {
                        buffered_seq.push(buffered.next_frame().unwrap());
                    }
                    // Incremental prefix check: streamed may lag by a partial
                    // batch but must never skip, duplicate or alter a frame.
                    assert!(
                        streamed_seq.len() <= buffered_seq.len(),
                        "case {chunk_count}/{proactive}: streamed ran ahead of the reference"
                    );
                    for (i, f) in streamed_seq[verified..].iter().enumerate() {
                        assert_eq!(
                            f, &buffered_seq[verified + i],
                            "case {chunk_count}/{proactive}: frame {} diverges from the buffered reference",
                            verified + i
                        );
                    }
                    verified = streamed_seq.len();
                }
                // Reactive staging pays a partial-batch + retry tick at every
                // window boundary, so its throughput floor is lower — the
                // sequence equality above is the real invariant.
                let floor = if proactive { 2_000 } else { 1_200 };
                assert!(
                    verified > floor,
                    "case {chunk_count}/{proactive}: playback must progress (verified {verified})"
                );
                if proactive {
                    assert_eq!(
                        not_staged_events, 0,
                        "case {chunk_count}: proactive arming must cover every window/epoch boundary"
                    );
                } else {
                    assert!(
                        not_staged_events > 0,
                        "case {chunk_count}: reactive scenario must actually exercise the partial-batch path"
                    );
                }
            }
        }
    }

    #[test]
    fn streamed_sender_end_to_end() {
        let items = vec![
            (KIND_FILE, "a.bin".to_string(), vec![0x77u8; 250_000]),
            (
                KIND_FILE,
                "b.bin".to_string(),
                b"second entry payload".to_vec(),
            ),
        ];
        let config = SenderConfig {
            symbol_size: 512,
            redundancy_pct: 5,
            ..SenderConfig::default()
        };
        let buffered = Af2Sender::new(items.clone(), config.clone()).unwrap();
        let (manifest, _) = crate::manifest::Manifest::parse(buffered.manifest_bytes()).unwrap();
        let chunk_count = manifest.chunk_count as usize;
        let mut streamed = Af2Sender::from_manifest_streamed(manifest, config).unwrap();

        let mut sorted = items;
        sorted.sort_by(|a, b| a.1.as_bytes().cmp(b.1.as_bytes()));
        let mut stream = Vec::new();
        for (kind, _, content) in &sorted {
            if *kind != crate::id::KIND_DIRECTORY {
                stream.extend_from_slice(content);
            }
        }
        let crs = 8 * 1024 * 1024usize;
        let stage = |s: &mut Af2Sender, index: u32| {
            let start = index as usize * crs;
            let end = ((index as usize + 1) * crs).min(stream.len());
            s.stage_chunk(index, CODEC_RAW, stream[start..end].to_vec())
                .unwrap();
        };

        let mut receiver = Af2Receiver::new();
        let mut ready = std::collections::HashSet::new();
        for _ in 0..8_000 {
            let frame = loop {
                match streamed.next_frame() {
                    Ok(f) => break f,
                    Err(SenderError::ChunkNotStaged(i)) => stage(&mut streamed, i),
                    Err(e) => panic!("unexpected sender error: {e}"),
                }
            };
            if let IngestEvent::ChunkReady { index, .. } = receiver.ingest(&frame).unwrap() {
                ready.insert(index);
                if ready.len() == chunk_count {
                    break;
                }
            }
        }
        assert_eq!(
            ready.len(),
            chunk_count,
            "streamed transfer must complete end-to-end"
        );
    }

    #[test]
    fn sender_receiver_end_to_end_playlist() {
        let items = vec![
            (
                KIND_UTF8_TEXT,
                "msg.txt".to_string(),
                b"Hello AF2 automatic stream!".to_vec(),
            ),
            (KIND_FILE, "binary.dat".to_string(), vec![0x42u8; 10000]),
        ];
        let mut sender = Af2Sender::new(items, SenderConfig::default()).unwrap();
        let mut receiver = Af2Receiver::new();

        let mut manifest_ready = false;
        let mut chunks_received = 0;

        for _ in 0..1000 {
            let frame_bytes = sender.next_frame().unwrap();
            let event = receiver.ingest(&frame_bytes).unwrap();
            match event {
                IngestEvent::ManifestReady => {
                    manifest_ready = true;
                }
                IngestEvent::ChunkReady { index, raw } => {
                    chunks_received += 1;
                    assert_eq!(index, 0);
                    assert!(!raw.is_empty());
                    break;
                }
                IngestEvent::InlineComplete { index, raw, .. } => {
                    manifest_ready = true;
                    chunks_received += 1;
                    assert_eq!(index, 0);
                    assert!(!raw.is_empty());
                    break;
                }
                _ => {}
            }
        }

        assert!(manifest_ready, "manifest must be ready");
        assert_eq!(chunks_received, 1, "all chunks must be received");
    }

    #[test]
    fn from_manifest_rebuilds_byte_identical_stream() {
        // §9.3 resend cache: a sender rebuilt from its own cached manifest
        // bytes (skipping the whole hash pass) must emit a byte-for-byte
        // identical frame stream, transfer id and content id.
        let items = vec![
            (
                KIND_UTF8_TEXT,
                "msg.txt".to_string(),
                b"cached rebuild payload".to_vec(),
            ),
            (KIND_FILE, "data.bin".to_string(), vec![0x42u8; 7000]),
        ];
        let config = SenderConfig {
            symbol_size: 512,
            chunk_raw_size: 1 << 20,
            redundancy_pct: 25,
        };
        let mut full = Af2Sender::new(items.clone(), config.clone()).unwrap();
        let manifest_bytes = full.manifest_bytes().to_vec();
        // Rebuild from the cached manifest bytes only (the host re-reads the
        // content items, but no BLAKE3 pass runs).
        let (manifest, _) = crate::manifest::Manifest::parse(&manifest_bytes).unwrap();
        let mut cached = Af2Sender::from_manifest(manifest, items, config).unwrap();
        assert_eq!(cached.manifest_bytes(), manifest_bytes.as_slice());
        assert_eq!(cached.transfer_id(), full.transfer_id());
        assert_eq!(cached.content_id(), full.content_id());
        for _ in 0..300 {
            assert_eq!(
                full.next_frame().unwrap(),
                cached.next_frame().unwrap(),
                "cached rebuild must emit identical frames"
            );
        }
    }

    #[test]
    fn from_manifest_rejects_chunk_raw_size_mismatch() {
        let items = vec![(KIND_FILE, "a.bin".to_string(), vec![0x11u8; 4096])];
        let manifest =
            crate::manifest::build_manifest(vec![(KIND_FILE, "a.bin", &items[0].2[..])], 1 << 20)
                .unwrap();
        match Af2Sender::from_manifest(
            manifest,
            items,
            SenderConfig {
                chunk_raw_size: 2 << 20,
                ..SenderConfig::default()
            },
        ) {
            Ok(_) => panic!("chunk_raw_size mismatch must be rejected"),
            Err(e) => assert!(
                e.to_string().contains("does not match manifest"),
                "unexpected error: {e}"
            ),
        }
    }

    #[test]
    fn from_manifest_rejects_huge_stale_size_before_stream_allocation() {
        let total_raw_size = 2u64 << 30;
        let chunk_raw_size = 32 << 20;
        let chunk_count = crate::root::expected_chunk_count(total_raw_size, chunk_raw_size);
        let manifest = crate::manifest::Manifest {
            entries: vec![crate::manifest::ManifestEntry {
                kind: KIND_FILE,
                path: "huge.bin".to_string(),
                content_offset: 0,
                content_size: total_raw_size,
                content_hash: hash(b"x"),
                extensions: vec![],
            }],
            chunk_count,
            chunk_raw_size,
            total_raw_size,
            chunk_hashes: vec![[0u8; 32]; chunk_count as usize],
            extensions: vec![],
        };
        let err = Af2Sender::from_manifest(
            manifest,
            vec![(KIND_FILE, "huge.bin".to_string(), vec![b'x'])],
            SenderConfig {
                chunk_raw_size,
                ..SenderConfig::default()
            },
        )
        .err()
        .expect("stale cached size must be rejected");
        assert!(
            err.to_string().contains("selected item size 1"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn from_manifest_rejects_selected_items_missing_from_cache() {
        let chunk_raw_size = 1 << 20;
        let manifest = build_manifest(
            [(KIND_FILE, "cached.bin", b"cached" as &[u8])],
            chunk_raw_size,
        )
        .unwrap();
        let err = Af2Sender::from_manifest(
            manifest,
            vec![
                (KIND_FILE, "cached.bin".to_string(), b"cached".to_vec()),
                (KIND_FILE, "new.bin".to_string(), b"new".to_vec()),
            ],
            SenderConfig {
                chunk_raw_size,
                ..SenderConfig::default()
            },
        )
        .err()
        .expect("a cached manifest must not silently omit selected items");
        assert!(
            err.to_string().contains("selected item count 2"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn streamed_cached_manifest_rejects_selected_items_it_omits() {
        let chunk_raw_size = 1 << 20;
        let manifest = build_manifest(
            [(KIND_FILE, "cached.bin", b"cached" as &[u8])],
            chunk_raw_size,
        )
        .unwrap();
        let err = Af2Sender::from_manifest_streamed_checked(
            manifest,
            vec![
                (KIND_FILE, "cached.bin".to_string(), 6),
                (KIND_FILE, "new.bin".to_string(), 3),
            ],
            SenderConfig {
                chunk_raw_size,
                ..SenderConfig::default()
            },
        )
        .err()
        .expect("a streamed cache must not silently omit selected items");
        assert!(
            err.to_string().contains("selected item count 2"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn chunk_start_emits_root_then_meta() {
        // Verify §9.2 playlist: multi-frame transfers emit ROOT + META (or
        // CONTROL_BUNDLE carrying both) before chunk symbols; tiny payloads
        // take the 1-frame INLINE_SMALL fast path.
        let mut seed = 0x55AA_1234u32;
        let big: Vec<u8> = (0..4096)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                seed as u8
            })
            .collect();
        let items = vec![(KIND_FILE, "m.bin".to_string(), big)];
        let mut sender = Af2Sender::new(items, SenderConfig::default()).unwrap();
        let mut frames = Vec::new();
        for _ in 0..60 {
            let f = Af2Frame::from_bytes(&sender.next_frame().unwrap()).unwrap();
            frames.push(f.frame_type);
        }
        assert!(
            frames.contains(&FrameType::ControlBundle)
                || (frames.contains(&FrameType::Root) && frames.contains(&FrameType::ObjectMeta))
        );
        assert!(frames.iter().any(|t| t.is_symbol()));
    }

    #[test]
    fn nfd_filenames_transfer_correctly() {
        // macOS hands out NFD names ("e" + U+0301); build_manifest normalizes
        // to NFC. The stream assembly must match items through NFC, or every
        // chunk hash silently desyncs from the manifest table.
        let nfd = "cafe\u{0301}.txt".to_string();
        let content = b"nfd path content".to_vec();
        let mut sender = Af2Sender::new(
            vec![(KIND_FILE, nfd, content.clone())],
            SenderConfig::default(),
        )
        .unwrap();
        let manifest_path = String::from("caf\u{00e9}.txt"); // NFC
        let mut receiver = Af2Receiver::new();
        for _ in 0..500 {
            let f = sender.next_frame().unwrap();
            match receiver.ingest(&f).unwrap() {
                IngestEvent::ChunkReady { raw, .. } | IngestEvent::InlineComplete { raw, .. } => {
                    assert_eq!(raw, content);
                    let m = receiver.manifest().expect("manifest decoded");
                    assert_eq!(m.entries[0].path, manifest_path);
                    assert!(receiver.verify_chunk(0, &raw));
                    return;
                }
                _ => {}
            }
        }
        panic!("NFD-named transfer must complete");
    }

    #[test]
    fn late_join_on_one_lane_after_manifest_taper() {
        // A real 8 GiB layout. Only the first chunk needs to be resident.
        let chunk = 8 << 20;
        let data = vec![7; chunk];
        let manifest = crate::manifest::build_manifest_from_hashes(
            [(KIND_FILE, "late.raw".into(), 8u64 << 30, [0u8; 32])],
            chunk as u32,
            vec![crate::id::hash(&data); 1024],
        )
        .unwrap();
        let mut tx = Af2Sender::from_manifest_streamed(
            manifest,
            SenderConfig {
                symbol_size: 1432,
                chunk_raw_size: chunk as u32,
                redundancy_pct: 5,
            },
        )
        .unwrap();
        tx.stage_chunk(0, CODEC_RAW, data).unwrap();
        let cadence = tx.manifest_cadence;
        assert!(cadence.warmup_codes < 2500);
        for _ in 0..cadence.warmup_codes {
            tx.next_frame().unwrap();
        }
        let mut rx = Af2Receiver::new();
        // Miss the entire bootstrap, three of four tiles and every tenth screen.
        for i in 0..4600 {
            let frame = tx.next_frame().unwrap();
            if i % 4 == 2
                && i / 4 % 10 != 0
                && matches!(rx.ingest(&frame).unwrap(), IngestEvent::ManifestReady)
            {
                return;
            }
        }
        panic!("failed to recover the manifest before leaving the first chunk");
    }

    #[test]
    fn late_joiner_eventually_gets_manifest() {
        // The bootstrap phase never recurs; the rotating Manifest interleave
        // must periodically re-emit the MANIFEST META (or CONTROL_BUNDLE) so a
        // receiver joining mid-epoch can still build the manifest decoder and
        // materialize entry names.
        let mut seed = 0x7711_2233u32;
        let data: Vec<u8> = (0..8192)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                seed as u8
            })
            .collect();
        let mut sender = Af2Sender::new(
            vec![(KIND_FILE, "late.bin".to_string(), data)],
            SenderConfig {
                symbol_size: 512,
                ..SenderConfig::default()
            },
        )
        .unwrap();
        for _ in 0..400 {
            let _ = sender.next_frame().unwrap(); // join late
        }
        let mut receiver = Af2Receiver::new();
        let mut manifest_ready = false;
        for _ in 0..3000 {
            let f = sender.next_frame().unwrap();
            if matches!(
                receiver.ingest(&f).unwrap(),
                IngestEvent::ManifestReady | IngestEvent::InlineComplete { .. }
            ) {
                manifest_ready = true;
                break;
            }
        }
        assert!(
            manifest_ready,
            "late joiner must receive a recurring MANIFEST META + symbols"
        );
    }

    #[test]
    fn chunk_object_ids_stay_stable_across_epochs() {
        // Freeing a chunk encoder on transition and rebuilding it later must
        // reproduce the identical object_id (deterministic re-encode), or
        // receivers would treat the replay as a foreign instance.
        let mut seed = 0x3344_5566u32;
        let data: Vec<u8> = (0..4096)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                seed as u8
            })
            .collect();
        let mut sender = Af2Sender::new(
            vec![(KIND_FILE, "stable.bin".to_string(), data)],
            SenderConfig {
                symbol_size: 512,
                redundancy_pct: 25,
                ..SenderConfig::default()
            },
        )
        .unwrap();
        let mut seen_chunk_oids: std::collections::HashSet<[u8; 16]> =
            std::collections::HashSet::new();
        let mut meta_count = 0;
        for _ in 0..3000 {
            let f = sender.next_frame().unwrap();
            let parsed = Af2Frame::from_bytes(&f).unwrap();
            if parsed.frame_type == FrameType::ObjectMeta {
                meta_count += 1;
                if parsed.body.get(5).copied() != Some(2) {
                    continue;
                }
                seen_chunk_oids.insert(parsed.object_id);
            } else if parsed.frame_type == FrameType::ControlBundle {
                if let Some(records) = crate::frame::parse_control_bundle(&parsed.body) {
                    for (kind, rec_bytes) in records {
                        if kind == FRAME_TYPE_OBJECT_META {
                            meta_count += 1;
                            if let Ok(rec) = ObjectMetaRecord::parse(rec_bytes) {
                                if rec.role == ROLE_CHUNK {
                                    seen_chunk_oids.insert(rec.recompute_object_id());
                                }
                            }
                        }
                    }
                }
            }
            if meta_count > 40 {
                break;
            }
        }
        assert!(
            seen_chunk_oids.len() == 1,
            "one chunk ⇒ exactly one chunk object_id across epochs, got {}",
            seen_chunk_oids.len()
        );
    }

    #[test]
    fn chunk_symbol_esis_never_repeat_across_epochs() {
        // §9.1/§9.2: source symbols are sent exactly once (epoch 1) and every
        // repair ESI is never re-issued — including across encoder
        // free/rebuild at epoch boundaries and chunk transitions.
        let mut sender = Af2Sender::new(
            vec![
                (KIND_FILE, "a.bin".to_string(), vec![0x41u8; 6144]),
                (KIND_FILE, "b.bin".to_string(), vec![0x42u8; 4096]),
            ],
            SenderConfig {
                symbol_size: 512,
                redundancy_pct: 25,
                ..SenderConfig::default()
            },
        )
        .unwrap();
        let mut seen: std::collections::HashSet<([u8; 16], u8, u32)> =
            std::collections::HashSet::new();
        let mut duplicates = 0usize;
        // Enough frames for several epochs (chunks are small).
        for _ in 0..4000 {
            let f = sender.next_frame().unwrap();
            let parsed = Af2Frame::from_bytes(&f).unwrap();
            if parsed.frame_type.is_symbol()
                && !seen.insert((parsed.object_id, parsed.sbn, parsed.esi))
            {
                duplicates += 1;
            }
        }
        assert_eq!(duplicates, 0, "no symbol frame may ever repeat");
    }

    #[test]
    fn manifest_repair_esi_exhaustion_replays_legal_repairs() {
        let mut sender = Af2Sender::new(
            vec![(KIND_FILE, "x.bin".to_string(), vec![0x55u8; 2048])],
            SenderConfig {
                symbol_size: 512,
                ..SenderConfig::default()
            },
        )
        .unwrap();
        let block_k = sender.manifest_encoder.block_source_symbol_counts[0];
        // This is the first invalid repair ordinal for block 0. The old guard
        // compared only the ordinal with MAX_ESI and let raptorq panic on
        // `block_k + ordinal` several symbols before nominal exhaustion.
        sender.manifest_encoder.next_repair_esi = MAX_ESI - block_k + 1;
        let frame = sender
            .get_manifest_interleave_frame()
            .expect("exhaustion must replay a legal repair symbol");
        let parsed = Af2Frame::from_bytes(&frame).unwrap();
        assert!(parsed.frame_type.is_symbol());
        assert!(
            parsed.esi >= block_k && parsed.esi <= MAX_ESI,
            "repair exhaustion replay must remain in the legal Repair ESI range"
        );
        assert_eq!(
            sender.manifest_encoder.next_repair_esi,
            MAX_ESI - block_k + 1
        );
    }

    #[test]
    fn recovery_windows_have_exact_fresh_symbol_budgets() {
        let mut sender = Af2Sender::new(
            vec![(KIND_FILE, "x.bin".to_string(), vec![0xA5u8; 700 << 10])],
            SenderConfig {
                symbol_size: 512,
                chunk_raw_size: 1 << 20,
                redundancy_pct: 10,
            },
        )
        .unwrap();
        sender.ensure_chunk_encoder(0).unwrap();
        let k = sender.chunk_encoders[0]
            .as_ref()
            .unwrap()
            .source_symbol_count;
        let redundancy = (u64::from(k) * 10 / 100).max(1) as u32;
        assert_eq!(sender.chunk_target_symbols_at(0, 1), k + redundancy);
        assert_eq!(
            sender.chunk_target_symbols_at(0, 2) - k,
            k + redundancy,
            "epoch 2 is the short recovery pass"
        );
        assert_eq!(
            sender.chunk_target_symbols_at(0, 3) - k,
            k.saturating_mul(4) + redundancy,
            "robust windows must carry 4K+R fresh repairs, not an absolute 4K target"
        );
        assert_eq!(
            sender.chunk_target_symbols_at(0, 4) - k,
            k + redundancy,
            "even recovery epochs must restore the fast revisit cadence"
        );
    }

    #[test]
    fn chunk_repair_esi_exhaustion_replays_repairs_and_advances_playlist() {
        // Exhausting chunk 0's fresh ESI cursor must explicitly replay legal
        // Repair packets without wrapping that cursor, then advance normally.
        let mut sender = Af2Sender::new(
            vec![
                (KIND_FILE, "a.bin".to_string(), vec![0x41u8; 700 << 10]),
                (KIND_FILE, "b.bin".to_string(), vec![0x42u8; 700 << 10]),
            ],
            SenderConfig {
                symbol_size: 512,
                chunk_raw_size: 1 << 20,
                redundancy_pct: 25,
            },
        )
        .unwrap();
        // Advance to chunk 0's phase (its encoder is built at chunk start and
        // spans the ROOT/META preamble plus the symbol pass).
        for _ in 0..64 {
            if sender.chunk_encoders[0].is_some() {
                break;
            }
            let _ = sender.next_frame().unwrap();
        }
        assert!(
            sender.chunk_encoders[0].is_some(),
            "chunk 0 encoder must be live in its symbol phase"
        );
        let chunk0_k = sender.chunk_encoders[0]
            .as_ref()
            .unwrap()
            .source_symbol_count;
        let first_invalid_repair = {
            let enc = sender.chunk_encoders[0].as_ref().unwrap();
            MAX_ESI - enc.block_source_symbol_counts[0] + 1
        };
        if let Some(enc) = sender.chunk_encoders[0].as_mut() {
            enc.next_repair_esi = first_invalid_repair;
        }
        sender.chunk_repair_esi[0] = first_invalid_repair;
        let chunk0_oid = sender.chunk_encoders[0].as_ref().unwrap().object_id;
        let replay = sender
            .get_chunk_symbol_frame(0, chunk0_k)
            .unwrap()
            .expect("exhausted chunk must replay a repair");
        let replay = Af2Frame::from_bytes(&replay).unwrap();
        assert!(replay.esi >= chunk0_k && replay.esi <= MAX_ESI);
        assert_eq!(sender.chunk_repair_esi[0], first_invalid_repair);
        let chunk1_oid = {
            sender.ensure_chunk_encoder(1).unwrap();
            sender.chunk_encoders[1].as_ref().unwrap().object_id
        };
        let mut chunk0_symbols = 0usize;
        let mut chunk1_symbols = 0usize;
        for _ in 0..600 {
            let f = sender.next_frame().unwrap();
            let parsed = Af2Frame::from_bytes(&f).unwrap();
            if parsed.frame_type.is_symbol() {
                if parsed.object_id[..4] == chunk0_oid[..4] {
                    chunk0_symbols += 1;
                } else if parsed.object_id[..4] == chunk1_oid[..4] {
                    chunk1_symbols += 1;
                }
            }
        }
        assert!(
            chunk0_symbols > 0,
            "exhausted chunk must remain broadcastable via explicit Repair replay"
        );
        assert!(
            chunk1_symbols > 0,
            "playlist must advance to the next chunk after exhaustion"
        );
    }

    #[test]
    fn exhausted_repair_replay_recovers_a_fixed_four_code_lane() {
        // A source-only fallback exposes the same source-index residue class
        // to a receiver that can consistently see only one of four tiles, so
        // it can never reach K. A 4K+R replay of the full Repair namespace
        // must remain independently decodable under that capture pattern.
        let mut x = 0x1234_5678u32;
        let data: Vec<u8> = (0..(64 << 10))
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                x as u8
            })
            .collect();
        let mut sender = Af2Sender::new(
            vec![(KIND_FILE, "fixed-lane.bin".to_string(), data)],
            SenderConfig {
                symbol_size: 512,
                chunk_raw_size: 1 << 20,
                redundancy_pct: 25,
            },
        )
        .unwrap();
        sender.ensure_chunk_encoder(0).unwrap();
        let enc = sender.chunk_encoders[0].as_ref().unwrap();
        let k = enc.source_symbol_count;
        let meta_frame = Af2Frame::from_bytes(&enc.meta_frame_bytes).unwrap();
        let meta_record = ObjectMetaRecord::parse(&meta_frame.body).unwrap();
        let object_meta = object_meta_from_oti(&meta_record.oti, 32 << 20).unwrap();
        let mut decoder = raptorq_core::Decoder::new(object_meta).unwrap();

        // MAX_ESI is invalid as a repair ordinal for every non-empty block,
        // forcing the explicit replay path while leaving the fresh cursor
        // pinned at its exhausted sentinel.
        sender.chunk_encoders[0].as_mut().unwrap().next_repair_esi = MAX_ESI;
        sender.chunk_repair_esi[0] = MAX_ESI;
        let redundancy = (u64::from(k) * 25 / 100).max(1) as u32;
        for displayed in 0..k.saturating_mul(4).saturating_add(redundancy) {
            let bytes = sender
                .get_chunk_symbol_frame(0, k.saturating_add(displayed))
                .unwrap()
                .unwrap();
            // Model a fixed physical tile: only every fourth displayed code
            // reaches this decoder.
            if displayed % 4 == 0 {
                let frame = Af2Frame::from_bytes(&bytes).unwrap();
                decoder
                    .add_symbol(&raptorq_core::Symbol::new(
                        frame.sbn as u32,
                        frame.esi,
                        frame.body,
                    ))
                    .unwrap();
            }
        }
        assert!(
            decoder.is_complete(),
            "fixed 1-of-4 capture must still converge after fresh ESI exhaustion"
        );
        assert_eq!(sender.chunk_repair_esi[0], MAX_ESI);
    }

    /// Host-side prep flow: plan_chunks → assemble → encode_chunk_balanced →
    /// new_with_preencoded. The layout must match the sender's own stream
    /// slicing and the receiver must complete the full transfer.
    #[test]
    fn preencoded_roundtrip_completes() {
        let text: Vec<u8> = {
            let paragraph = b"preencoded roundtrip payload; repetition compresses. ";
            let mut v = Vec::new();
            while v.len() < 900_000 {
                v.extend_from_slice(paragraph);
            }
            v
        };
        let items = vec![
            (KIND_FILE, "b.bin".to_string(), vec![0x33u8; 700_000]),
            (KIND_UTF8_TEXT, "a.txt".to_string(), text),
        ];
        let chunk_raw_size: u32 = 1 << 20;
        let config = SenderConfig {
            symbol_size: 512,
            chunk_raw_size,
            redundancy_pct: 25,
        };
        let metas: Vec<(u8, String, u64)> = items
            .iter()
            .map(|(k, p, c)| (*k, p.clone(), c.len() as u64))
            .collect();
        let plan = plan_chunks(&metas, chunk_raw_size).unwrap();
        assert_eq!(plan.len(), 2, "1.6 MiB stream → 2 chunks");
        let mut preencoded = Vec::new();
        for (index, segs) in plan.iter().enumerate() {
            let mut raw = Vec::new();
            for seg in segs {
                let (.., content) = &items[seg.item as usize];
                raw.extend_from_slice(&content[seg.start as usize..(seg.start + seg.len) as usize]);
            }
            let (codec, encoded) = crate::chunk::encode_chunk_balanced(&raw, 0, true);
            let pc = if codec == crate::meta::CODEC_RAW {
                PreencodedChunk::RawMarker
            } else {
                assert!(encoded.len() < raw.len(), "strictly-smaller invariant");
                PreencodedChunk::Encoded(codec, encoded)
            };
            preencoded.push((index as u32, pc));
        }
        let mut sender = Af2Sender::new_with_preencoded(items, config, preencoded).unwrap();
        let mut receiver = Af2Receiver::new();
        let mut manifest_ready = false;
        let mut ready = 0usize;
        for _ in 0..4000 {
            let frame = sender.next_frame().unwrap();
            match receiver.ingest(&frame).unwrap() {
                IngestEvent::ManifestReady => manifest_ready = true,
                IngestEvent::ChunkReady { .. } => ready += 1,
                _ => {}
            }
            if manifest_ready && ready == 2 {
                break;
            }
        }
        assert!(manifest_ready);
        assert_eq!(ready, 2, "both preencoded chunks must complete");
    }

    #[test]
    fn preencoded_rejects_invariant_violations() {
        let items = vec![(KIND_FILE, "a.bin".to_string(), vec![0x11u8; 4096])];
        let config = SenderConfig {
            symbol_size: 512,
            chunk_raw_size: 1 << 20,
            redundancy_pct: 25,
        };
        // Not strictly smaller.
        let raw_clone = items[0].2.clone();
        let err = Af2Sender::new_with_preencoded(
            items.clone(),
            config.clone(),
            vec![(
                0,
                PreencodedChunk::Encoded(crate::meta::CODEC_ZSTD, raw_clone),
            )],
        );
        assert!(err.err().unwrap().to_string().contains("strictly-smaller"));
        // A valid, strictly-smaller encoding of DIFFERENT bytes must also be
        // rejected at build time instead of producing a broadcast every
        // receiver rejects at the Manifest-bound raw-hash gate.
        let wrong_raw = vec![0x22u8; 4096];
        let (wrong_codec, wrong_encoded) = crate::chunk::encode_chunk(&wrong_raw);
        assert!(matches!(wrong_codec, CODEC_ZSTD | CODEC_XZ));
        let err = Af2Sender::new_with_preencoded(
            items.clone(),
            config.clone(),
            vec![(0, PreencodedChunk::Encoded(wrong_codec, wrong_encoded))],
        );
        assert!(err
            .err()
            .unwrap()
            .to_string()
            .contains("canonical raw slice"));
        // RAW bytes must use the marker, not carried bytes.
        let err = Af2Sender::new_with_preencoded(
            items.clone(),
            config.clone(),
            vec![(
                0,
                PreencodedChunk::Encoded(crate::meta::CODEC_RAW, vec![1, 2, 3]),
            )],
        );
        assert!(err.err().unwrap().to_string().contains("RawMarker"));
        // Out-of-range index.
        let err = Af2Sender::new_with_preencoded(
            items.clone(),
            config,
            vec![(7, PreencodedChunk::RawMarker)],
        );
        assert!(err.err().unwrap().to_string().contains("out of range"));
        // Duplicate index.
        let config = SenderConfig {
            symbol_size: 512,
            chunk_raw_size: 1 << 20,
            redundancy_pct: 25,
        };
        let err = Af2Sender::new_with_preencoded(
            items,
            config,
            vec![
                (0, PreencodedChunk::RawMarker),
                (0, PreencodedChunk::RawMarker),
            ],
        );
        assert!(err.err().unwrap().to_string().contains("twice"));
    }

    #[test]
    fn plan_chunks_mirrors_canonical_stream() {
        // NFD "é" must plan identically to NFC (build_manifest normalizes),
        // directories carry no stream bytes, and the assembled chunks equal
        // the NFC-path-ordered concatenation.
        let items = [
            (crate::id::KIND_DIRECTORY, "dir/".to_string(), Vec::new()),
            (
                KIND_UTF8_TEXT,
                "me\u{301}xico.txt".to_string(), // NFD; NFC sorts before b.bin
                b"nfd path normalizes".to_vec(),
            ),
            (KIND_FILE, "b.bin".to_string(), vec![0xAB; 30]),
        ];
        let metas: Vec<(u8, String, u64)> = items
            .iter()
            .map(|(k, p, c)| (*k, p.clone(), c.len() as u64))
            .collect();
        let chunk_raw_size = 1 << 20; // single chunk
        let plan = plan_chunks(&metas, chunk_raw_size).unwrap();
        assert_eq!(plan.len(), 1);
        let mut assembled = Vec::new();
        for seg in &plan[0] {
            let content = &items[seg.item as usize].2;
            assembled
                .extend_from_slice(&content[seg.start as usize..(seg.start + seg.len) as usize]);
        }
        // NFC-normalized "méxico.txt" ('m' = 0x6d) sorts AFTER "b.bin"
        // ('b' = 0x62) in path-byte order, so b.bin's bytes come first.
        let expected = [vec![0xAB; 30].as_slice(), b"nfd path normalizes".as_slice()].concat();
        assert_eq!(assembled, expected);
        // Empty content (all-directories) is unrepresentable, matching build.
        assert!(matches!(
            plan_chunks(
                &[(crate::id::KIND_DIRECTORY, "d/".to_string(), 0)],
                chunk_raw_size
            ),
            Err(SenderError::EmptyContent)
        ));
    }

    #[test]
    fn rotated_stream_wraps_without_skipping_or_double_counting() {
        let cfg = SenderConfig {
            chunk_raw_size: 1 << 20,
            symbol_size: 1400,
            redundancy_pct: 5,
        };
        let raw = vec![0x59; (2 << 20) + 1];
        let seed = Af2Sender::new(vec![(KIND_FILE, "x".into(), raw.clone())], cfg.clone()).unwrap();
        let (manifest, _) = Manifest::parse(seed.manifest_bytes()).unwrap();
        let mut tx = Af2Sender::from_manifest_streamed(manifest, cfg).unwrap();
        assert!(tx.set_start_chunk(3).is_err());
        tx.set_start_chunk(2).unwrap();
        assert_eq!(tx.transfer_id(), seed.transfer_id());
        let mut rx = Af2Receiver::new();
        let mut order = Vec::new();
        let mut position = 0;
        for _ in 0..3000 {
            let frame = match tx.next_frame() {
                Ok(frame) => frame,
                Err(SenderError::ChunkNotStaged(i)) => {
                    assert_eq!(tx.first_pass_position(), position);
                    let part = raw.chunks(1 << 20).nth(i as usize).unwrap();
                    tx.stage_chunk(i, CODEC_RAW, part.to_vec()).unwrap();
                    continue;
                }
                Err(e) => panic!("{e}"),
            };
            if let IngestEvent::ChunkReady { index, raw: data } = rx.ingest(&frame).unwrap() {
                assert!(rx.verify_chunk(index, &data));
                order.push(index);
            }
            let next = tx.first_pass_position();
            assert!(next >= position && next <= raw.len() as u64);
            if tx.current_chunk_index() == Some(0) && position == 0 {
                assert_eq!(next, 1);
            }
            position = next;
            if tx.epoch() == 2 {
                break;
            }
        }
        assert_eq!(order, [2, 0, 1]);
        assert_eq!(tx.epoch(), 2);
        assert_eq!(position, raw.len() as u64);
        assert!(tx.set_start_chunk(0).is_err());
    }

    #[test]
    fn chunk_table_limit_is_checked_before_allocating_the_plan() {
        let entry = |len| [(KIND_FILE, "large".to_owned(), len)];
        assert!(plan_chunks(&entry((128u64 << 30) + 1), 1 << 20).is_err());
        assert!(plan_chunks(&entry(1u64 << 40), 1).is_err());
        let plan = plan_chunks(&entry(128u64 << 30), 8 << 20).unwrap();
        assert_eq!(plan.len(), 16384);
        assert_eq!(plan[16383][0].start, (128u64 << 30) - (8 << 20));
    }

    #[test]
    fn plan_chunks_rejects_aggregate_overflow_and_protocol_oversize() {
        let overflow = vec![
            (KIND_FILE, "a".to_string(), u64::MAX),
            (KIND_FILE, "b".to_string(), 1),
        ];
        assert!(plan_chunks(&overflow, 1 << 20)
            .unwrap_err()
            .to_string()
            .contains("overflow"));

        let oversized = vec![(
            KIND_FILE,
            "large".to_string(),
            crate::root::MAX_TOTAL_RAW_SIZE + 1,
        )];
        assert!(plan_chunks(&oversized, 1 << 20)
            .unwrap_err()
            .to_string()
            .contains("protocol limit"));
    }

    #[test]
    fn inline_small_completes_in_one_frame_and_debounces_foreign_relock() {
        let mut tx_a = Af2Sender::new(
            vec![(KIND_UTF8_TEXT, "hello.txt".into(), b"hello inline!".to_vec())],
            SenderConfig {
                symbol_size: 1432,
                ..SenderConfig::default()
            },
        )
        .unwrap();
        let mut tx_b = Af2Sender::new(
            vec![(KIND_UTF8_TEXT, "other.txt".into(), b"other inline!".to_vec())],
            SenderConfig {
                symbol_size: 1432,
                ..SenderConfig::default()
            },
        )
        .unwrap();

        let fa = tx_a.next_frame().unwrap();
        assert_eq!(Af2Frame::from_bytes(&fa).unwrap().frame_type, FrameType::InlineSmall);

        let mut rx = Af2Receiver::new();
        assert_eq!(
            rx.ingest(&fa).unwrap(),
            IngestEvent::InlineComplete {
                index: 0,
                raw: b"hello inline!".to_vec(),
                relocked: false,
            }
        );
        // Duplicate inline frame for same completed transfer is dropped.
        assert_eq!(rx.ingest(&fa).unwrap(), IngestEvent::Dropped);

        // Foreign INLINE_SMALL must still respect the 3-frame relock debounce.
        let fb = tx_b.next_frame().unwrap();
        assert_eq!(rx.ingest(&fb).unwrap(), IngestEvent::RootMismatch { streak: 1 });
        assert_eq!(rx.ingest(&fb).unwrap(), IngestEvent::RootMismatch { streak: 2 });
        assert_eq!(
            rx.ingest(&fb).unwrap(),
            IngestEvent::InlineComplete {
                index: 0,
                raw: b"other inline!".to_vec(),
                relocked: true,
            }
        );
    }

    #[test]
    fn zstd_manifest_compresses_and_round_trips() {
        let mut items = Vec::new();
        for i in 0..80 {
            items.push((
                KIND_FILE,
                format!("subdir/nested/repeated_prefix_file_{i:03}.txt"),
                vec![(i & 0xff) as u8; 64],
            ));
        }
        let mut tx = Af2Sender::new(
            items,
            SenderConfig {
                symbol_size: 512,
                chunk_raw_size: 1 << 20,
                redundancy_pct: 10,
            },
        )
        .unwrap();
        assert_eq!(tx.manifest_codec, CODEC_ZSTD);
        assert!(tx.manifest_encoded_bytes.len() < tx.manifest_bytes.len());

        let mut rx = Af2Receiver::new();
        let mut got_manifest = false;
        for _ in 0..500 {
            let f = tx.next_frame().unwrap();
            match rx.ingest(&f).unwrap() {
                IngestEvent::ManifestReady | IngestEvent::InlineComplete { .. } => {
                    got_manifest = true;
                    break;
                }
                _ => {}
            }
        }
        assert!(got_manifest, "Zstd-compressed manifest must decode cleanly");
        assert_eq!(rx.manifest().unwrap().entries.len(), 80);
    }

    #[test]
    fn control_bundle_locks_root_and_metas_in_one_frame() {
        let mut seed = 0x1122_3344u32;
        let data: Vec<u8> = (0..16_384)
            .map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                seed as u8
            })
            .collect();
        let mut tx = Af2Sender::new(
            vec![(KIND_FILE, "bundle.bin".into(), data)],
            SenderConfig {
                symbol_size: 1432,
                chunk_raw_size: 1 << 20,
                redundancy_pct: 5,
            },
        )
        .unwrap();
        // Skip bootstrap into chunk 0 so we capture a 3-record chunk bundle.
        let mut chunk_bundle = None;
        for _ in 0..64 {
            let f = tx.next_frame().unwrap();
            let parsed = Af2Frame::from_bytes(&f).unwrap();
            if parsed.frame_type == FrameType::ControlBundle {
                if let Some(recs) = crate::frame::parse_control_bundle(&parsed.body) {
                    if recs.len() == 3 {
                        chunk_bundle = Some(f);
                        break;
                    }
                }
            }
        }
        let bundle = chunk_bundle.expect("must emit 3-record CONTROL_BUNDLE");
        let mut rx = Af2Receiver::new();
        assert_eq!(rx.ingest(&bundle).unwrap(), IngestEvent::RootLocked);
        assert!(rx.root().is_some());
        // Feeding a chunk symbol immediately after the single bundle must be
        // accepted without waiting for a separate OBJECT_META frame.
        let mut accepted = false;
        for _ in 0..64 {
            let f = tx.next_frame().unwrap();
            if Af2Frame::from_bytes(&f).unwrap().frame_type.is_symbol()
                && matches!(rx.ingest(&f).unwrap(), IngestEvent::SymbolAccepted)
            {
                accepted = true;
                break;
            }
        }
        assert!(accepted, "single CONTROL_BUNDLE must bind chunk META immediately");
    }

    #[test]
    fn epoch1_group_bounds_cover_huge_transfers_cleanly() {
        let chunk = 8u32 << 20;
        let manifest = crate::manifest::build_manifest_from_hashes(
            [(KIND_FILE, "huge.bin".into(), 1024u64 << 20, [0xAA; 32])],
            chunk,
            vec![[0xBB; 32]; 128],
        )
        .unwrap();
        let tx = Af2Sender::from_manifest_streamed(
            manifest,
            SenderConfig {
                symbol_size: 1448,
                chunk_raw_size: chunk,
                redundancy_pct: 5,
            },
        )
        .unwrap();
        let (last_start, max_group) = tx
            .epoch1_groups()
            .expect("1 GiB must enable Epoch 1 grouping");
        assert!((4..=64).contains(&max_group));
        assert!(last_start > 0 && last_start < 128);
        let mut covered = vec![false; 128];
        let mut ord = 0;
        while ord < 128 {
            let (s, e) = tx.epoch1_group_bounds(ord).unwrap();
            assert_eq!(s, ord);
            assert!(e > s && e - s <= max_group);
            for slot in &mut covered[s..e] {
                assert!(!*slot);
                *slot = true;
            }
            ord = e;
        }
        assert!(covered.into_iter().all(|c| c));
    }
}
