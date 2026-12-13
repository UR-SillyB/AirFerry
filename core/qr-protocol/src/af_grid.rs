//! High-Speed Optical Grid (AFgrid v2 and dense v3) encoder.
//!
//! Designed as an optional drop-in replacement for standard QR on the sender
//! while keeping the exact same `side × side` binary module matrix interface
//! and carrying standard AF2 wire frames (`AF\x02...`). Receivers auto-detect
//! Standard QR and AF-Grid (v1, v2 and v3) with zero manual toggle.
//!
//! ## v2 upgrades over v1
//! - **Center `5×5` alignment pattern** for `N >= 105` so lens barrel / curved-
//!   screen warp can be corrected bilinearly inside `TryDecodeQuad`.
//! - **8-bit payload digest tag** in header byte 5 (`tag8`) for zero-decode
//!   frame change detection and faster header verification.
//! - **Variable RS(255, 255-P) parity** (`P = 16` default, `24`/`32` recovery)
//!   while keeping RS(16, 10) + CRC-16/CCITT dual-copy headers.

use crate::{Error, Result};

pub const AF_GRID_MAGIC: [u8; 2] = *b"AG";
pub const AF_GRID_VERSION_V1: u8 = 1;
pub const AF_GRID_VERSION: u8 = 2;
pub const AF_GRID_RS_PARITY: usize = 16; // RS(255, 239): corrects up to 8 byte errors / block
pub const AF_GRID_RS_PARITY_ROBUST: usize = 24;
pub const AF_GRID_RS_PARITY_HEAVY: usize = 32;
pub const AF_GRID_MAX_RS_PARITY: usize = 48;
pub const AF_GRID_RS_MAX_DATA: usize = 255 - AF_GRID_RS_PARITY; // 239
pub const AF_GRID_CENTER_MIN_SIDE: usize = 105;
pub const AF_GRID_HEADER_RAW_LEN: usize = 10;
pub const AF_GRID_HEADER_PARITY: usize = 6; // RS(16, 10): corrects up to 3 byte errors
pub const AF_GRID_HEADER_TOTAL: usize = AF_GRID_HEADER_RAW_LEN + AF_GRID_HEADER_PARITY; // 16
pub const AF_GRID_HEADER_COPIES: usize = 2;
pub const AF_GRID_MIN_SIDE: usize = 33;
pub const AF_GRID_MAX_SIDE: usize = 177;

/// Maximum AF2 frame length supported by a single `177×177` AF-Grid tile.
pub const AF_GRID_MAX_BYTES: usize = 3600;

// ── GF(256) arithmetic (primitive polynomial 0x11D, same as ISO 18004 QR) ──

const GF_POLY: u16 = 0x11D;

const fn build_gf_tables() -> ([u8; 512], [u8; 256]) {
    let mut exp = [0u8; 512];
    let mut log = [0u8; 256];
    let mut x: u16 = 1;
    let mut i = 0;
    while i < 255 {
        exp[i] = x as u8;
        exp[i + 255] = x as u8;
        log[x as usize] = i as u8;
        x <<= 1;
        if x & 0x100 != 0 {
            x ^= GF_POLY;
        }
        i += 1;
    }
    exp[510] = exp[0];
    exp[511] = exp[1];
    (exp, log)
}

const GF_TABLES: ([u8; 512], [u8; 256]) = build_gf_tables();

#[inline]
const fn gf_mul(a: u8, b: u8) -> u8 {
    if a == 0 || b == 0 {
        return 0;
    }
    let (exp, log) = &GF_TABLES;
    exp[log[a as usize] as usize + log[b as usize] as usize]
}

