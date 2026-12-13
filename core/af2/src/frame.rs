//! AF2 wire frame (protocol 2).
//!
//! ```text
//! [Header 26 B][Payload Area T B][Frame CRC32 4 B]     total overhead 30 B
//! ```
//!
//! | off | len | field     | notes                                        |
//! |----:|----:|-----------|----------------------------------------------|
//! |   0 |   2 | magic     | ASCII `AF` (0x4146)                          |
//! |   2 |   1 | version   | fixed 2; unknown → reject                    |
//! |   3 |   1 | type      | 1=ROOT 2=OBJECT_META 3=SYMBOL; unknown → drop|
//! |   4 |  16 | object_id | SYMBOL/META = Object ID; ROOT = Transfer ID   |
//! |  20 |   2 | body_len  | valid bytes inside the Payload Area           |
//! |  22 |   1 | sbn       | RaptorQ SBN (control frames must be 0)        |
//! |  23 |   3 | esi       | RaptorQ ESI, u24 BE (control frames must be 0)|
//!
//! `T = 帧总长 − 30`，必须 `256 ≤ T ≤ 2400` 且 `T % 8 == 0`；一个 Broadcast
//! Instance 内恒定。SYMBOL 的 `body_len == T`；控制帧 `body_len ≤ T` 且
//! `body_len..T` 必须全零。Frame CRC32（IEEE）覆盖 Header + 完整 Payload Area
//! （含零填充）。CRC 只查扫码误码，不认证。
//!
//! Spec: `docs/SPEC.md` §5.

use crc32fast::Hasher;

/// ASCII "AF".
pub const MAGIC: u16 = 0x4146;
pub const WIRE_VERSION: u8 = 2;

pub const FRAME_TYPE_ROOT: u8 = 1;
pub const FRAME_TYPE_OBJECT_META: u8 = 2;
pub const FRAME_TYPE_SYMBOL: u8 = 3;
pub const FRAME_TYPE_CONTROL_BUNDLE: u8 = 4;
pub const FRAME_TYPE_INLINE_SMALL: u8 = 5;
pub const FRAME_TYPE_COMPACT_SYMBOL: u8 = 6;
pub const FRAME_TYPE_INLINE_FEC: u8 = 7;

pub const CONTROL_BUNDLE_MAGIC: &[u8; 4] = b"AFB2";
pub const CONTROL_BUNDLE_SCHEMA: u8 = 1;
pub const INLINE_SMALL_MAGIC: &[u8; 4] = b"AFI2";
pub const INLINE_SMALL_SCHEMA: u8 = 1;
pub const INLINE_FEC_MAGIC: &[u8; 4] = b"AFF2";
pub const INLINE_FEC_SCHEMA: u8 = 1;
pub const INLINE_FEC_HEADER_SIZE: usize = 16;

pub const HEADER_SIZE: usize = 26;
pub const FOOTER_SIZE: usize = 4;
/// Compact symbol frame layout (type 6):
/// `[AF:2][ver=2:1][type=6:1][short_object_id:8][sbn:1][esi:3][payload:T][crc32:4]`
/// Total wire overhead = 20 B (saves 10 B over type 3 while preserving full
/// 32-bit IEEE CRC-32 and 64-bit routing prefix with <10^-11 collision at 128 GiB).
pub const COMPACT_HEADER_SIZE: usize = 16;
pub const COMPACT_FOOTER_SIZE: usize = 4;
pub const MIN_T: usize = 256;
pub const MAX_T: usize = 2400;

/// Largest legal ESI value; the wire field is an unsigned 24-bit integer.
pub const MAX_ESI: u32 = (1 << 24) - 1;
/// SBN legal domain 0..=254 (255 is reserved by RFC 6330).
pub const MAX_SBN: u8 = 254;
/// Maximum number of source blocks an AF2 object may span: the 8-bit SBN
/// field addresses 0..=MAX_SBN, i.e. 1..=255 blocks. This is the SINGLE
/// source of truth for the Z ceiling on every side of the wire — the
/// receiver's OTI gate (`object_meta_from_oti`), the sender's encoder builds,
/// and `raptorq_core::meta::MAX_SOURCE_BLOCKS` all derive from / match it,
/// so the 254/255/256 semantics can never drift apart.
pub const MAX_SOURCE_BLOCKS: usize = MAX_SBN as usize + 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameType {
    Root,
    ObjectMeta,
    Symbol,
    ControlBundle,
    InlineSmall,
    CompactSymbol,
    InlineFec,
}

