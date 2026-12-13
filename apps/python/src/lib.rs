//! Python bridge for the AF2 (AirFerry Protocol 2) offline file sender.
//!
//! Wire format, identity derivation, playlist and per-chunk codecs all live
//! in the shared core (`af2`, `qr-protocol`, `transfer-engine`); this crate
//! is a thin pyo3 surface: **one regular file in, AF2 wire frames / QR
//! matrices out**. There is no v1 residue here — no session ids, no segment
//! descriptors, no SHA-256: identity is BLAKE3-based (Content ID / Transfer
//! ID / Object ID, SPEC §4) and the emission order is the §9.2 automatic
//! playlist.
//!
//! Bounded-memory contract (mirrors the browser sender):
//! - construction streams the input exactly once, hashing the entry and every
//!   canonical chunk with incremental BLAKE3 ([`af2::id::new_hasher`]); only
//!   32-byte digests are retained;
//! - the sender is built with [`Af2Sender::from_manifest_streamed`]; each
//!   chunk is encoded (per the `compression` policy) and staged from the
//!   input file on demand when the playlist reaches it, then freed again;
//! - playback is finite: `repeats` full epochs (Bootstrap + every chunk's
//!   source symbols + repair redundancy, × `repeats`), then the generator
//!   reports completion instead of looping forever like the live hosts.

use af2::{
    frame::{MAX_T, MIN_T},
    manifest::build_manifest_from_hashes,
    meta::{CODEC_RAW, CODEC_XZ, CODEC_ZSTD},
    root::CHUNK_SIZES,
    Af2Sender, SenderConfig, SenderError,
};
use blake3::Hasher;
use pyo3::exceptions::{PyOSError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::PyBytes;
use qr_protocol::{compress, CodeMode};
use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

/// AF2 canonical chunk default (SPEC §9.3): 8 MiB.
pub const DEFAULT_CHUNK_RAW_SIZE: u32 = 8 * 1024 * 1024;
/// Streaming hash buffer (1 MiB) — the only content-sized allocation.
const HASH_BUFFER_BYTES: usize = 1 << 20;
/// Bounded in-memory cache for compressed chunks across multi-epoch repeats.
const STAGE_CACHE_BUDGET_BYTES: usize = 64 << 20;
/// Version-40 QR side; every AF2 wire frame (30 B overhead + T ≤ 2400)
/// renders inside it, so the render scratch never grows.
const MAX_QR_SIDE: usize = 177;
/// Playback bound: `repeats` full epochs, same ceiling as the v1 sender.
const MAX_REPEATS: u32 = 100;
/// Largest legal AF2 manifest-entry path component (SPEC §7.2).
const MAX_FILENAME_BYTES: usize = 255;

/// NFC-normalize a raw filename and validate it against the §7.2 wire path
/// rules. Pure (no filesystem access): callers AND tests can exercise the
/// full NFD → NFC component-budget boundary on EVERY filesystem — including
/// Linux ext4, which rejects the 309-byte on-disk NFD name itself with
/// ENAMETOOLONG before `prepare()` ever sees it.
fn normalize_and_validate_filename(raw: &str) -> Result<String, String> {
    // Normalize BEFORE measuring: macOS/APFS hands out NFD-decomposed names
    // whose NFC form can fit the 255-byte budget even though the on-disk
    // bytes do not.
    let normalized: String = raw.nfc().collect();
    if normalized.is_empty()
        || normalized.len() > MAX_FILENAME_BYTES
        || normalized.starts_with('/')
        || normalized.contains('\\')
        || normalized.contains('\0')
        || normalized.chars().any(|c| (c as u32) < 0x20)
        || matches!(normalized.as_str(), "." | "..")
    {
        return Err(format!(
            "input filename {normalized:?} is not a legal AF2 wire path \
             (non-empty UTF-8, ≤ {MAX_FILENAME_BYTES} bytes, no separators or control characters)"
        ));
    }
    Ok(normalized)
}

#[derive(Debug)]
enum NativeError {
    Io(io::Error),
    Value(String),
}

impl std::fmt::Display for NativeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) => write!(f, "{error}"),
            Self::Value(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for NativeError {}

impl From<io::Error> for NativeError {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
    }
}

impl From<SenderError> for NativeError {
    fn from(value: SenderError) -> Self {
        Self::Value(value.to_string())
    }
}

impl From<NativeError> for PyErr {
    fn from(value: NativeError) -> Self {
        match value {
            NativeError::Io(error) => PyOSError::new_err(error.to_string()),
            NativeError::Value(message) => PyValueError::new_err(message),
        }
    }
}

type NativeResult<T> = Result<T, NativeError>;

/// Per-chunk compression policy (SPEC §10.1: a compressed tag is only legal
/// when strictly smaller than the raw chunk; every mode falls back to RAW).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    Auto,
    None,
    Zstd,
    Xz,
}

impl Mode {
    fn parse(value: &str) -> NativeResult<Self> {
        match value {
            "auto" => Ok(Self::Auto),
            "none" => Ok(Self::None),
            "zstd" => Ok(Self::Zstd),
            "xz" => Ok(Self::Xz),
            _ => Err(NativeError::Value(
                "compression must be 'auto', 'none', 'zstd', or 'xz'".into(),
            )),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::None => "none",
            Self::Zstd => "zstd",
            Self::Xz => "xz",
        }
    }
}

/// Everything the on-demand staging path needs from a prepared transfer.
/// Kept as one small borrowable bundle so [`stage_plan`] can take
/// `&mut Af2Sender` (a field of the pyclass) without a conflicting borrow.
struct StagePlan {
    input_path: PathBuf,
    mode: Mode,
    chunk_raw_size: u32,
    original_size: u64,
    chunk_count: u32,
    channel_bps: u64,
    chunk_hashes: Vec<[u8; 32]>,
    chunk_cache: std::collections::HashMap<u32, (u8, Vec<u8>)>,
    cache_bytes: usize,
}