// Precompute the two generator polynomials and all feedback products once.
// The 16-byte RS remainder is one shift and one XOR per payload byte.
const fn feedback_table<const N: usize>() -> [u128; 256] {
    let mut gen = [0u8; 17];
    gen[0] = 1;
    let mut i = 0;
    while i < N {
        let mut j = i + 1;
        while j > 0 {
            gen[j] ^= gf_mul(gen[j - 1], GF_TABLES.0[i]);
            j -= 1;
        }
        i += 1;
    }
    let mut products = [0u128; 256];
    let mut byte = 0;
    while byte < 256 {
        let mut row = [0u8; 16];
        let mut j = 0;
        while j < N {
            row[j] = gf_mul(gen[j + 1], byte as u8);
            j += 1;
        }
        products[byte] = u128::from_be_bytes(row);
        byte += 1;
    }
    products
}

static HEADER_PRODUCTS: [u128; 256] = feedback_table::<AF_GRID_HEADER_PARITY>();
static PAYLOAD_PRODUCTS: [u128; 256] = feedback_table::<AF_GRID_RS_PARITY>();

fn rs_encode_parity(data: &[u8], products: &[u128; 256]) -> [u8; 16] {
    let mut rem = 0u128;
    for &byte in data {
        let feedback = byte ^ (rem >> 120) as u8;
        rem = (rem << 8) ^ products[feedback as usize];
    }
    rem.to_be_bytes()
}

fn crc16_ccitt(data: &[u8]) -> u16 {
    let mut crc: u16 = 0xFFFF;
    for &b in data {
        crc ^= u16::from(b) << 8;
        for _ in 0..8 {
            if crc & 0x8000 != 0 {
                crc = (crc << 1) ^ 0x1021;
            } else {
                crc <<= 1;
            }
        }
    }
    crc
}

fn rs_encode_parity_var(data: &[u8], nsym: usize) -> Vec<u8> {
    if nsym == AF_GRID_RS_PARITY {
        return rs_encode_parity(data, &PAYLOAD_PRODUCTS).to_vec();
    }
    let mut gen = vec![0u8; nsym + 1];
    gen[0] = 1;
    for (i, &alpha) in GF_TABLES.0.iter().enumerate().take(nsym) {
        for j in (1..=i + 1).rev() {
            gen[j] ^= gf_mul(gen[j - 1], alpha);
        }
    }
    let mut rem = vec![0u8; nsym];
    for &byte in data {
        let feedback = byte ^ rem[0];
        rem.copy_within(1..nsym, 0);
        rem[nsym - 1] = 0;
        if feedback != 0 {
            for j in 0..nsym {
                rem[j] ^= gf_mul(gen[j + 1], feedback);
            }
        }
    }
    rem
}

fn payload_tag8(data: &[u8]) -> u8 {
    let mut h: u32 = 0x811c_9dc5 ^ (data.len() as u32);
    for &b in data.iter().take(24) {
        h ^= u32::from(b);
        h = h.wrapping_mul(0x0100_0193);
    }
    for &b in data.iter().rev().take(8) {
        h ^= u32::from(b);
        h = h.wrapping_mul(0x0100_0193);
    }
    (h ^ (h >> 8) ^ (h >> 16) ^ (h >> 24)) as u8
}

#[inline]
pub fn has_center_alignment(n: usize) -> bool {
    n >= AF_GRID_CENTER_MIN_SIDE
}

#[inline]
pub fn is_function_module(n: usize, r: usize, c: usize) -> bool {
    let top = r < 8;
    let bottom = r >= n - 8;
    let left = c < 8;
    let right = c >= n - 8;
    if (top || bottom) && (left || right) {
        return true;
    }
    if r == 6 || r == n - 7 || c == 6 || c == n - 7 {
        return true;
    }
    if has_center_alignment(n) {
        let mid = n / 2;
        if r >= mid - 2 && r <= mid + 2 && c >= mid - 2 && c <= mid + 2 {
            return true;
        }
    }
    false
}

/// Exact number of payload+header bytes that fit inside an `n × n` AF-Grid v2.
#[inline]
pub const fn usable_bytes_for_side(n: usize) -> usize {
    if n < AF_GRID_MIN_SIDE {
        return 0;
    }
    let center = if n >= AF_GRID_CENTER_MIN_SIDE { 25 } else { 0 };
    let modules = n * n - 4 * n - 192 - center;
    modules / 8
}