impl FrameType {
    #[inline]
    pub fn is_symbol(self) -> bool {
        matches!(self, Self::Symbol | Self::CompactSymbol | Self::InlineFec)
    }
}

/// Errors raised by frame encode/decode.
#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("buffer too short: need {need}, have {have}")]
    BufferTooShort { need: usize, have: usize },
    #[error("bad magic: expected 0x{expected:04X}, got 0x{got:04X}")]
    BadMagic { expected: u16, got: u16 },
    #[error("unsupported wire version {0}")]
    BadVersion(u8),
    #[error("unknown frame type {0}")]
    UnknownType(u8),
    #[error("T out of range: {t} (must be {min}..={max}, 8-aligned)")]
    BadT { t: usize, min: usize, max: usize },
    #[error("body_len {body_len} exceeds T {t}")]
    BodyTooLong { body_len: usize, t: usize },
    #[error("payload padding must be zero")]
    NonZeroPadding,
    #[error("control frame must carry sbn=0/esi=0 (got sbn={sbn}, esi={esi})")]
    ControlCoordinates { sbn: u8, esi: u32 },
    #[error("frame CRC mismatch")]
    CrcMismatch,
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut h = Hasher::new();
    h.update(bytes);
    h.finalize()
}

/// Deterministic per-symbol payload whitening for `COMPACT_SYMBOL` (type 6).
/// Ensures Pass 1 source symbols (even all-zero / structured / text chunks)
/// produce uniform 50/50 optical module entropy identical to Epoch 2 RaptorQ
/// repair symbols, eliminating Nyquist 1×1 checkerboard moiré on phone cameras.
#[inline]
fn whiten_compact_payload(short_id: [u8; 8], sbn: u8, esi: u32, payload: &mut [u8]) {
    let hi = u32::from_be_bytes([short_id[0], short_id[1], short_id[2], short_id[3]]);
    let lo = u32::from_be_bytes([short_id[4], short_id[5], short_id[6], short_id[7]]);
    let mut s = hi
        ^ lo.rotate_left(11)
        ^ ((u32::from(sbn) << 24) | (esi & 0x00FF_FFFF))
        ^ 0x9E37_79B9;
    if s == 0 {
        s = 0xA5A5_5A5A;
    }
    let mut chunks = payload.chunks_exact_mut(4);
    for c in &mut chunks {
        s ^= s << 13;
        s ^= s >> 17;
        s ^= s << 5;
        let k = s.to_le_bytes();
        c[0] ^= k[0];
        c[1] ^= k[1];
        c[2] ^= k[2];
        c[3] ^= k[3];
    }
    let rem = chunks.into_remainder();
    if !rem.is_empty() {
        s ^= s << 13;
        s ^= s >> 17;
        s ^= s << 5;
        let k = s.to_le_bytes();
        for (dst, &kb) in rem.iter_mut().zip(&k) {
            *dst ^= kb;
        }
    }
}

/// An encoded AF2 frame (header fields + payload area of exactly `t` bytes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Af2Frame {
    pub frame_type: FrameType,
    /// Object ID (SYMBOL/OBJECT_META) or Transfer ID (ROOT).
    pub object_id: [u8; 16],
    pub sbn: u8,
    pub esi: u32,
    /// Valid body bytes (`body_len ≤ t`).
    pub body: Vec<u8>,
    /// Total payload-area size T (body + zero padding).
    pub t: usize,
}

impl Af2Frame {
    /// Wire length of a standard frame (types 1..=5) with payload area `t`.
    pub fn wire_size(t: usize) -> usize {
        HEADER_SIZE + t + FOOTER_SIZE
    }