/// Read one canonical chunk from the input file, encode it per the policy
/// and stage it into a streamed sender with the prep-time RAW digest
/// (the core then skips the in-core re-hash/decompress gate).
fn stage_plan(plan: &mut StagePlan, sender: &mut Af2Sender, index: u32) -> NativeResult<()> {
    if index >= plan.chunk_count {
        return Err(NativeError::Value(format!(
            "chunk index {index} out of range (chunk_count {})",
            plan.chunk_count
        )));
    }
    if let Some((codec, encoded)) = plan.chunk_cache.get(&index) {
        return sender
            .stage_chunk_with_raw_hash(
                index,
                *codec,
                encoded.clone(),
                plan.chunk_hashes[index as usize],
            )
            .map_err(NativeError::from);
    }
    let start = u64::from(index) * u64::from(plan.chunk_raw_size);
    let len = (plan.original_size - start)
        .min(u64::from(plan.chunk_raw_size))
        .try_into()
        .map_err(|_| {
            NativeError::Value("canonical chunk exceeds addressable memory".into())
        })?;
    let mut file = File::open(&plan.input_path)?;
    file.seek(SeekFrom::Start(start))?;
    let mut raw = vec![0u8; len];
    file.read_exact(&mut raw)?;
    // The input must still match the digest captured at prepare() time: a
    // file modified between prepare() and playback would otherwise stage
    // content the manifest never described (the core's stage gate only sees
    // the digest WE supply). Fail cleanly instead of emitting a stream the
    // receiver can never verify.
    let expected = plan.chunk_hashes[index as usize];
    if *blake3::hash(&raw).as_bytes() != expected {
        return Err(NativeError::Value(format!(
            "input file changed on disk during encoding: chunk {index} does not \
             match the hash captured at prepare() time (restore the file or \
             re-run the conversion)"
        )));
    }
    let (codec, encoded): (u8, Vec<u8>) = match plan.mode {
        // Forced RAW — never attempt a codec.
        Mode::None => (CODEC_RAW, raw),
        // Zstd level 1 (the balanced policy's fast tier) only when strictly
        // smaller; the receiver's window clamp (≤ 2^23) is enforced by
        // qr-protocol's encoder.
        Mode::Zstd => match compress::compress(&raw, 1) {
            Ok(z) if z.len() < raw.len() => (CODEC_ZSTD, z),
            _ => (CODEC_RAW, raw),
        },
        // XZ preset 6 — the tag path receivers decode; strictly-smaller gate.
        Mode::Xz => match compress::compress_with(&raw, compress::COMPRESSION_XZ) {
            Ok(x) if x.len() < raw.len() => (CODEC_XZ, x),
            _ => (CODEC_RAW, raw),
        },
        // Balanced sender policy: sample skip + best-of(zstd-L1, xz-p2) +
        // R-gated escalation by the playout payload rate; single-chunk
        // transfers always take the full-ratio preset.
        Mode::Auto => {
            af2::chunk::encode_chunk_balanced(&raw, plan.channel_bps, plan.chunk_count == 1)
        }
    };
    if plan.cache_bytes.saturating_add(encoded.len()) <= STAGE_CACHE_BUDGET_BYTES {
        plan.cache_bytes += encoded.len();
        plan.chunk_cache.insert(index, (codec, encoded.clone()));
    }
    sender
        .stage_chunk_with_raw_hash(
            index,
            codec,
            encoded,
            plan.chunk_hashes[index as usize],
        )
        .map_err(NativeError::from)
}

/// Hex encode (lowercase) — identity surfaces are strings in Python.
fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A prepared single-file AF2 sender: streamed manifest, on-demand chunk
/// staging and epoch-bounded playback.
#[pyclass(module = "airferry._native")]
struct NativeTransfer {
    #[pyo3(get)]
    filename: String,
    #[pyo3(get)]
    original_size: u64,
    #[pyo3(get)]
    transfer_id_hex: String,
    #[pyo3(get)]
    content_id_hex: String,
    #[pyo3(get)]
    chunk_count: u32,
    #[pyo3(get)]
    chunk_raw_size: u32,
    #[pyo3(get)]
    compression: String,
    #[pyo3(get)]
    symbol_size: usize,
    /// Heuristic single-epoch frame budget (see [`NativeTransfer::prepare`]).
    #[pyo3(get)]
    estimated_frames: u64,
    #[pyo3(get)]
    repeats: u32,
    plan: StagePlan,
    /// Kept for the exact-count simulation pass; small (hashes + paths only).
    manifest: af2::manifest::Manifest,
    config: SenderConfig,
    sender: Af2Sender,
    code_mode: CodeMode,
    cached_total_frames: Option<u64>,
    finished: bool,
}

#[pymethods]
impl NativeTransfer {
    #[new]
    #[allow(clippy::too_many_arguments)]
    #[pyo3(signature = (input_path, compression="auto", symbol_size=1440, redundancy_pct=50, chunk_raw_size=8388608, repeats=1, channel_bps=0, code_mode="qr", inline_fec=false))]
    fn new(
        py: Python<'_>,
        input_path: PathBuf,
        compression: &str,
        symbol_size: usize,
        redundancy_pct: u8,
        chunk_raw_size: u32,
        repeats: u32,
        channel_bps: u64,
        code_mode: &str,
        inline_fec: bool,
    ) -> PyResult<Self> {
        let optical = match code_mode {
            "qr" => CodeMode::Qr,
            "afgrid" => CodeMode::AfGrid,
            _ => return Err(PyValueError::new_err("code_mode must be qr or afgrid")),
        };
        py.detach(|| {
            Self::prepare(
                &input_path,
                compression,
                symbol_size,
                redundancy_pct,
                chunk_raw_size,
                repeats,
                channel_bps,
            )
        })
        .map(|mut transfer| {
            transfer.code_mode = optical;
            if inline_fec {
                transfer.sender.enable_inline_fec();
            }
            transfer
        })
        .map_err(Into::into)
    }