/// Total wire codeword bytes (2× header + data + RS parity) for `payload_len`.
pub const fn encoded_bytes_for_payload(payload_len: usize) -> usize {
    encoded_bytes_for_payload_with_parity(payload_len, AF_GRID_RS_PARITY)
}

pub const fn encoded_bytes_for_payload_with_parity(
    payload_len: usize,
    rs_parity: usize,
) -> usize {
    let max_data = 255 - rs_parity;
    let blocks = if payload_len == 0 {
        1
    } else {
        payload_len.div_ceil(max_data)
    };
    AF_GRID_HEADER_TOTAL * AF_GRID_HEADER_COPIES + payload_len + blocks * rs_parity
}

/// Smallest odd grid side `N` (`33..=177`, step 2) that fits `payload_len` bytes.
pub fn min_side_for(payload_len: usize) -> Option<usize> {
    min_side_for_with_parity(payload_len, AF_GRID_RS_PARITY)
}

pub fn min_side_for_with_parity(payload_len: usize, rs_parity: usize) -> Option<usize> {
    if payload_len == 0 || payload_len > AF_GRID_MAX_BYTES || rs_parity == 0 || rs_parity > AF_GRID_MAX_RS_PARITY {
        return None;
    }
    let need = encoded_bytes_for_payload_with_parity(payload_len, rs_parity);
    let mut n = AF_GRID_MIN_SIDE;
    while n <= AF_GRID_MAX_SIDE {
        if usable_bytes_for_side(n) >= need {
            return Some(n);
        }
        n += 2;
    }
    None
}

fn build_header(
    data: &[u8],
    n: usize,
    rs_parity: usize,
    mask: Option<u8>,
) -> [u8; AF_GRID_HEADER_TOTAL] {
    let mut hdr_raw = [0u8; AF_GRID_HEADER_RAW_LEN];
    hdr_raw[0..2].copy_from_slice(&AF_GRID_MAGIC);
    hdr_raw[2] = if mask.is_some() { 3 } else { AF_GRID_VERSION };
    hdr_raw[3] = n as u8;
    hdr_raw[4] = rs_parity as u8;
    hdr_raw[5] = mask.unwrap_or_else(|| payload_tag8(data));
    hdr_raw[6..8].copy_from_slice(&(data.len() as u16).to_be_bytes());
    let hcrc = crc16_ccitt(&hdr_raw[0..8]);
    hdr_raw[8..10].copy_from_slice(&hcrc.to_be_bytes());
    let hdr_parity = rs_encode_parity(&hdr_raw, &HEADER_PRODUCTS);

    let mut hdr_full = [0u8; AF_GRID_HEADER_TOTAL];
    hdr_full[..AF_GRID_HEADER_RAW_LEN].copy_from_slice(&hdr_raw);
    hdr_full[AF_GRID_HEADER_RAW_LEN..].copy_from_slice(&hdr_parity[..AF_GRID_HEADER_PARITY]);

    hdr_full
}

fn build_codewords(data: &[u8], n: usize, rs_parity: usize) -> Vec<u8> {
    let hdr_full = build_header(data, n, rs_parity, None);
    let max_data = 255 - rs_parity;
    let num_blocks = data.len().div_ceil(max_data).max(1);
    let base = data.len() / num_blocks;
    let rem = data.len() % num_blocks;
    let total_cw = encoded_bytes_for_payload_with_parity(data.len(), rs_parity);
    let mut out = Vec::with_capacity(total_cw);
    for _ in 0..AF_GRID_HEADER_COPIES {
        out.extend_from_slice(&hdr_full);
    }
    let start = out.len();
    out.resize(total_cw, 0);
    let mut offset = 0;
    for b in 0..num_blocks {
        let len = base + usize::from(b < rem);
        let block = &data[offset..offset + len];
        for (j, &value) in block.iter().enumerate() {
            out[start + j * num_blocks + b] = value;
        }
        let parity = rs_encode_parity_var(block, rs_parity);
        for (j, &value) in parity.iter().enumerate() {
            out[start + data.len() + j * num_blocks + b] = value;
        }
        offset += len;
    }
    out
}