    /// Wire length of a `FrameType::CompactSymbol` (type 6) frame with payload `t`.
    pub fn compact_wire_size(t: usize) -> usize {
        COMPACT_HEADER_SIZE + t + COMPACT_FOOTER_SIZE
    }

    fn type_code(&self) -> u8 {
        match self.frame_type {
            FrameType::Root => FRAME_TYPE_ROOT,
            FrameType::ObjectMeta => FRAME_TYPE_OBJECT_META,
            FrameType::Symbol => FRAME_TYPE_SYMBOL,
            FrameType::ControlBundle => FRAME_TYPE_CONTROL_BUNDLE,
            FrameType::InlineSmall => FRAME_TYPE_INLINE_SMALL,
            FrameType::CompactSymbol => FRAME_TYPE_COMPACT_SYMBOL,
            FrameType::InlineFec => FRAME_TYPE_INLINE_FEC,
        }
    }

    fn type_from_code(code: u8) -> Result<FrameType, FrameError> {
        match code {
            FRAME_TYPE_ROOT => Ok(FrameType::Root),
            FRAME_TYPE_OBJECT_META => Ok(FrameType::ObjectMeta),
            FRAME_TYPE_SYMBOL => Ok(FrameType::Symbol),
            FRAME_TYPE_CONTROL_BUNDLE => Ok(FrameType::ControlBundle),
            FRAME_TYPE_INLINE_SMALL => Ok(FrameType::InlineSmall),
            FRAME_TYPE_COMPACT_SYMBOL => Ok(FrameType::CompactSymbol),
            FRAME_TYPE_INLINE_FEC => Ok(FrameType::InlineFec),
            other => Err(FrameError::UnknownType(other)),
        }
    }

    /// Serialize to wire bytes (header + padded payload + CRC).
    ///
    /// Panics never: all invariants are validated and returned as errors.
    pub fn to_bytes(&self) -> Result<Vec<u8>, FrameError> {
        if !(MIN_T..=MAX_T).contains(&self.t) || !self.t.is_multiple_of(8) {
            return Err(FrameError::BadT {
                t: self.t,
                min: MIN_T,
                max: MAX_T,
            });
        }
        if self.body.len() > self.t {
            return Err(FrameError::BodyTooLong {
                body_len: self.body.len(),
                t: self.t,
            });
        }
        if self.frame_type == FrameType::CompactSymbol {
            return Self::encode_compact_symbol_bytes(
                self.object_id,
                self.sbn,
                self.esi,
                &self.body,
                self.t,
            );
        }
        match self.frame_type {
            FrameType::Symbol | FrameType::CompactSymbol | FrameType::InlineFec => {
                if self.body.len() != self.t {
                    return Err(FrameError::BodyTooLong {
                        body_len: self.body.len(),
                        t: self.t,
                    });
                }
                if self.sbn > MAX_SBN || self.esi > MAX_ESI {
                    return Err(FrameError::ControlCoordinates {
                        sbn: self.sbn,
                        esi: self.esi,
                    });
                }
            }
            FrameType::Root
            | FrameType::ObjectMeta
            | FrameType::ControlBundle
            | FrameType::InlineSmall => {
                if self.sbn != 0 || self.esi != 0 {
                    return Err(FrameError::ControlCoordinates {
                        sbn: self.sbn,
                        esi: self.esi,
                    });
                }
            }
        }
        let mut out = Vec::with_capacity(Self::wire_size(self.t));
        out.extend_from_slice(&MAGIC.to_be_bytes());
        out.push(WIRE_VERSION);
        out.push(self.type_code());
        out.extend_from_slice(&self.object_id);
        out.extend_from_slice(&(self.body.len() as u16).to_be_bytes());
        out.push(self.sbn);
        out.extend_from_slice(&self.esi.to_be_bytes()[1..4]); // u24 BE
        debug_assert_eq!(out.len(), HEADER_SIZE);
        out.extend_from_slice(&self.body);
        out.resize(HEADER_SIZE + self.t, 0);
        let crc = crc32(&out);
        out.extend_from_slice(&crc.to_be_bytes());
        Ok(out)
    }