    /// 1-based broadcast epoch currently being played (SPEC §9.2).
    #[getter]
    fn epoch(&self) -> u32 {
        self.sender.epoch()
    }

    /// Inline payloads include the entire first chunk on every tile.
    #[getter]
    fn inline_small(&self) -> bool {
        self.sender.is_inline()
    }

    /// Playlist position: `Some(chunk)` inside a chunk window, `None` during
    /// bootstrap / manifest recovery windows.
    #[getter]
    fn chunk_index(&self) -> Option<u32> {
        self.sender.current_chunk_index()
    }

    /// Exact playlist frame count for `repeats` full epochs. Runs one
    /// throwaway simulation pass (staged exactly like playback, bytes
    /// discarded) and caches the result. Bounded memory — the simulation
    /// never holds more than the live chunk encoder.
    fn total_frames(&mut self, py: Python<'_>) -> PyResult<u64> {
        if let Some(total) = self.cached_total_frames {
            return Ok(total);
        }
        let total = py
            .detach(|| self.count_frames())
            .map_err(PyErr::from)?;
        self.cached_total_frames = Some(total);
        Ok(total)
    }

    /// Next AF2 wire frame (30 B control / 20 B compact symbol overhead), or `None`
    /// once `repeats` full epochs have been emitted.
    fn next_frame<'py>(&mut self, py: Python<'py>) -> PyResult<Option<Bound<'py, PyBytes>>> {
        let frame = py.detach(|| self.next_frame_bytes()).map_err(PyErr::from)?;
        match frame {
            Some(bytes) => Ok(Some(PyBytes::new(py, &bytes))),
            None => Ok(None),
        }
    }

    /// Render the next frame: `(side, modules)` with row-major grayscale,
    /// `0` = black (dark module), `255` = white, no quiet zone — or `None`
    /// when playback is finished.
    fn next_qr<'py>(
        &mut self,
        py: Python<'py>,
    ) -> PyResult<Option<(usize, Bound<'py, PyBytes>)>> {
        let rendered = py.detach(|| self.next_qr_bytes()).map_err(PyErr::from)?;
        match rendered {
            Some((side, modules)) => Ok(Some((side, PyBytes::new(py, &modules)))),
            None => Ok(None),
        }
    }
}

impl NativeTransfer {
    fn prepare(
        input_path: &Path,
        compression: &str,
        symbol_size: usize,
        redundancy_pct: u8,
        chunk_raw_size: u32,
        repeats: u32,
        channel_bps: u64,
    ) -> NativeResult<Self> {
        let mode = Mode::parse(compression)?;
        // AF2 wire T domain (SPEC §5): 256..=2400, 8-byte aligned.
        if !(MIN_T..=MAX_T).contains(&symbol_size) || !symbol_size.is_multiple_of(8) {
            return Err(NativeError::Value(format!(
                "symbol_size must be in {MIN_T}..={MAX_T} and 8-byte aligned (got {symbol_size})"
            )));
        }
        if !CHUNK_SIZES.contains(&chunk_raw_size) {
            let allowed: Vec<String> = CHUNK_SIZES
                .iter()
                .map(|size| format!("{} MiB", size >> 20))
                .collect();
            return Err(NativeError::Value(format!(
                "chunk_raw_size must be one of [{}] (got {chunk_raw_size})",
                allowed.join(", ")
            )));
        }
        if !(1..=100).contains(&redundancy_pct) {
            return Err(NativeError::Value(
                "redundancy_pct must be in 1..=100 (0 repair symbols cannot recover)".into(),
            ));
        }
        if !(1..=MAX_REPEATS).contains(&repeats) {
            return Err(NativeError::Value(format!(
                "repeats must be in 1..={MAX_REPEATS} (got {repeats})"
            )));
        }

        // Canonical wire path: a bare, NFC-normalized filename. The helper
        // normalizes BEFORE the length pre-check and applies the full §7.2
        // path rules; this pre-check keeps a huge input from being hashed
        // for nothing. The manifest builder re-applies NFC + path rules.
        let on_disk_name = input_path
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| {
                NativeError::Value("input filename must be valid UTF-8".into())
            })?;
        let name = normalize_and_validate_filename(on_disk_name)
            .map_err(NativeError::Value)?;

        let source = File::open(input_path)?;
        let initial = source.metadata()?;
        if !initial.is_file() {
            return Err(NativeError::Value("input must be a regular file".into()));
        }
        if initial.len() == 0 {
            return Err(NativeError::Value(
                "empty files cannot be sent by AirFerry: AF2 wire v2 cannot encode a \
                 zero-byte canonical stream"
                    .into(),
            ));
        }

        // Check the selected chunk geometry before reading a potentially
        // multi-terabyte file. A small chunk size hits the table limit first.
        let max_bytes = u64::from(af2::root::MAX_CHUNK_COUNT) * u64::from(chunk_raw_size);
        if initial.len() > max_bytes {
            return Err(NativeError::Value(format!(
                "input exceeds the AF2 chunk table ({max_bytes} bytes at chunk_raw_size={chunk_raw_size})"
            )));
        }