fn draw_finder_standard(out: &mut [u8], n: usize, r0: usize, c0: usize) {
    for dr in 0..7 {
        for dc in 0..7 {
            let ring = dr.min(dc).min(6 - dr).min(6 - dc);
            out[(r0 + dr) * n + (c0 + dc)] = u8::from(ring != 1);
        }
    }
}

fn draw_finder_br_hollow(out: &mut [u8], n: usize, r0: usize, c0: usize) {
    // 7×7 black outer ring + 5×5 white interior + 1×1 center black dot (1:2:1:2:1).
    for dr in 0..7 {
        for dc in 0..7 {
            let dark = dr == 0 || dr == 6 || dc == 0 || dc == 6 || (dr == 3 && dc == 3);
            out[(r0 + dr) * n + (c0 + dc)] = u8::from(dark);
        }
    }
}

fn draw_alignment(out: &mut [u8], n: usize, row: usize, col: usize) {
    for dr in 0..5 {
        for dc in 0..5 {
            let dark = dr == 0 || dr == 4 || dc == 0 || dc == 4 || (dr == 2 && dc == 2);
            out[(row - 2 + dr) * n + (col - 2 + dc)] = u8::from(dark);
        }
    }
}

fn render_grid(data: &[u8], out: &mut [u8], n: usize, rs_parity: usize, v3: bool) {
    out[..n * n].fill(0);

    // 4 corner 7×7 fiducials (their 1-module separators at index 7 / n-8 remain 0)
    draw_finder_standard(out, n, 0, 0);
    draw_finder_standard(out, n, 0, n - 7);
    draw_finder_standard(out, n, n - 7, 0);
    draw_finder_br_hollow(out, n, n - 7, n - 7);

    // 4 perimeter timing tracks
    for i in 8..(n - 8) {
        out[6 * n + i] = u8::from(((6 + i) & 1) == 0);
        out[(n - 7) * n + i] = u8::from((((n - 7) + i) & 1) == 0);
        out[i * n + 6] = u8::from(((i + 6) & 1) == 0);
        out[i * n + (n - 7)] = u8::from(((i + (n - 7)) & 1) == 0);
    }

    if v3 {
        for row in V3_NODES {
            for col in V3_NODES {
                draw_alignment(out, n, row, col);
            }
        }
    } else if has_center_alignment(n) {
        draw_alignment(out, n, n / 2, n / 2);
    }

    // Write codewords into non-function modules with checkerboard mask
    let codewords = build_codewords(data, n, rs_parity);
    let total_bits = codewords.len() * 8;
    let mut bit_idx = 0usize;
    for r in 0..n {
        let row_off = r * n;
        for c in 0..n {
            if is_function_module(n, r, c) || (v3 && v3_axis(r) && v3_axis(c)) {
                continue;
            }
            let bit = if bit_idx < total_bits {
                (codewords[bit_idx >> 3] >> (7 - (bit_idx & 7))) & 1
            } else {
                0
            };
            bit_idx += 1;
            let mask = u8::from(((r + c) & 1) == 0);
            out[row_off + c] = bit ^ mask;
        }
    }
}

// Experimental carrier for dense 2400 B screens. The two header copies
// always use v2's checkerboard so the decoder can discover the mask first.
const V3_SIDE: usize = 151;
const V3_NODES: [usize; 5] = [11, 43, 75, 107, 139];

fn v3_axis(x: usize) -> bool {
    (9..=13).contains(&(x % 32))
}

