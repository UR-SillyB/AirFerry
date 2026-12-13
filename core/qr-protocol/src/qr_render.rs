//! QR matrix rendering.
//!
//! Encodes frame bytes into an Error-Correction-L QR matrix. The display
//! layer maps its row-major modules to pixels.
//!
//! The QR version is based on byte capacity so constant-length frames have a
//! stable on-screen size. The payload uses [`fast_qr`]'s automatic encoding
//! mode, and a fixed checkerboard mask allows reusing the matrix template and
//! placement across frames of the same version.

use crate::qr_plan::QrPlan;
use crate::{Error, Result};
use fast_qr::{datamasking::Mask, qr::QRBuilder, Version, ECL};
use std::ops::BitXorAssign;

/// Maximum payload (bytes) a Version-40 / L QR can carry in binary mode.
pub const QR_MAX_BYTES: usize = 2953;

/// Byte-mode data capacity (bytes) for QR Versions 1..=40 at EC level L
/// (ISO/IEC 18004 Table 7). Index `i` is the capacity of version `i+1`.
const QR_BYTE_CAPACITY_L: [usize; 40] = [
    17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458, 520, 586, 644, 718, 792, 858,
    929, 1003, 1091, 1171, 1273, 1367, 1465, 1528, 1628, 1732, 1840, 1952, 2068, 2188, 2303, 2431,
    2563, 2699, 2809, 2953,
];

/// `fast_qr::Version` is a C-like enum (`V01=0`..`V40=39`) whose `from_n(n)`
/// constructor is unavailable in release builds, so we keep a lookup table to convert a
/// 1-based version number (1..=40) into the enum without `unsafe` transmute.
pub(super) const VERSIONS: [Version; 40] = [
    Version::V01,
    Version::V02,
    Version::V03,
    Version::V04,
    Version::V05,
    Version::V06,
    Version::V07,
    Version::V08,
    Version::V09,
    Version::V10,
    Version::V11,
    Version::V12,
    Version::V13,
    Version::V14,
    Version::V15,
    Version::V16,
    Version::V17,
    Version::V18,
    Version::V19,
    Version::V20,
    Version::V21,
    Version::V22,
    Version::V23,
    Version::V24,
    Version::V25,
    Version::V26,
    Version::V27,
    Version::V28,
    Version::V29,
    Version::V30,
    Version::V31,
    Version::V32,
    Version::V33,
    Version::V34,
    Version::V35,
    Version::V36,
    Version::V37,
    Version::V38,
    Version::V39,
    Version::V40,
];

/// Fixed data mask used for all QR codes. Mask 0 (Checkerboard: `(row + col) % 2 == 0`)
/// is chosen for its even distribution. The vendored fast_qr skips the 8-mask
/// search loop when a mask is specified via `QRBuilder.mask()` — any valid mask
/// is decodable by ZXing (it reads the mask ID from format info and inverts).
pub(super) const FIXED_MASK: Mask = Mask::Checkerboard;

/// Smallest QR version (1..=40) whose byte-mode EC-L capacity holds `len`
/// bytes, or `None` if `len` exceeds Version 40's capacity ([`QR_MAX_BYTES`]).
pub fn min_version_for(len: usize) -> Option<u8> {
    QR_BYTE_CAPACITY_L
        .iter()
        .position(|&cap| cap >= len)
        .map(|i| (i + 1) as u8)
}

/// A rendered QR code: flat module grid (row-major) + side length.
#[derive(Debug, Clone)]
pub struct QrMatrix {
    /// `true` = dark module, `false` = light module. Row-major.
    pub modules: Vec<bool>,
    /// Modules per side (e.g. 177 for Version 40).
    pub size: usize,
}

impl QrMatrix {
    #[inline]
    pub fn get(&self, x: usize, y: usize) -> bool {
        self.modules[y * self.size + x]
    }
}

/// Encode `data` as an EC-L QR matrix sized using [`min_version_for`].
/// `data` must be at most [`QR_MAX_BYTES`] bytes.
pub fn encode(data: &[u8]) -> Result<QrMatrix> {
    let mut modules = Vec::new();
    let size = render(data, |size| {
        modules.resize(size * size, false);
        Ok(&mut modules)
    })?;
    Ok(QrMatrix { modules, size })
}

/// Encode `data` and write the resulting `size × size` modules (`0`/`1` bytes)
/// directly into `out[..size * size]`, returning `size`. Avoids allocating an
/// intermediate `Vec<bool>` and extra matrix pass on the per-frame render path.
pub fn encode_into(data: &[u8], out: &mut [u8]) -> Result<usize> {
    render(data, |size| {
        let have = out.len();
        out.get_mut(..size * size).ok_or(Error::BufferTooShort {
            need: size * size,
            have,
        })
    })
}