    /// Encode a `FrameType::Symbol` frame directly from a borrowed `body` slice,
    /// avoiding the intermediate `body.to_vec()` allocation that constructing
    /// `Af2Frame { body: ..., .. }.to_bytes()` incurs on every symbol frame.
    pub fn encode_symbol_bytes(
        object_id: [u8; 16],
        sbn: u8,
        esi: u32,
        body: &[u8],
        t: usize,
    ) -> Result<Vec<u8>, FrameError> {
        if !(MIN_T..=MAX_T).contains(&t) || !t.is_multiple_of(8) {
            return Err(FrameError::BadT {
                t,
                min: MIN_T,
                max: MAX_T,
            });
        }
        if body.len() != t {
            return Err(FrameError::BodyTooLong {
                body_len: body.len(),
                t,
            });
        }
        if sbn > MAX_SBN || esi > MAX_ESI {
            return Err(FrameError::ControlCoordinates { sbn, esi });
        }
        let mut out = Vec::with_capacity(Self::wire_size(t));
        out.extend_from_slice(&MAGIC.to_be_bytes());
        out.push(WIRE_VERSION);
        out.push(FRAME_TYPE_SYMBOL);
        out.extend_from_slice(&object_id);
        out.extend_from_slice(&(body.len() as u16).to_be_bytes());
        out.push(sbn);
        out.extend_from_slice(&esi.to_be_bytes()[1..4]);
        debug_assert_eq!(out.len(), HEADER_SIZE);
        out.extend_from_slice(body);
        let crc = crc32(&out);
        out.extend_from_slice(&crc.to_be_bytes());
        Ok(out)
    }

    /// Encode a `FrameType::CompactSymbol` (type 6) frame with 20-byte total
    /// overhead: 16-byte header (8-byte `object_id[..8]` prefix, no `body_len`)
    /// + `t`-byte whitened payload + full 4-byte IEEE CRC-32.
    pub fn encode_compact_symbol_bytes(
        object_id: [u8; 16],
        sbn: u8,
        esi: u32,
        body: &[u8],
        t: usize,
    ) -> Result<Vec<u8>, FrameError> {
        if !(MIN_T..=MAX_T).contains(&t) || !t.is_multiple_of(8) {
            return Err(FrameError::BadT {
                t,
                min: MIN_T,
                max: MAX_T,
            });
        }
        if body.len() != t {
            return Err(FrameError::BodyTooLong {
                body_len: body.len(),
                t,
            });
        }
        if sbn > MAX_SBN || esi > MAX_ESI {
            return Err(FrameError::ControlCoordinates { sbn, esi });
        }
        let mut out = Vec::with_capacity(Self::compact_wire_size(t));
        out.extend_from_slice(&MAGIC.to_be_bytes());
        out.push(WIRE_VERSION);
        out.push(FRAME_TYPE_COMPACT_SYMBOL);
        out.extend_from_slice(&object_id[..8]);
        out.push(sbn);
        out.extend_from_slice(&esi.to_be_bytes()[1..4]);
        debug_assert_eq!(out.len(), COMPACT_HEADER_SIZE);
        out.extend_from_slice(body);
        let short_id: [u8; 8] = object_id[..8].try_into().unwrap();
        whiten_compact_payload(short_id, sbn, esi, &mut out[COMPACT_HEADER_SIZE..]);
        let crc = crc32(&out);
        out.extend_from_slice(&crc.to_be_bytes());
        Ok(out)
    }