        // Single streaming pass: entry BLAKE3 + one BLAKE3 per canonical
        // chunk. Only digests survive — arbitrary file sizes stay bounded.
        let mut reader = BufReader::with_capacity(HASH_BUFFER_BYTES, source);
        let mut entry_hasher = Hasher::new();
        let mut chunk_hasher = Hasher::new();
        let mut chunk_hashes: Vec<[u8; 32]> = Vec::new();
        let mut filled: usize = 0;
        let mut original_size: u64 = 0;
        let mut buffer = vec![0u8; HASH_BUFFER_BYTES];
        loop {
            let count = reader.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            if count as u64 > initial.len() - original_size {
                return Err(NativeError::Value("input grew during preparation".into()));
            }
            entry_hasher.update(&buffer[..count]);
            original_size = original_size
                .checked_add(count as u64)
                .ok_or_else(|| NativeError::Value("input size overflow".into()))?;
            let mut pos = 0;
            while pos < count {
                let take = (chunk_raw_size as usize - filled).min(count - pos);
                chunk_hasher.update(&buffer[pos..pos + take]);
                filled += take;
                pos += take;
                if filled == chunk_raw_size as usize {
                    chunk_hashes.push(*chunk_hasher.finalize().as_bytes());
                    chunk_hasher = Hasher::new();
                    filled = 0;
                }
            }
        }
        if original_size != initial.len() {
            return Err(NativeError::Value("input shrank during preparation".into()));
        }
        if filled > 0 {
            chunk_hashes.push(*chunk_hasher.finalize().as_bytes());
        }

        let entry_hash = *entry_hasher.finalize().as_bytes();
        // Authoritative path validation + NFC normalization + chunk geometry
        // (empty stream, ≤ 4 TiB, chunk-hash table length) all happen here.
        let manifest = build_manifest_from_hashes(
            [(af2::id::KIND_FILE, name.clone(), original_size, entry_hash)],
            chunk_raw_size,
            chunk_hashes.clone(),
        )
        .map_err(|error| {
            NativeError::Value(format!("AF2 manifest build failed: {error}"))
        })?;
        let filename = manifest
            .entries
            .first()
            .map(|entry| entry.path.clone())
            .ok_or_else(|| NativeError::Value("manifest has no entry".to_owned()))?;

        let config = SenderConfig {
            symbol_size,
            chunk_raw_size,
            redundancy_pct,
        };
        let sender = Af2Sender::from_manifest_streamed(manifest.clone(), config.clone())
            .map_err(|error| {
                NativeError::Value(format!("AF2 sender build failed: {error}"))
            })?;

        let estimate = config.raw_pass_codes(original_size, sender.manifest_bytes().len(), 0)
            .ok_or_else(|| NativeError::Value("invalid AF2 playlist geometry".into()))?;

        Ok(Self {
            filename,
            original_size,
            transfer_id_hex: hex_lower(&sender.transfer_id()),
            content_id_hex: hex_lower(&sender.content_id()),
            chunk_count: manifest.chunk_count,
            chunk_raw_size,
            compression: mode.as_str().to_owned(),
            symbol_size,
            estimated_frames: estimate,
            repeats,
            plan: StagePlan {
                input_path: input_path.to_owned(),
                mode,
                chunk_raw_size,
                original_size,
                chunk_count: manifest.chunk_count,
                channel_bps,
                chunk_hashes,
                chunk_cache: std::collections::HashMap::new(),
                cache_bytes: 0,
            },
            manifest,
            config,
            sender,
            code_mode: CodeMode::Qr,
            cached_total_frames: None,
            finished: false,
        })
    }

    /// Exact frame count for `repeats` epochs via a throwaway simulation
    /// pass. The playlist provably advances one epoch per full chunk sweep;
    /// the geometric cap below only defends the binding against a hang if
    /// the core ever regresses.
    fn count_frames(&mut self) -> NativeResult<u64> {
        let manifest = self.manifest.clone();
        let mut sender = Af2Sender::from_manifest_streamed(manifest, self.config.clone())
            .map_err(NativeError::from)?;
        let symbol_size = u64::try_from(self.symbol_size).unwrap_or(u64::MAX);
        let chunk_k = u64::from(self.chunk_raw_size).div_ceil(symbol_size);
        let manifest_k = u64::try_from(sender.manifest_bytes().len())
            .map(|len| len.div_ceil(symbol_size))
            .unwrap_or(u64::MAX);
        let repair = |k: u64| (k * u64::from(self.config.redundancy_pct) / 100).max(1);
        // Up to three sweeps per epoch, each with a Manifest and chunk
        // preambles. The longest fallback sends 8K+R when the receiver pool
        // cannot hold all chunks. Double the bound for control repeats.
        let manifest_window = 2 + manifest_k + repair(manifest_k);
        let chunk_window = 5 + 8 * chunk_k + repair(chunk_k);
        let sweep = manifest_window.saturating_add(u64::from(self.chunk_count).saturating_mul(chunk_window));
        let cap = u64::from(self.repeats)
            .saturating_mul(3)
            .saturating_mul(sweep)
            .saturating_add(8 + manifest_k.max(4))
            .saturating_mul(2);
        let mut count: u64 = 0;
        while sender.epoch() <= self.repeats {
            match sender.next_frame() {
                Ok(_) => {
                    count = count.saturating_add(1);
                    if count > cap {
                        return Err(NativeError::Value(
                            "AF2 playlist exceeded its geometric frame bound".into(),
                        ));
                    }
                }
                Err(SenderError::ChunkNotStaged(index)) => {
                    stage_plan(&mut self.plan, &mut sender, index)?
                }
                Err(error) => return Err(NativeError::from(error)),
            }
        }
        Ok(count)
    }

    fn next_frame_bytes(&mut self) -> NativeResult<Option<Vec<u8>>> {
        if self.finished {
            return Ok(None);
        }
        // The epoch counter flips INSIDE the call that emits the last frame
        // of the previous epoch, so test before generating: every frame of
        // epochs 1..=repeats is emitted exactly once and the video frame
        // count stays bounded (no infinite generator, no dead loop).
        if self.sender.epoch() > self.repeats {
            self.finished = true;
            return Ok(None);
        }
        loop {
            match self.sender.next_frame() {
                Ok(frame) => return Ok(Some(frame)),
                // Stage-and-retry: `next_frame` is transactional (a failed
                // call rolls back every emission counter), so the retry
                // produces exactly the frame sequence an always-staged
                // sender would have emitted.
                Err(SenderError::ChunkNotStaged(index)) => {
                    stage_plan(&mut self.plan, &mut self.sender, index)?
                }
                Err(error) => return Err(NativeError::from(error)),
            }
        }
    }

    fn next_qr_bytes(&mut self) -> NativeResult<Option<(usize, Vec<u8>)>> {
        let Some(frame) = self.next_frame_bytes()? else {
            return Ok(None);
        };
        let mut scratch = [0u8; MAX_QR_SIDE * MAX_QR_SIDE];
        let side = self.code_mode.encode_into(&frame, &mut scratch)
            .map_err(|error| NativeError::Value(error.to_string()))?;
        debug_assert!(side <= MAX_QR_SIDE);
        // qr_render emits 1 = dark; AirFerry displays consume 0 = black,
        // 255 = white.
        let mut modules = Vec::with_capacity(side * side);
        for &dark in &scratch[..side * side] {
            modules.push(if dark == 1 { 0 } else { 255 });
        }
        Ok(Some((side, modules)))
    }
}