/// Encode `data` and append `[size: u32 LE][size*size bytes of 0/1 modules]`
/// directly onto `out`, returning `size`. Used by packed multi-QR batch APIs.
pub fn encode_append_packed(data: &[u8], out: &mut Vec<u8>) -> Result<usize> {
    render(data, |size| {
        let start = out.len();
        out.resize(start + 4 + size * size, 0);
        out[start..start + 4].copy_from_slice(&(size as u32).to_le_bytes());
        Ok(&mut out[start + 4..])
    })
}

// Select the QR version before accessing the destination, so a failed render
// leaves the output untouched and native/WASM callers can render in place.
fn render<'a, T: From<bool> + BitXorAssign + 'a>(
    data: &[u8],
    output: impl FnOnce(usize) -> Result<&'a mut [T]>,
) -> Result<usize> {
    let start_version = min_version_for(data.len()).ok_or(Error::BufferTooShort {
        need: QR_MAX_BYTES,
        have: data.len(),
    })?;
    let start = usize::from(start_version - 1);
    let mode = fast_qr::encode::best_encoding(data);
    if let Some(required) = Version::get(mode, ECL::L, data.len()) {
        let version = VERSIONS[start.max(required as usize)];
        if let Some(plan) = QrPlan::get(version) {
            let size = version.size();
            plan.render(data, mode, output(size)?);
            return Ok(size);
        }
    }

    let code = build_qr(data, start)?;
    let size = code.size;
    for (dst, module) in output(size)?.iter_mut().zip(&code.data[..size * size]) {
        *dst = T::from(module.value());
    }
    Ok(size)
}

#[cold]
fn build_qr(data: &[u8], start: usize) -> Result<fast_qr::QRCode> {
    for &version in &VERSIONS[start..] {
        if let Ok(code) = QRBuilder::new(data)
            .ecl(ECL::L)
            .version(version)
            .mask(FIXED_MASK)
            .build()
        {
            return Ok(code);
        }
    }
    Err(Error::BufferTooShort {
        need: QR_MAX_BYTES,
        have: data.len(),
    })
}