    /// Parse + validate a frame. All rejections are fail-closed errors; the
    /// caller treats them as "drop this QR payload".
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, FrameError> {
        let min_need = COMPACT_HEADER_SIZE + COMPACT_FOOTER_SIZE;
        if bytes.len() < min_need {
            return Err(FrameError::BufferTooShort {
                need: HEADER_SIZE + FOOTER_SIZE,
                have: bytes.len(),
            });
        }
        let magic = u16::from_be_bytes([bytes[0], bytes[1]]);
        if magic != MAGIC {
            return Err(FrameError::BadMagic {
                expected: MAGIC,
                got: magic,
            });
        }
        if bytes[2] != WIRE_VERSION {
            return Err(FrameError::BadVersion(bytes[2]));
        }
        let frame_type = Self::type_from_code(bytes[3])?;
        if frame_type == FrameType::CompactSymbol {
            let t = bytes.len() - min_need;
            if !(MIN_T..=MAX_T).contains(&t) || !t.is_multiple_of(8) {
                return Err(FrameError::BadT {
                    t,
                    min: MIN_T,
                    max: MAX_T,
                });
            }
            let sbn = bytes[12];
            let esi = u32::from_be_bytes([0, bytes[13], bytes[14], bytes[15]]);
            if sbn > MAX_SBN || esi > MAX_ESI {
                return Err(FrameError::ControlCoordinates { sbn, esi });
            }
            let expected_crc = u32::from_be_bytes([
                bytes[bytes.len() - 4],
                bytes[bytes.len() - 3],
                bytes[bytes.len() - 2],
                bytes[bytes.len() - 1],
            ]);
            let actual_crc = crc32(&bytes[..COMPACT_HEADER_SIZE + t]);
            if actual_crc != expected_crc {
                return Err(FrameError::CrcMismatch);
            }
            let mut object_id = [0u8; 16];
            object_id[..8].copy_from_slice(&bytes[4..12]);
            let short_id: [u8; 8] = bytes[4..12].try_into().unwrap();
            let mut body = bytes[COMPACT_HEADER_SIZE..COMPACT_HEADER_SIZE + t].to_vec();
            whiten_compact_payload(short_id, sbn, esi, &mut body);
            return Ok(Af2Frame {
                frame_type,
                object_id,
                sbn,
                esi,
                body,
                t,
            });
        }
        let need = HEADER_SIZE + FOOTER_SIZE;
        if bytes.len() < need {
            return Err(FrameError::BufferTooShort {
                need,
                have: bytes.len(),
            });
        }
        let mut object_id = [0u8; 16];
        object_id.copy_from_slice(&bytes[4..20]);
        let body_len = u16::from_be_bytes([bytes[20], bytes[21]]) as usize;
        let sbn = bytes[22];
        let esi = u32::from_be_bytes([0, bytes[23], bytes[24], bytes[25]]);
        let t = bytes.len() - need;
        if !(MIN_T..=MAX_T).contains(&t) || !t.is_multiple_of(8) {
            return Err(FrameError::BadT {
                t,
                min: MIN_T,
                max: MAX_T,
            });
        }
        if body_len > t {
            return Err(FrameError::BodyTooLong { body_len, t });
        }
        // Frame CRC covers header + the full payload area (incl. padding).
        let expected_crc = u32::from_be_bytes([
            bytes[bytes.len() - 4],
            bytes[bytes.len() - 3],
            bytes[bytes.len() - 2],
            bytes[bytes.len() - 1],
        ]);
        if crc32(&bytes[..HEADER_SIZE + t]) != expected_crc {
            return Err(FrameError::CrcMismatch);
        }
        let body = &bytes[HEADER_SIZE..HEADER_SIZE + body_len];
        match frame_type {
            FrameType::Symbol | FrameType::CompactSymbol | FrameType::InlineFec => {
                if body_len != t {
                    return Err(FrameError::BodyTooLong { body_len, t });
                }
                if sbn > MAX_SBN || esi > MAX_ESI {
                    return Err(FrameError::ControlCoordinates { sbn, esi });
                }
            }
            FrameType::Root
            | FrameType::ObjectMeta
            | FrameType::ControlBundle
            | FrameType::InlineSmall => {
                if sbn != 0 || esi != 0 {
                    return Err(FrameError::ControlCoordinates { sbn, esi });
                }
                // Padding beyond body_len must be all zero.
                if bytes[HEADER_SIZE + body_len..HEADER_SIZE + t].iter().any(|&b| b != 0) {
                    return Err(FrameError::NonZeroPadding);
                }
            }
        }
        Ok(Af2Frame {
            frame_type,
            object_id,
            sbn,
            esi,
            body: body.to_vec(),
            t,
        })
    }
}