#[pyfunction]
fn recommended_chunk_raw_size(total_raw_size: u64) -> u32 {
    af2::root::recommended_chunk_raw_size(total_raw_size)
}

#[pymodule]
fn _native(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_class::<NativeTransfer>()?;
    module.add_function(wrap_pyfunction!(recommended_chunk_raw_size, module)?)?;
    module.add("SENDER_PROFILES_JSON", qr_protocol::SENDER_PROFILES_JSON)?;
    module.add("DEFAULT_CHUNK_RAW_SIZE", DEFAULT_CHUNK_RAW_SIZE)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use transfer_engine::{ingest_status::INGEST_ERROR, ReceiverSession};

    fn prepare_in(
        dir: &Path,
        name: &str,
        data: &[u8],
        mode: &str,
        chunk_raw_size: u32,
    ) -> NativeTransfer {
        let input = dir.join(name);
        fs::write(&input, data).unwrap();
        NativeTransfer::prepare(&input, mode, 1400, 50, chunk_raw_size, 1, 0).unwrap()
    }

    /// Incompressible-ish pseudorandom bytes (xorshift), deterministic.
    fn pseudorandom(len: usize, seed: u64) -> Vec<u8> {
        let mut state = seed | 1;
        let mut out = Vec::with_capacity(len);
        while out.len() < len {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            out.extend_from_slice(&state.to_le_bytes());
        }
        out.truncate(len);
        out
    }

    /// Drive the transfer into a fresh `ReceiverSession` until complete,
    /// then assert the §13 final-stream gate and return (bytes, frames).
    fn round_trip(transfer: &mut NativeTransfer) -> (Vec<u8>, usize) {
        let mut receiver = ReceiverSession::new();
        round_trip_with(&mut receiver, transfer)
    }

    /// [`round_trip`] against an already-fed session (tests that consumed
    /// frames for inspection must ingest them too, or the receiver never
    /// locks onto the ROOT frame).
    fn round_trip_with(
        receiver: &mut ReceiverSession,
        transfer: &mut NativeTransfer,
    ) -> (Vec<u8>, usize) {
        let mut frames = 0usize;
        while !receiver.is_complete() {
            let frame = transfer
                .next_frame_bytes()
                .unwrap()
                .expect("playlist finished before the receiver completed");
            let status = receiver.ingest(&frame);
            assert_ne!(status, INGEST_ERROR, "receiver rejected a wire frame");
            frames += 1;
            assert!(frames < 20_000_000, "runaway playlist");
        }
        let stream = receiver
            .assemble_all()
            .expect("a complete session must reassemble");
        assert!(receiver.verify_final_stream(&stream));
        (stream, frames)
    }

    #[test]
    fn single_chunk_round_trip_every_mode() {
        let dir = tempfile::tempdir().unwrap();
        // Periodic, compressible content: every codec path gets exercised.
        let original: Vec<u8> = (0..40_000).map(|i| (i % 251) as u8).collect();
        for mode in ["none", "zstd", "xz", "auto"] {
            let mut transfer = prepare_in(dir.path(), "测试-data.bin", &original, mode, 8 << 20);
            assert_eq!(transfer.chunk_count, 1, "{mode}");
            assert_eq!(transfer.original_size, original.len() as u64);
            assert_eq!(transfer.filename, "测试-data.bin");
            let (stream, _) = round_trip(&mut transfer);
            assert_eq!(stream, original, "{mode}");
        }
    }

    #[test]
    fn multi_chunk_with_one_byte_tail_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        // 1 MiB chunks: two full chunks plus a 1-byte tail chunk.
        let original = pseudorandom(2 * (1 << 20) + 1, 0x9E3779B97F4A7C15);
        fs::write(dir.path().join("multi.bin"), &original).unwrap();
        let mut transfer = NativeTransfer::prepare(
            &dir.path().join("multi.bin"),
            "auto",
            2400,
            10,
            1 << 20,
            1,
            0,
        )
        .unwrap();
        assert_eq!(transfer.chunk_count, 3);
        let (stream, frames) = round_trip(&mut transfer);
        assert_eq!(stream, original);
        // Both full windows include 10% repairs. The one-byte tail completes
        // with its first source symbol. Allow controls and bound their cost.
        let k = (1usize << 20).div_ceil(2400);
        let min_frames = 8 + 1 + 3 * 3 + 2 * (k + k / 10) + 1;
        assert!((min_frames..=min_frames * 115 / 100).contains(&frames), "got {frames} frames");
    }

    #[test]
    fn exact_chunk_multiple_needs_no_tail() {
        let dir = tempfile::tempdir().unwrap();
        let original = pseudorandom(2 * (1 << 20), 7);
        fs::write(dir.path().join("exact.bin"), &original).unwrap();
        let mut transfer = NativeTransfer::prepare(
            &dir.path().join("exact.bin"),
            "none",
            1400,
            50,
            1 << 20,
            1,
            0,
        )
        .unwrap();
        assert_eq!(transfer.chunk_count, 2);
        let (stream, _) = round_trip(&mut transfer);
        assert_eq!(stream, original);
    }

    #[test]
    fn total_frames_is_exact_and_playback_is_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let original = b"AirFerry AF2 repeats\x00\xff".repeat(512);
        let mut transfer = prepare_in(dir.path(), "bounded.bin", &original, "none", 1 << 20);
        let total = transfer.count_frames().unwrap();
        assert!(total > 0);
        // The simulation and the live pass must agree exactly: emit the
        // WHOLE bounded playlist (the receiver would complete earlier, mid
        // epoch 1, so byte verification uses a fresh transfer below).
        let mut emitted: u64 = 0;
        while transfer.next_frame_bytes().unwrap().is_some() {
            emitted += 1;
            assert!(emitted <= total, "playlist exceeded its exact count");
        }
        assert_eq!(emitted, total);
        // Finished is sticky and the epoch stopped past `repeats`.
        assert!(transfer.next_frame_bytes().unwrap().is_none());
        assert!(transfer.next_frame_bytes().unwrap().is_none());
        assert_eq!(transfer.count_frames().unwrap(), total);
        assert!(transfer.sender.epoch() > transfer.repeats);
        // The same policy recovers the original bytes through the receiver.
        let mut fresh = prepare_in(dir.path(), "bounded.bin", &original, "none", 1 << 20);
        let (stream, _) = round_trip(&mut fresh);
        assert_eq!(stream, original);
    }

    #[test]
    fn repeats_cover_every_epoch_exactly() {
        let dir = tempfile::tempdir().unwrap();
        let original = b"epoch coverage".repeat(2048);
        fs::write(dir.path().join("epochs.bin"), &original).unwrap();
        let mut once = NativeTransfer::prepare(
            &dir.path().join("epochs.bin"),
            "none",
            1400,
            50,
            1 << 20,
            1,
            0,
        )
        .unwrap();
        let mut twice = NativeTransfer::prepare(
            &dir.path().join("epochs.bin"),
            "none",
            1400,
            50,
            1 << 20,
            2,
            0,
        )
        .unwrap();
        let total_once = once.count_frames().unwrap();
        let total_twice = twice.count_frames().unwrap();
        assert!(total_twice > total_once, "epoch 2 adds a recovery window");
        // Both playlists run to their epoch-driven end: the epoch counter of
        // a `repeats`=1 transfer flips to 2 past its last frame, a
        // `repeats`=2 transfer flips to 3.
        let mut once_frames = 0u64;
        while once.next_frame_bytes().unwrap().is_some() {
            once_frames += 1;
            assert!(once_frames <= total_once);
        }
        assert_eq!(once_frames, total_once);
        let mut twice_frames = 0u64;
        while twice.next_frame_bytes().unwrap().is_some() {
            twice_frames += 1;
            assert!(twice_frames <= total_twice);
        }
        assert_eq!(twice_frames, total_twice);
        assert_eq!(once.sender.epoch(), 2);
        assert_eq!(twice.sender.epoch(), 3);
    }

    #[test]
    fn frames_are_constant_size_af2_wire_frames() {
        let dir = tempfile::tempdir().unwrap();
        let mut transfer =
            prepare_in(dir.path(), "wire.bin", &b"wire shape".repeat(64), "none", 1 << 20);
        let mut previous: Option<usize> = None;
        let mut checked = 0usize;
        // Drain the whole (tiny-file) playlist: every frame must carry the
        // same wire shape — magic + version 2 and a constant T + 30 length.
        while let Some(frame) = transfer.next_frame_bytes().unwrap() {
            assert_eq!(&frame[..3], b"AF\x02", "magic + wire version 2");
            if let Some(length) = previous {
                assert_eq!(frame.len(), length);
            }
            previous = Some(frame.len());
            checked += 1;
            assert!(checked < 100_000, "runaway playlist");
        }
        assert!(checked >= 6, "inline or bootstrap emits at least 6 frames");
        // Compact mode: symbol_size=1400 -> control_t = 1400 - 8 = 1392,
        // full inline/control frame = control_t + 30 = 1422 bytes.
        assert_eq!(previous, Some(22 + 1400));
    }

    #[test]
    fn next_qr_renders_grayscale_modules() {
        let dir = tempfile::tempdir().unwrap();
        let mut transfer = prepare_in(dir.path(), "qr.bin", &b"qr surface".repeat(32), "none", 1 << 20);
        for _ in 0..6 {
            let (side, modules) = transfer.next_qr_bytes().unwrap().unwrap();
            assert!((21..=MAX_QR_SIDE).contains(&side));
            assert_eq!(side % 4, 1, "QR sides are 4k+1");
            assert_eq!(modules.len(), side * side);
            assert!(modules.iter().all(|&value| value == 0 || value == 255));
        }
        assert!(transfer.estimated_frames > 0);
    }

    #[test]
    fn identity_is_content_and_chunk_size_bound() {
        let dir = tempfile::tempdir().unwrap();
        let data = b"identity matters\x00\xff".repeat(64);
        fs::write(dir.path().join("id.bin"), &data).unwrap();
        let a = NativeTransfer::prepare(
            &dir.path().join("id.bin"),
            "none",
            1400,
            50,
            8 << 20,
            1,
            0,
        )
        .unwrap();
        let b = NativeTransfer::prepare(
            &dir.path().join("id.bin"),
            "zstd",
            1400,
            50,
            8 << 20,
            1,
            0,
        )
        .unwrap();
        let c = NativeTransfer::prepare(
            &dir.path().join("id.bin"),
            "none",
            1400,
            50,
            1 << 20,
            1,
            0,
        )
        .unwrap();
        // Same content ⇒ same Content ID and Transfer ID regardless of the
        // compression POLICY (per-chunk codecs are not part of identity).
        assert_eq!(a.content_id_hex, b.content_id_hex);
        assert_eq!(a.transfer_id_hex, b.transfer_id_hex);
        // A different chunk_raw_size re-cuts the identity: Transfer ID
        // changes, Content ID does not (SPEC §4).
        assert_ne!(a.transfer_id_hex, c.transfer_id_hex);
        assert_eq!(a.content_id_hex, c.content_id_hex);
        assert_eq!(a.transfer_id_hex.len(), 32);
        assert_eq!(a.content_id_hex.len(), 64);
    }

    #[test]
    fn rejects_invalid_parameters_and_inputs() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("params.bin");
        fs::write(&input, b"payload").unwrap();
        let base = |symbol_size, redundancy, chunk_size, repeats, mode| {
            NativeTransfer::prepare(
                &input,
                mode,
                symbol_size,
                redundancy,
                chunk_size,
                repeats,
                0,
            )
        };
        assert!(base(1401, 50, 8 << 20, 1, "none").is_err());
        assert!(base(255, 50, 8 << 20, 1, "none").is_err());
        assert!(base(2408, 50, 8 << 20, 1, "none").is_err());
        assert!(base(256, 50, 8 << 20, 1, "none").is_ok());
        assert!(base(2400, 50, 8 << 20, 1, "none").is_ok());
        assert!(base(1400, 50, 3 << 20, 1, "none").is_err());
        assert!(base(1400, 0, 8 << 20, 1, "none").is_err());
        // AF2 repair-ratio cap: a percentage in 1..=100 (NOT a 0..=255 byte
        // value — the v1 sender's ceiling must not leak into the wire API).
        assert!(base(1400, 101, 8 << 20, 1, "none").is_err());
        let redundancy_message = NativeTransfer::prepare(&input, "none", 1400, 101, 8 << 20, 1, 0)
            .err()
            .map(|error| error.to_string())
            .unwrap_or_default();
        assert!(
            redundancy_message.contains("1..=100"),
            "{redundancy_message}"
        );
        assert!(base(1400, 50, 8 << 20, 0, "none").is_err());
        assert!(base(1400, 50, 8 << 20, 101, "none").is_err());
        assert!(base(1400, 50, 8 << 20, 1, "lz4").is_err());
        // Empty content is rejected (AF2 cannot encode a zero-byte stream).
        let empty = dir.path().join("empty.bin");
        fs::write(&empty, b"").unwrap();
        let message = NativeTransfer::prepare(&empty, "none", 1400, 50, 8 << 20, 1, 0)
            .err()
            .map(|error| error.to_string())
            .unwrap_or_default();
        assert!(message.contains("empty"), "{message}");
        // Directories and missing files never prepare.
        assert!(NativeTransfer::prepare(
            dir.path(),
            "none",
            1400,
            50,
            8 << 20,
            1,
            0
        )
        .is_err());
        assert!(NativeTransfer::prepare(
            &dir.path().join("missing.bin"),
            "none",
            1400,
            50,
            8 << 20,
            1,
            0
        )
        .is_err());
        // The input survives every rejected attempt.
        assert_eq!(fs::read(&input).unwrap(), b"payload");
    }

    #[test]
    fn compression_policy_selects_the_wire_codec() {
        // Compressible content must actually take a compressed tag, and a
        // RAW-forced transfer must never compress. `stage_plan` staging
        // success already proves the §10.1 strictly-smaller invariant (the
        // core rejects non-strictly-smaller Zstd/Xz pairs); here we confirm
        // the codec tag the receiver will see on the chunk META frame.
        use af2::{meta::ObjectMetaRecord, Af2Frame, FrameType};
        let dir = tempfile::tempdir().unwrap();
        let original = b"compress me, AirFerry!\n".repeat(4096);
        for (mode, expect_raw) in [
            ("none", true),
            ("zstd", false),
            ("xz", false),
            ("auto", false),
        ] {
            let mut transfer = prepare_in(dir.path(), "squeeze.bin", &original, mode, 8 << 20);
            let mut receiver = ReceiverSession::new();
            let mut saw_chunk_meta = false;
            for _ in 0..200_000 {
                let frame = transfer.next_frame_bytes().unwrap().unwrap();
                let status = receiver.ingest(&frame);
                assert_ne!(status, INGEST_ERROR);
                let parsed = Af2Frame::from_bytes(&frame).unwrap();
                if parsed.frame_type == FrameType::ObjectMeta {
                    if let Ok(record) = ObjectMetaRecord::parse(&parsed.body) {
                        if record.role == af2::id::ROLE_CHUNK {
                            saw_chunk_meta = true;
                            assert_eq!(record.codec_id == CODEC_RAW, expect_raw, "{mode}");
                            break;
                        }
                    }
                } else if parsed.frame_type == FrameType::ControlBundle {
                    if let Some(records) = af2::frame::parse_control_bundle(&parsed.body) {
                        for (kind, rec_bytes) in records {
                            if kind == af2::frame::FRAME_TYPE_OBJECT_META {
                                if let Ok(record) = ObjectMetaRecord::parse(rec_bytes) {
                                    if record.role == af2::id::ROLE_CHUNK {
                                        saw_chunk_meta = true;
                                        assert_eq!(
                                            record.codec_id == CODEC_RAW,
                                            expect_raw,
                                            "{mode}"
                                        );
                                        break;
                                    }
                                }
                            }
                        }
                        if saw_chunk_meta {
                            break;
                        }
                    }
                } else if parsed.frame_type == FrameType::InlineSmall {
                    if let Some(inline) = af2::frame::parse_inline_small(&parsed.body) {
                        saw_chunk_meta = true;
                        assert_eq!(inline.data_codec == CODEC_RAW, expect_raw, "{mode}");
                        break;
                    }
                }
            }
            assert!(saw_chunk_meta, "{mode}: chunk META never appeared");
            let (stream, _) = round_trip_with(&mut receiver, &mut transfer);
            assert_eq!(stream, original, "{mode}");
        }
    }

    #[test]
    fn nfd_filename_within_nfc_component_budget_is_accepted() {
        // Regression: macOS/APFS hands out NFD-decomposed filenames. 100 ×
        // "é" (e + U+0301) makes the on-disk name 309 UTF-8 bytes — over
        // the 255-byte §7.2 component budget — while its NFC form is only
        // 209 bytes. The pre-check must normalize BEFORE measuring, or such
        // a file is rejected even though the wire name fits.
        let nfd_name = format!("file-{}.bin", "e\u{0301}".repeat(100));
        assert!(nfd_name.len() > MAX_FILENAME_BYTES);
        // The pure helper covers the 309 → 209 byte boundary on EVERY
        // filesystem: Linux ext4 rejects the on-disk NFD name itself with
        // ENAMETOOLONG, so the disk round-trips below must stay optional.
        let validated = normalize_and_validate_filename(&nfd_name).unwrap();
        assert_eq!(validated, nfd_name.nfc().collect::<String>());
        assert!(validated.len() <= MAX_FILENAME_BYTES);
        // The same helper still rejects illegal wire paths.
        for bad in [
            "",
            ".",
            "..",
            "a\\b",
            "a\0b",
            "a\nb",
            &"x".repeat(MAX_FILENAME_BYTES + 1),
        ] {
            assert!(
                normalize_and_validate_filename(bad).is_err(),
                "{bad:?} must be rejected"
            );
        }

        // End-to-end: prepare() reports the NFC wire name for a portable
        // NFD on-disk name (every filesystem accepts this short component).
        let dir = tempfile::tempdir().unwrap();
        let portable = "file-e\u{0301}.bin";
        let input = dir.path().join(portable);
        fs::write(&input, b"nfc budget").unwrap();
        let transfer =
            NativeTransfer::prepare(&input, "none", 1400, 50, 8 << 20, 1, 0).unwrap();
        // The wire name is the NFC form regardless of the on-disk form.
        assert_eq!(transfer.filename, "file-\u{00e9}.bin");

        // The 309-byte NFD name is verified on disk wherever the filesystem
        // allows it (macOS APFS); gracefully skipped where the filesystem's
        // own component-length limit rejects it (Linux ext4 ENAMETOOLONG).
        let big_input = dir.path().join(&nfd_name);
        if write_or_skip_filename_limit(&big_input, b"nfc budget") {
            let transfer =
                NativeTransfer::prepare(&big_input, "none", 1400, 50, 8 << 20, 1, 0)
                    .unwrap();
            assert_eq!(transfer.filename, nfd_name.nfc().collect::<String>());
        }
    }

    /// Write `bytes` to `path`, returning whether the write happened. A
    /// filesystem's per-component name-length limit (Linux ext4: 255 bytes →
    /// ENAMETOOLONG) rejecting the 309-byte NFD probe name is a property of
    /// the storage, not of the code under test, so the disk round-trip is
    /// skipped there — the pure-helper assertions above still cover the
    /// boundary everywhere.
    fn write_or_skip_filename_limit(path: &Path, bytes: &[u8]) -> bool {
        match fs::write(path, bytes) {
            Ok(()) => true,
            Err(error) => {
                // ENAMETOOLONG: errno 36 on Linux, 63 on macOS; Rust also
                // surfaces it as ErrorKind::InvalidFilename.
                const ENAMETOOLONG_CODES: [i32; 2] = [36, 63];
                let name_too_long = error.kind() == std::io::ErrorKind::InvalidFilename
                    || error
                        .raw_os_error()
                        .is_some_and(|code| ENAMETOOLONG_CODES.contains(&code));
                assert!(
                    name_too_long,
                    "unexpected fs::write failure for {path:?}: {error}"
                );
                false
            }
        }
    }

    #[test]
    fn input_mutated_after_prepare_fails_cleanly() {
        // Regression: `stage_plan` re-reads the input at playback time. If
        // the file was mutated between prepare() and the first chunk stage,
        // the prep-time digest no longer describes the bytes — staging them
        // anyway would emit a stream the receiver can never verify. The
        // mismatch must surface as a clean error instead.
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("mutate.bin");
        let original = b"original content".repeat(64);
        fs::write(&input, &original).unwrap();
        let mut transfer =
            NativeTransfer::prepare(&input, "none", 1400, 50, 1 << 20, 1, 0).unwrap();
        // Mutate the input while the playlist is still in its bootstrap
        // frames (same size, so staging reaches the hash gate, not EOF).
        fs::write(&input, vec![0xA5u8; original.len()]).unwrap();
        let mut frames = 0usize;
        let error = loop {
            match transfer.next_frame_bytes() {
                Ok(_) => {
                    frames += 1;
                    assert!(frames < 100_000, "runaway playlist");
                }
                Err(error) => break error,
            }
        };
        // Mutated single-chunk inputs fail immediately when chunk 0 is staged
        // (either before frame 0 for inline-probe or after bootstrap).
        assert!(frames <= 16, "mutation must fail before chunk emission");
        let message = error.to_string();
        assert!(
            message.contains("changed on disk"),
            "unclear error: {message}"
        );
    }
}