// ── Future work ──────────────────────────────────────────────────────────
//
// TODO: 多色码（Color QR）方案
//
// 当前每个 QR 都是黑/白二值，多码只能通过增加码的数量（2/4 个）来提升
// 吞吐。理论上有更高效的方案：
//
//   1. 用不同前景色区分同一帧的多个数据段（比如红+蓝 = 2 个独立码），
//      单帧内叠加更多数据而不缩小单个码的尺寸。ZXing-C++ 在
//      `TryInvert=true` 时会尝试反转颜色，但对彩色前景的处理尚不确定。
//
//   2. 用彩色静默区/背景作为低频信道携带额外的 metadata（如 session id、
//      帧序号），减少描述符帧的占比。
//
// 需要研究的问题：
//   - ZXing / zbar 对 RGB 前景色 QR 的解码能力
//   - 不同手机摄像头的色彩还原准确度（白平衡、伽马）
//   - 摩尔纹对彩色 QR 的影响是否大于二值 QR
//   - 编码端（WASM Canvas）的颜色渲染精度
//   - 接收端是否需要增加 `setTryRotate(false)` 以避免颜色通道混淆
//
// ── End future work ──────────────────────────────────────────────────────
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_frame_sized_payload() {
        // A 1088-byte frame fits in Version 23 (109×109) at EC-L — far sparser
        // than the old forced Version 40 (177×177).
        let data = vec![0u8; 1088];
        let m = encode(&data).unwrap();
        assert_eq!(m.size, 109);
        assert_eq!(m.modules.len(), 109 * 109);
    }

    #[test]
    fn encodes_all_sender_symbol_sizes() {
        // Every symbol size the sender exposes as a speed preset must render at
        // the expected minimal QR version/side. (AF2 wire frame adds 30 B overhead).
        // (symbol_size, expected_side)  — side = 21 + 4*(v-1)
        let cases = [
            (512, 81),   // V16
            (896, 101),  // V21 (926 B total, slimmed from v1's 960 B)
            (1008, 109), // V23
            (1024, 109), // V23
            (1400, 125), // V27
            (1432, 125), // V27
        ];
        for &(sym_size, expected_side) in &cases {
            let bytes = vec![0x42u8; sym_size + 30]; // AF2 wire frame total bytes
            let m = encode(&bytes).unwrap();
            assert_eq!(
                m.size,
                expected_side,
                "symbol_size={} frame ({} wire bytes) expected side {}, got {}",
                sym_size,
                bytes.len(),
                expected_side,
                m.size
            );
            assert_eq!(m.modules.len(), expected_side * expected_side);
        }
    }

    #[test]
    fn picks_minimal_version() {
        assert_eq!(min_version_for(1088), Some(23));
        assert_eq!(min_version_for(576), Some(16));
        assert_eq!(min_version_for(17), Some(1));
        assert_eq!(min_version_for(QR_MAX_BYTES), Some(40));
        assert_eq!(min_version_for(QR_MAX_BYTES + 1), None);
    }

    #[test]
    fn rejects_oversized_payload() {
        let data = vec![0u8; QR_MAX_BYTES + 1];
        assert!(encode(&data).is_err());
    }

    #[test]
    fn deterministic_encoding() {
        let data = vec![42u8; 500];
        let a = encode(&data).unwrap();
        let b = encode(&data).unwrap();
        assert_eq!(a.modules, b.modules);
    }

    #[test]
    fn cached_render_matches_fast_qr_across_versions_and_modes() {
        for (index, &version) in VERSIONS.iter().enumerate() {
            assert!(
                QrPlan::get(version).is_some(),
                "missing V{} plan",
                index + 1
            );
            let min = if index == 0 {
                0
            } else {
                QR_BYTE_CAPACITY_L[index - 1] + 1
            };
            let max = QR_BYTE_CAPACITY_L[index];
            for len in [min, max] {
                let mut data = frame_bytes(len);
                assert_render_matches_fast_qr(&data, version);

                // Exercise the numeric and alphanumeric modes with multiple
                // characters so residual groups and padding affect the matrix.
                for (i, byte) in data.iter_mut().enumerate() {
                    *byte = b'0' + (i % 10) as u8;
                }
                assert_render_matches_fast_qr(&data, version);
                for (i, byte) in data.iter_mut().enumerate() {
                    *byte = b"AZ-9: /+.$%*"[i % 12];
                }
                assert_render_matches_fast_qr(&data, version);
            }
        }

        for len in [1430, 1462] {
            assert_render_matches_fast_qr(&frame_bytes(len), Version::V27);
        }
    }

    #[test]
    fn render_errors_preserve_output() {
        let mut short = [0xFF; 125 * 125 - 1];
        let err = encode_into(&frame_bytes(1462), &mut short).unwrap_err();
        assert!(matches!(
            err,
            Error::BufferTooShort { need, have } if need == 125 * 125 && have == short.len()
        ));
        assert!(short.iter().all(|&byte| byte == 0xFF));

        let oversized = frame_bytes(QR_MAX_BYTES + 1);
        assert!(encode_into(&oversized, &mut short).is_err());
        assert!(short.iter().all(|&byte| byte == 0xFF));

        let mut packed = vec![0xFF];
        assert!(encode_append_packed(&oversized, &mut packed).is_err());
        assert_eq!(packed, [0xFF]);
    }

    fn frame_bytes(len: usize) -> Vec<u8> {
        let mut state = 123457u32;
        b"AF\x02"
            .iter()
            .copied()
            .chain(std::iter::from_fn(|| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                Some(state as u8)
            }))
            .take(len)
            .collect()
    }

    fn assert_render_matches_fast_qr(data: &[u8], expected_version: Version) {
        let reference = build_qr(data, min_version_for(data.len()).unwrap() as usize - 1).unwrap();
        let size = expected_version.size();
        assert_eq!(reference.size, size);
        let count = size * size;
        let expected: Vec<_> = reference.data[..count].iter().map(|m| m.value()).collect();

        let matrix = encode(data).unwrap();
        assert_eq!(matrix.size, size);
        assert_eq!(
            matrix.modules,
            expected,
            "{} bytes, {expected_version:?}",
            data.len()
        );

        let expected_bytes: Vec<_> = expected.into_iter().map(u8::from).collect();
        let mut into = vec![0xFF; count + 3];
        assert_eq!(encode_into(data, &mut into).unwrap(), size);
        assert_eq!(&into[..count], expected_bytes);
        assert_eq!(&into[count..], &[0xFF; 3]);

        let mut packed = vec![0xFF; 3];
        assert_eq!(encode_append_packed(data, &mut packed).unwrap(), size);
        assert_eq!(&packed[..3], &[0xFF; 3]);
        assert_eq!(&packed[3..7], &(size as u32).to_le_bytes());
        assert_eq!(&packed[7..], expected_bytes);
    }
}