/// Encode a `CONTROL_BUNDLE` (`AFB2`) payload containing 1..=3 control sub-records
/// (`kind`: `FRAME_TYPE_ROOT` or `FRAME_TYPE_OBJECT_META`).
pub fn encode_control_bundle(records: &[(u8, &[u8])]) -> Result<Vec<u8>, FrameError> {
    if records.is_empty() || records.len() > 3 {
        return Err(FrameError::BodyTooLong {
            body_len: records.len(),
            t: 3,
        });
    }
    let mut total = 8usize;
    for &(_, rec) in records {
        if rec.len() > u16::MAX as usize {
            return Err(FrameError::BodyTooLong {
                body_len: rec.len(),
                t: u16::MAX as usize,
            });
        }
        total = total.saturating_add(4 + rec.len());
    }
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(CONTROL_BUNDLE_MAGIC);
    out.push(CONTROL_BUNDLE_SCHEMA);
    out.push(records.len() as u8);
    out.extend_from_slice(&0u16.to_be_bytes());
    for &(kind, rec) in records {
        out.push(kind);
        out.push(0);
        out.extend_from_slice(&(rec.len() as u16).to_be_bytes());
        out.extend_from_slice(rec);
    }
    Ok(out)
}

/// Parse a `CONTROL_BUNDLE` (`AFB2`) payload into `(kind, record_slice)` entries.
pub fn parse_control_bundle(body: &[u8]) -> Option<Vec<(u8, &[u8])>> {
    if body.len() < 8 || &body[0..4] != CONTROL_BUNDLE_MAGIC {
        return None;
    }
    if body[4] != CONTROL_BUNDLE_SCHEMA || body[6] != 0 || body[7] != 0 {
        return None;
    }
    let count = body[5] as usize;
    if count == 0 || count > 3 {
        return None;
    }
    let mut pos = 8usize;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        if pos + 4 > body.len() {
            return None;
        }
        let kind = body[pos];
        if body[pos + 1] != 0 || (kind != FRAME_TYPE_ROOT && kind != FRAME_TYPE_OBJECT_META) {
            return None;
        }
        let len = u16::from_be_bytes([body[pos + 2], body[pos + 3]]) as usize;
        pos += 4;
        if len == 0 || pos.checked_add(len)? > body.len() {
            return None;
        }
        out.push((kind, &body[pos..pos + len]));
        pos += len;
    }
    if pos != body.len() {
        return None;
    }
    Some(out)
}

/// Parsed view of an `INLINE_SMALL` (`AFI2`) 1-frame transfer payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InlineSmallPayload<'a> {
    pub manifest_codec: u8,
    pub data_codec: u8,
    pub chunk_raw_size: u32,
    pub encoded_manifest: &'a [u8],
    pub encoded_data: &'a [u8],
}

/// Encode an `INLINE_SMALL` (`AFI2`) payload.
pub fn encode_inline_small(
    manifest_codec: u8,
    data_codec: u8,
    chunk_raw_size: u32,
    encoded_manifest: &[u8],
    encoded_data: &[u8],
) -> Option<Vec<u8>> {
    if encoded_manifest.is_empty()
        || encoded_data.is_empty()
        || encoded_manifest.len() > u16::MAX as usize
        || encoded_data.len() > u16::MAX as usize
    {
        return None;
    }
    let mut out = Vec::with_capacity(16 + encoded_manifest.len() + encoded_data.len());
    out.extend_from_slice(INLINE_SMALL_MAGIC);
    out.push(INLINE_SMALL_SCHEMA);
    out.push(manifest_codec);
    out.push(data_codec);
    out.push(0);
    out.extend_from_slice(&chunk_raw_size.to_be_bytes());
    out.extend_from_slice(&(encoded_manifest.len() as u16).to_be_bytes());
    out.extend_from_slice(&(encoded_data.len() as u16).to_be_bytes());
    out.extend_from_slice(encoded_manifest);
    out.extend_from_slice(encoded_data);
    Some(out)
}