fn mask_delta(id: u8, r: usize, c: usize) -> u8 {
    (match id {
        1 => r / 2 + c / 3,
        2 => r / 3 + c / 2,
        3 => (r + c) / 3,
        _ => 0,
    } & 1) as u8
}

// Sample one 2×2 window in sixteen. Penalize solid blocks and fine
// checkerboards (low contrast after blur) without four full renders.
fn best_mask(grid: &[u8]) -> u8 {
    let n = V3_SIDE;
    let mut costs = [0u32; 4];
    for r in (9..n - 9).step_by(4) {
        for c in (9..n - 9).step_by(4) {
            if (v3_axis(r) || v3_axis(r + 1)) && (v3_axis(c) || v3_axis(c + 1)) {
                continue;
            }
            for (id, cost) in costs.iter_mut().enumerate() {
                let bit = |y: usize, x: usize| grid[y * n + x] ^ mask_delta(id as u8, y, x);
                let a = bit(r, c);
                let b = bit(r, c + 1);
                if a == bit(r + 1, c + 1) && b == bit(r + 1, c) {
                    *cost += if a == b { 2 } else { 3 };
                }
            }
        }
    }
    (0..4).min_by_key(|&i| costs[i]).unwrap_or(0) as u8
}

/// Encode a dense optical v3 tile. AF2 bytes are unchanged. The fixed
/// 151-module matrix reserves 25 alignment targets including the centre.
pub fn encode_v3_into(data: &[u8], out: &mut [u8]) -> Result<usize> {
    let n = V3_SIDE;
    let capacity = usable_bytes_for_side(n) - (25 - 1) * 25 / 8;
    if data.is_empty() || data.len() > capacity {
        return Err(Error::BufferTooShort { need: data.len().max(1), have: data.len().min(capacity) });
    }
    let need = encoded_bytes_for_payload(data.len());
    if need > capacity {
        return Err(Error::BufferTooShort { need, have: capacity });
    }
    if out.len() < n * n {
        return Err(Error::BufferTooShort { need: n * n, have: out.len() });
    }
    render_grid(data, out, n, AF_GRID_RS_PARITY, true);
    let mask = best_mask(out);
    let header = build_header(data, n, AF_GRID_RS_PARITY, Some(mask));
    let mut bit = 0;
    for r in 0..n {
        for c in 0..n {
            if is_function_module(n, r, c) || (v3_axis(r) && v3_axis(c)) {
                continue;
            }
            let cell = &mut out[r * n + c];
            if bit < AF_GRID_HEADER_TOTAL * AF_GRID_HEADER_COPIES * 8 {
                let byte = header[(bit / 8) % AF_GRID_HEADER_TOTAL];
                *cell = ((byte >> (7 - bit % 8)) & 1) ^ u8::from((r + c) & 1 == 0);
            } else {
                *cell ^= mask_delta(mask, r, c);
            }
            bit += 1;
        }
    }
    Ok(n)
}

/// Encode `data` as an `AF-Grid` binary module matrix (`0`/`1`) directly into
/// `out[..n*n]`, returning `n`.
pub fn encode_into(data: &[u8], out: &mut [u8]) -> Result<usize> {
    encode_with_parity_into(data, out, AF_GRID_RS_PARITY)
}

/// Encode `data` with configurable RS parity (`16` default, `24` robust, `32` heavy).
pub fn encode_with_parity_into(data: &[u8], out: &mut [u8], rs_parity: usize) -> Result<usize> {
    let n = min_side_for_with_parity(data.len(), rs_parity).ok_or(Error::BufferTooShort {
        need: AF_GRID_MAX_BYTES,
        have: data.len(),
    })?;
    if out.len() < n * n {
        return Err(Error::BufferTooShort {
            need: n * n,
            have: out.len(),
        });
    }
    render_grid(data, out, n, rs_parity, false);
    Ok(n)
}

