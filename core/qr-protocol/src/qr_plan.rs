//! Cached QR layout and Reed–Solomon encoding for AirFerry's EC-L fixed mask.

use fast_qr::{
    datamasking, default, encode, hardcode, polynomials, Mode, ModuleType, Version, ECL,
};
use std::{ops::BitXorAssign, sync::OnceLock};

use crate::qr_render::{FIXED_MASK, VERSIONS};

const MAX_BLOCKS: usize = 25; // Version 40 at EC-L
const MAX_ECC_CODEWORDS: usize = 30;
const REMAINDER_BYTES: usize = 32;
type RemainderTable = [[u64; REMAINDER_BYTES / 8]; 256];

// A fixed slot per standard version and per generator degree keeps memory
// bounded even if a caller sends many different payload lengths. With every
// slot populated, the tables, templates and indices total under 1.5 MiB.
static PLANS: [OnceLock<Option<QrPlan>>; VERSIONS.len()] =
    [const { OnceLock::new() }; VERSIONS.len()];
static REMAINDER_TABLES: [OnceLock<Box<RemainderTable>>; MAX_ECC_CODEWORDS + 1] =
    [const { OnceLock::new() }; MAX_ECC_CODEWORDS + 1];

pub(super) struct QrPlan {
    version: Version,
    template: Box<[bool]>,
    // Each group of eight entries is the destination of one interleaved
    // codeword, in descending bit order. Even V40 fits in u16 module indices.
    placement: Box<[u16]>,
    data_order: Box<[u16]>,
    block_ends: Box<[usize]>,
    remainder_table: &'static RemainderTable,
}

impl QrPlan {
    pub(super) fn get(version: Version) -> Option<&'static Self> {
        PLANS[version as usize]
            .get_or_init(|| Self::new(version))
            .as_ref()
    }

    fn new(version: Version) -> Option<Self> {
        let data_codewords = hardcode::data_codewords(version, ECL::L);
        let groups = hardcode::ecc_to_groups(ECL::L, version);
        let polynomial = hardcode::get_polynomial(version, ECL::L);
        let ecc_codewords = polynomial.len().checked_sub(1)?;

        let mut offset = 0;
        let mut block_ends = Vec::new();
        for (count, length) in groups {
            for _ in 0..count {
                offset += length;
                block_ends.push(offset);
            }
        }
        let total_codewords = version.max_bytes();
        if offset != data_codewords
            || block_ends.len() > MAX_BLOCKS
            || data_codewords + block_ends.len() * ecc_codewords != total_codewords
        {
            return None;
        }

        let mut data_order = Vec::with_capacity(data_codewords);
        for column in 0..groups[0].1.max(groups[1].1) {
            let mut start = 0;
            for &end in &block_ends {
                if start + column < end {
                    data_order.push((start + column) as u16);
                }
                start = end;
            }
        }

        let mut qr = default::create_matrix(version);
        default::create_matrix_format_info(&mut qr, ECL::L, FIXED_MASK);
        datamasking::mask(&mut qr, FIXED_MASK);
        let size = qr.size;
        let template = qr.data[..size * size].iter().map(|m| m.value()).collect();

        // Visit two columns at a time, starting at the lower right, and skip
        // timing-pattern column 6. The last few data modules are zero remainder
        // bits and already have their masked values in the template.
        let data_modules = total_codewords * 8 + version.missing_bits();
        let mut placement = Vec::with_capacity(data_modules);
        for (pair, right) in (0..6).chain(7..size).rev().step_by(2).enumerate() {
            for row in 0..size {
                let y = if pair % 2 == 0 { size - 1 - row } else { row };
                for x in [right, right - 1] {
                    let index = y * size + x;
                    if qr.data[index].module_type() == ModuleType::Data {
                        placement.push(index as u16);
                    }
                }
            }
        }
        if placement.len() != data_modules {
            return None;
        }
        placement.truncate(total_codewords * 8);

        // The QR generator polynomial is determined by its degree, so
        // versions with the same number of ECC codewords share a table.
        let remainder_table = REMAINDER_TABLES.get(ecc_codewords)?.get_or_init(|| {
            let mut table = Box::new([[0; REMAINDER_BYTES / 8]; 256]);
            for (byte, entry) in table.iter_mut().enumerate() {
                let remainder = polynomials::division(&[byte as u8], polynomial);
                for (i, &v) in remainder[255 - ecc_codewords..].iter().enumerate() {
                    entry[i / 8] |= u64::from(v) << (i % 8 * 8);
                }
            }
            table
        });

        Some(Self {
            version,
            template,
            placement: placement.into_boxed_slice(),
            data_order: data_order.into_boxed_slice(),
            block_ends: block_ends.into_boxed_slice(),
            remainder_table,
        })
    }

    pub(super) fn render<T: From<bool> + BitXorAssign>(
        &self,
        data: &[u8],
        mode: Mode,
        out: &mut [T],
    ) {
        let compact = encode::encode(data, ECL::L, mode, self.version);
        let codewords = compact.get_data();
        for (module, &masked_zero) in out.iter_mut().zip(&self.template) {
            *module = T::from(masked_zero);
        }

        let (placement, _) = self.placement.as_chunks::<8>();
        let (data_positions, ecc_positions) = placement.split_at(self.data_order.len());
        for (positions, &index) in data_positions.iter().zip(&self.data_order) {
            place_codeword(out, positions, codewords[index as usize]);
        }

        let mut ecc = [[0; REMAINDER_BYTES]; MAX_BLOCKS];
        let ecc = &mut ecc[..self.block_ends.len()];
        let mut start = 0;
        for (block, &end) in ecc.iter_mut().zip(&self.block_ends) {
            *block = self.block_remainder(&codewords[start..end]);
            start = end;
        }
        let block_count = ecc.len();
        for (column, positions) in ecc_positions.chunks_exact(block_count).enumerate() {
            for (positions, block) in positions.iter().zip(ecc.iter()) {
                place_codeword(out, positions, block[column]);
            }
        }
    }

    fn block_remainder(&self, codewords: &[u8]) -> [u8; REMAINDER_BYTES] {
        // Shift out one codeword and fold the leading byte into the rest of
        // the remainder using the precomputed single-codeword division.
        let [mut word0, mut word1, mut word2, mut word3] = [0u64; REMAINDER_BYTES / 8];
        for &byte in codewords {
            let entry = self.remainder_table[(byte ^ word0 as u8) as usize];
            word0 = ((word0 >> 8) | (word1 << 56)) ^ entry[0];
            word1 = ((word1 >> 8) | (word2 << 56)) ^ entry[1];
            word2 = ((word2 >> 8) | (word3 << 56)) ^ entry[2];
            word3 = (word3 >> 8) ^ entry[3];
        }
        let mut remainder = [0; REMAINDER_BYTES];
        for (chunk, word) in remainder
            .as_chunks_mut::<8>()
            .0
            .iter_mut()
            .zip([word0, word1, word2, word3])
        {
            *chunk = word.to_le_bytes();
        }
        remainder
    }
}

#[inline]
fn place_codeword<T: From<bool> + BitXorAssign>(out: &mut [T], positions: &[u16; 8], byte: u8) {
    for (&index, bit) in positions.iter().zip((0..8).rev()) {
        out[index as usize] ^= T::from(byte & (1 << bit) != 0);
    }
}