/// Parse an `INLINE_SMALL` (`AFI2`) payload.
pub fn parse_inline_small(body: &[u8]) -> Option<InlineSmallPayload<'_>> {
    if body.len() < 16 || &body[0..4] != INLINE_SMALL_MAGIC {
        return None;
    }
    if body[4] != INLINE_SMALL_SCHEMA || body[7] != 0 {
        return None;
    }
    let manifest_codec = body[5];
    let data_codec = body[6];
    let chunk_raw_size = u32::from_be_bytes([body[8], body[9], body[10], body[11]]);
    let manifest_len = u16::from_be_bytes([body[12], body[13]]) as usize;
    let data_len = u16::from_be_bytes([body[14], body[15]]) as usize;
    if manifest_len == 0 || data_len == 0 || 16usize.checked_add(manifest_len)?.checked_add(data_len)? != body.len() {
        return None;
    }
    Some(InlineSmallPayload {
        manifest_codec,
        data_codec,
        chunk_raw_size,
        encoded_manifest: &body[16..16 + manifest_len],
        encoded_data: &body[16 + manifest_len..],
    })
}

/// Parsed view of an `INLINE_FEC` (`AFF2`, `frame_type = 7`) micro-stream symbol.
/// Carries a self-contained 16-byte header + `(T - 16)`-byte RaptorQ symbol
/// over `[encoded_manifest || encoded_data]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InlineFecPayload<'a> {
    pub manifest_codec: u8,
    pub data_codec: u8,
    pub chunk_raw_size: u32,
    pub manifest_len: u16,
    pub data_len: u16,
    pub symbol_data: &'a [u8],
}

pub fn encode_inline_fec_body(
    manifest_codec: u8,
    data_codec: u8,
    chunk_raw_size: u32,
    manifest_len: u16,
    data_len: u16,
    symbol_data: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(INLINE_FEC_HEADER_SIZE + symbol_data.len());
    out.extend_from_slice(INLINE_FEC_MAGIC);
    out.push(INLINE_FEC_SCHEMA);
    out.push(manifest_codec);
    out.push(data_codec);
    out.push(0);
    out.extend_from_slice(&chunk_raw_size.to_be_bytes());
    out.extend_from_slice(&manifest_len.to_be_bytes());
    out.extend_from_slice(&data_len.to_be_bytes());
    out.extend_from_slice(symbol_data);
    out
}