/// Encode `data` and append `[side: u32 LE][side*side bytes of 0/1 modules]`
/// directly onto `out`, matching [`crate::qr_render::encode_append_packed`].
pub fn encode_append_packed(data: &[u8], out: &mut Vec<u8>) -> Result<usize> {
    encode_append_packed_with_parity(data, out, AF_GRID_RS_PARITY)
}

pub fn encode_append_packed_with_parity(
    data: &[u8],
    out: &mut Vec<u8>,
    rs_parity: usize,
) -> Result<usize> {
    let n = min_side_for_with_parity(data.len(), rs_parity).ok_or(Error::BufferTooShort {
        need: AF_GRID_MAX_BYTES,
        have: data.len(),
    })?;
    let start = out.len();
    out.resize(start + 4 + n * n, 0);
    out[start..start + 4].copy_from_slice(&(n as u32).to_le_bytes());
    render_grid(data, &mut out[start + 4..], n, rs_parity, false);
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dense_grid_capacity_and_protected_nodes() {
        let n = V3_SIDE;
        let mut grid = vec![0; n * n];
        let data = vec![0x42; 2414];
        assert_eq!(encode_v3_into(&data, &mut grid).unwrap(), n);
        for y in V3_NODES {
            for x in V3_NODES {
                for r in y - 2..=y + 2 {
                    for c in x - 2..=x + 2 {
                        assert_eq!(grid[r * n + c], u8::from(r.abs_diff(y).max(c.abs_diff(x)) != 1));
                    }
                }
            }
        }
        let before = grid.clone();
        assert!(encode_v3_into(&[0; 2465], &mut grid).is_err());
        assert!(encode_v3_into(&data, &mut grid[..n * n - 1]).is_err());
        assert_eq!(grid, before);
    }

    #[test]
    fn capacity_beats_standard_qr_at_same_grid_size() {
        // V27 QR is 125×125 and holds 1465 bytes max (T=1448 compact).
        // AF-Grid 125×125 with RS(255,239) holds 1702 bytes (T=1688 compact) — +16.6% more!
        assert_eq!(min_side_for(1702), Some(125));
        // V32 QR is 145×145 and holds 1952 bytes max (T=1936 compact).
        // AF-Grid 145×145 with RS(255,239) holds 2334 bytes (T=2320 compact) — +19.8% more!
        assert_eq!(min_side_for(2334), Some(145));
        // Default compact V27 payload (1462 B) fits in a smaller 117×117 AF-Grid.
        assert_eq!(min_side_for(1462), Some(117));
    }

    #[test]
    fn encodes_deterministic_grid_with_valid_finders_and_header() {
        let payload: Vec<u8> = (0..1462).map(|i| (i * 37 + 11) as u8).collect();
        let mut buf = vec![0u8; 177 * 177];
        let n = encode_into(&payload, &mut buf).unwrap();
        assert_eq!(n, 117);

        // Verify TL finder center 3x3 is dark, ring 1 is light, outer ring is dark.
        assert_eq!(buf[0], 1);
        assert_eq!(buf[n + 1], 0);
        assert_eq!(buf[3 * n + 3], 1);

        // Verify BR hollow-dot finder: outer ring dark, (1,1) light, (2,2) light, center (3,3) dark.
        let r0 = n - 7;
        let c0 = n - 7;
        assert_eq!(buf[r0 * n + c0], 1);
        assert_eq!(buf[(r0 + 1) * n + (c0 + 1)], 0);
        assert_eq!(buf[(r0 + 2) * n + (c0 + 2)], 0);
        assert_eq!(buf[(r0 + 3) * n + (c0 + 3)], 1);

        // Verify packed helper matches encode_into
        let mut packed = Vec::new();
        let n2 = encode_append_packed(&payload, &mut packed).unwrap();
        assert_eq!(n2, n);
        assert_eq!(u32::from_le_bytes(packed[..4].try_into().unwrap()) as usize, n);
        assert_eq!(&packed[4..], &buf[..n * n]);
    }
}