pub fn parse_inline_fec_body(body: &[u8]) -> Option<InlineFecPayload<'_>> {
    if body.len() <= INLINE_FEC_HEADER_SIZE || &body[0..4] != INLINE_FEC_MAGIC {
        return None;
    }
    if body[4] != INLINE_FEC_SCHEMA || body[7] != 0 {
        return None;
    }
    let manifest_codec = body[5];
    let data_codec = body[6];
    let chunk_raw_size = u32::from_be_bytes([body[8], body[9], body[10], body[11]]);
    let manifest_len = u16::from_be_bytes([body[12], body[13]]);
    let data_len = u16::from_be_bytes([body[14], body[15]]);
    if manifest_len == 0 || data_len == 0 {
        return None;
    }
    Some(InlineFecPayload {
        manifest_codec,
        data_codec,
        chunk_raw_size,
        manifest_len,
        data_len,
        symbol_data: &body[INLINE_FEC_HEADER_SIZE..],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc32_ieee_self_check() {
        // SPEC §3: every platform's CRC32 must be IEEE-802.3 polynomial;
        // "123456789" -> 0xCBF43926 is the canonical cross-implementation
        // check value. The Kotlin/C# golden tests assert header fields only,
        // so this Rust-side vector is the wire-level CRC anchor.
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    }

    fn frame(frame_type: FrameType, t: usize) -> Af2Frame {
        let mut body = vec![0u8; t];
        for (i, b) in body.iter_mut().enumerate() {
            *b = (i % 251) as u8;
        }
        Af2Frame {
            frame_type,
            object_id: [0xAB; 16],
            sbn: 0,
            esi: 0,
            body,
            t,
        }
    }

    #[test]
    fn round_trip_root() {
        let f = frame(FrameType::Root, 256);
        // Control frames may carry a short body.
        let f = Af2Frame { body: f.body[..112].to_vec(), ..f };
        let bytes = f.to_bytes().unwrap();
        let parsed = Af2Frame::from_bytes(&bytes).unwrap();
        assert_eq!(parsed, f);
    }

    #[test]
    fn round_trip_symbol_with_coordinates() {
        let mut f = frame(FrameType::Symbol, 1024);
        f.sbn = 7;
        f.esi = 0x00FF_FFFF; // max legal ESI
        let bytes = f.to_bytes().unwrap();
        let parsed = Af2Frame::from_bytes(&bytes).unwrap();
        assert_eq!(parsed.sbn, 7);
        assert_eq!(parsed.esi, 0x00FF_FFFF);
    }

    #[test]
    fn rejects_v1_magic_and_wrong_version() {
        let mut bytes = frame(FrameType::Root, 256).to_bytes().unwrap();
        bytes[0] = b'E';
        bytes[1] = b'T'; // v1 magic must be rejected (AF2 rejects ET frames)
        assert!(matches!(
            Af2Frame::from_bytes(&bytes),
            Err(FrameError::BadMagic { .. })
        ));
        let mut bytes = frame(FrameType::Root, 256).to_bytes().unwrap();
        bytes[2] = 3;
        assert!(matches!(
            Af2Frame::from_bytes(&bytes),
            Err(FrameError::BadVersion(3))
        ));
    }

    #[test]
    fn rejects_crc_and_padding_and_coordinate_violations() {
        let mut bytes = frame(FrameType::Root, 256).to_bytes().unwrap();
        let n = bytes.len();
        bytes[n - 1] ^= 0xFF;
        assert!(matches!(
            Af2Frame::from_bytes(&bytes),
            Err(FrameError::CrcMismatch)
        ));

        // Non-zero padding on a control frame: corrupt a padding byte and
        // fix the CRC so only the padding rule fails.
        let f = frame(FrameType::Root, 256);
        let mut short = Af2Frame { body: f.body[..112].to_vec(), ..f };
        short.body.truncate(64); // body_len 64 → bytes [HEADER+64..T) are padding
        let mut bytes = short.to_bytes().unwrap();
        bytes[HEADER_SIZE + 64] = 1; // non-zero padding
        let fixed = crc32(&bytes[..HEADER_SIZE + 256]);
        let n = bytes.len();
        bytes[n - 4..].copy_from_slice(&fixed.to_be_bytes());
        assert!(matches!(
            Af2Frame::from_bytes(&bytes),
            Err(FrameError::NonZeroPadding)
        ));

        // Control frame with non-zero sbn.
        let mut bad = frame(FrameType::Root, 256);
        bad.sbn = 1;
        assert!(matches!(
            bad.to_bytes(),
            Err(FrameError::ControlCoordinates { .. })
        ));
    }

    #[test]
    fn rejects_bad_t_and_unknown_type() {
        let f = frame(FrameType::Root, 256);
        let mut odd = f.clone();
        odd.t = 250; // not 8-aligned
        assert!(matches!(odd.to_bytes(), Err(FrameError::BadT { .. })));
        let mut huge = f;
        huge.t = 2408;
        assert!(matches!(huge.to_bytes(), Err(FrameError::BadT { .. })));

        let mut bytes = frame(FrameType::Root, 256).to_bytes().unwrap();
        bytes[3] = 9; // unknown type
        let fixed = crc32(&bytes[..HEADER_SIZE + 256]);
        let n = bytes.len();
        bytes[n - 4..].copy_from_slice(&fixed.to_be_bytes());
        assert!(matches!(
            Af2Frame::from_bytes(&bytes),
            Err(FrameError::UnknownType(9))
        ));
    }
}
