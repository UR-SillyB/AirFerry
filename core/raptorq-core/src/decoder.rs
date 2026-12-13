use crate::{ObjectMeta, Result, Symbol, SymbolId};
use raptorq::{EncodingPacket, PayloadId, SourceBlockDecoder};
use std::borrow::Cow;
use std::collections::HashSet;

/// Per-source-block reconstruction state.
enum BlockState {
    Receiving {
        // Before K equations, keep the original owned packets. The upstream
        // solver cannot return a result yet and would hide this state.
        pending: Vec<EncodingPacket>,
        decoder: Option<Box<SourceBlockDecoder>>,
        /// Mirror the upstream ESI set to distinguish novel equations from repeats.
        seen_esi: HashSet<u32>,
    },
    Decoded(Vec<u8>),
}

/// RaptorQ decoder for a single object.
///
/// Accepts symbols in any order via [`Decoder::add_symbol`]; once a source
/// block has collected enough independent symbols it is decoded lazily. Use
/// [`Decoder::block_progress`] to query how many distinct symbols a block has
/// received, and [`Decoder::try_decode`] / [`Decoder::is_complete`] /
/// [`Decoder::assemble`] to obtain the result.
pub struct Decoder {
    meta: ObjectMeta,
    blocks: Vec<BlockState>,
}

impl Decoder {
    /// Bound hostile/non-decodable repair streams. A conforming RaptorQ object
    /// normally finishes at K plus only a handful of repair symbols; 25% or 64
    /// symbols (whichever is larger) leaves generous channel overhead while
    /// preventing the 24-bit ESI space from becoming a memory/CPU budget.
    fn symbol_budget(k: u32) -> u32 {
        k.saturating_add((k / 4).max(64))
    }

    /// Estimate the retained memory to reserve for an object with validated metadata.
    /// Charge the full accepted payload and an allowance per symbol for both ESI
    /// sets, packet storage and allocation overhead. Reconstructed blocks replace
    /// their packet state. Temporary RaptorQ solver and output buffers are separate.
    pub fn estimated_retained_bytes(meta: &ObjectMeta) -> u64 {
        const PER_SYMBOL_OVERHEAD: u64 = 128;
        let bytes_per_symbol = u64::from(meta.symbol_size) + PER_SYMBOL_OVERHEAD;
        // The sender also uses this estimate for playlist selection. Fixed
        // conservative allowances keep native and wasm32 schedules identical.
        const BLOCK_BYTES: u64 = 512;
        const DECODER_BYTES: u64 = 256;
        debug_assert!(
            size_of::<BlockState>() + size_of::<crate::SourceBlockMeta>() <= BLOCK_BYTES as usize
        );
        debug_assert!(size_of::<Self>() <= DECODER_BYTES as usize);
        DECODER_BYTES
            + meta
                .blocks
                .iter()
                .map(|block| {
                    BLOCK_BYTES
                        + u64::from(Self::symbol_budget(block.num_source_symbols))
                            * bytes_per_symbol
                })
                .sum::<u64>()
    }

    /// Create a decoder from object metadata (typically received out-of-band
    /// via the first QR frame's header, or reconstructed from a resume file).
    pub fn new(meta: ObjectMeta) -> Result<Self> {
        meta.validate().map_err(crate::Error::InvalidObjectMeta)?;
        let blocks = meta
            .blocks
            .iter()
            .map(|_| BlockState::Receiving {
                pending: Vec::new(),
                decoder: None,
                seen_esi: HashSet::new(),
            })
            .collect();
        Ok(Self { meta, blocks })
    }

    #[inline]
    pub fn meta(&self) -> &ObjectMeta {
        &self.meta
    }

    /// Read-only access to equations still owned by the pre-solver buffer.
    fn pending(&self, block: usize) -> Option<&[EncodingPacket]> {
        match self.blocks.get(block)? {
            BlockState::Receiving { decoder: None, pending, .. } => Some(pending),
            _ => None,
        }
    }

    pub fn pending_len(&self, block: usize) -> Option<usize> {
        Some(self.pending(block)?.len())
    }

    pub fn last_pending(&self, block: usize) -> Option<&EncodingPacket> {
        self.pending(block)?.last()
    }

    /// Collect replayable pending packets across all source blocks when every
    /// incomplete block is still below K (before the solver owns equations).
    /// Returns `None` if any block already handed equations to its solver, if
    /// any block is already decoded (partial decode), or if no packets exist.
    pub fn pending_packets(&self) -> Option<Vec<&EncodingPacket>> {
        let mut out = Vec::new();
        for block in &self.blocks {
            match block {
                BlockState::Receiving {
                    pending,
                    decoder: None,
                    ..
                } => out.extend(pending.iter()),
                _ => return None,
            }
        }
        (!out.is_empty()).then_some(out)
    }

    /// Number of distinct symbols received so far for block `sbn`.
    ///
    /// Note: the underlying decoder counts *unique* ESI, which is exactly what
    /// we want for de-duplication / progress reporting.
    pub fn block_progress(&self, sbn: u32) -> Option<u32> {
        // raptorq does not expose received_source_symbols publicly; the precise
        // received-symbol count is tracked at the transfer-engine layer. Here
        // we report K once the block is decoded, else None.
        let b = self.blocks.get(sbn as usize)?;
        let k = self.meta.blocks[sbn as usize].num_source_symbols;
        if matches!(b, BlockState::Decoded(_)) {
            Some(k)
        } else {
            None
        }
    }

    /// Feed a symbol (source or repair, any order, duplicates allowed).
    ///
    /// Returns `Ok(true)` if this symbol caused the whole object to become
    /// decodable, `Ok(false)` otherwise.
    pub fn add_symbol(&mut self, symbol: &Symbol) -> Result<bool> {
        self.add_symbol_with_novelty(symbol)
            .map(|(complete, _novel)| complete)
    }

    /// Feed a symbol and also report whether it contributed a previously
    /// unseen ESI to an unfinished source block. The second result is false for
    /// duplicates, malformed symbols, and symbols targeting an already-decoded
    /// block; those frames must not inflate progress or throughput counters.
    pub fn add_symbol_with_novelty(&mut self, symbol: &Symbol) -> Result<(bool, bool)> {
        self.add_payload(symbol.id, Cow::Borrowed(&symbol.data))
    }

    /// Consume a wire payload directly. No additional symbol buffer is needed.
    pub fn add_owned_symbol(&mut self, symbol: Symbol) -> Result<(bool, bool)> {
        self.add_payload(symbol.id, Cow::Owned(symbol.data))
    }

    fn add_payload(&mut self, id: SymbolId, data: Cow<'_, [u8]>) -> Result<(bool, bool)> {
        let sbn = id.sbn as usize;
        if sbn >= self.blocks.len() {
            // Same class as the out-of-range ESI / wrong-symbol-size drops
            // below: a hostile or corrupt coordinate, not an unusable decoder.
            // Returning Err here cost the caller its whole chunk decoder (the
            // AF2 receiver drops the slot on Err), so one crafted frame
            // carrying a valid object_id and a bogus SBN could destroy an
            // in-progress chunk repeatedly and stall the transfer for good.
            return Ok((self.is_complete(), false));
        }
        // Defensive: drop hostile symbol coordinates that would panic raptorq.
        // `PayloadId::new` asserts ESI < 2^24, and sub-block unpacking slices
        // `symbol_size` bytes out of the payload — a short/oversized payload is
        // an out-of-range slice. A fountain code just needs other symbols, so
        // silently ignoring a malformed one is safe. This guards both the live
        // path and the cache-replay path (which also calls add_symbol).
        if id.esi >= (1 << 24) || data.len() != self.meta.symbol_size as usize {
            return Ok((self.is_complete(), false));
        }
        let block = &mut self.blocks[sbn];
        let BlockState::Receiving {
            decoder,
            pending,
            seen_esi,
        } = block
        else {
            return Ok((self.is_complete(), false));
        };
        let k = self.meta.blocks[sbn].num_source_symbols;
        let limit = Self::symbol_budget(k);
        if seen_esi.len() >= limit as usize {
            if seen_esi.contains(&id.esi) {
                return Ok((self.is_complete(), false));
            }
            return Err(crate::Error::SymbolBudgetExceeded { sbn: id.sbn, limit });
        }
        if !seen_esi.insert(id.esi) {
            return Ok((self.is_complete(), false));
        }
        let pkt = EncodingPacket::new(PayloadId::new(id.sbn as u8, id.esi), data.into_owned());
        let result = if let Some(solver) = decoder {
            solver.decode(std::iter::once(pkt))
        } else {
            pending.push(pkt);
            if pending.len() < k as usize {
                return Ok((false, true));
            }
            let oti = self.meta.oti();
            let packets = std::mem::take(pending);
            // K distinct systematic ESIs form a permutation. Only a single
            // sub-block has the same byte layout as the source symbols.
            if oti.sub_blocks() == 1
                && packets
                    .iter()
                    .all(|p| p.payload_id().encoding_symbol_id() < k)
            {
                let t = self.meta.symbol_size as usize;
                let mut out = vec![0; packets.len() * t];
                for p in packets {
                    let start = p.payload_id().encoding_symbol_id() as usize * t;
                    out[start..start + t].copy_from_slice(p.data());
                }
                Some(out)
            } else {
                let mut solver = Box::new(SourceBlockDecoder::new(
                    id.sbn as u8,
                    &oti,
                    self.meta.blocks[sbn].block_length,
                ));
                let result = solver.decode(packets);
                if result.is_none() {
                    *decoder = Some(solver);
                }
                result
            }
        };
        if let Some(result) = result {
            // Keep only the recovered bytes while other blocks/chunks continue.
            *block = BlockState::Decoded(result);
        }
        Ok((self.is_complete(), true))
    }

    /// True once every source block has been reconstructed.
    pub fn is_complete(&self) -> bool {
        self.blocks
            .iter()
            .all(|b| matches!(b, BlockState::Decoded(_)))
    }

    /// Number of source blocks fully reconstructed.
    pub fn decoded_block_count(&self) -> usize {
        self.blocks
            .iter()
            .filter(|b| matches!(b, BlockState::Decoded(_)))
            .count()
    }

    /// Reassemble the original object. Returns `None` until complete.
    pub fn assemble(&self) -> Option<Vec<u8>> {
        if !self.is_complete() {
            return None;
        }
        let mut out = Vec::with_capacity(self.meta.transfer_length as usize);
        for b in &self.blocks {
            if let BlockState::Decoded(bytes) = b {
                let remaining = self.meta.transfer_length as usize - out.len();
                out.extend_from_slice(&bytes[..remaining.min(bytes.len())]);
            }
        }
        Some(out)
    }

    /// Take the recovered single block directly, including for a padded tail.
    pub fn into_bytes(mut self) -> Option<Vec<u8>> {
        if self.blocks.len() != 1 {
            return self.assemble();
        }
        match self.blocks.pop()? {
            BlockState::Decoded(mut bytes) => {
                bytes.truncate(self.meta.transfer_length as usize);
                Some(bytes)
            }
            BlockState::Receiving { .. } => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Config, Encoder};

    fn random_data(n: usize) -> Vec<u8> {
        (0..n)
            .map(|i| ((i * 1103515245 + 12345) & 0xff) as u8)
            .collect()
    }

    fn encode_decode(
        data: &[u8],
        drop_pct: u32,
        duplicate: bool,
        shuffle: bool,
    ) -> Option<Vec<u8>> {
        let enc = Encoder::new(data, Config::default()).unwrap();
        let meta = enc.meta().clone();

        // Collect all source symbols from every block + ~50% repair overhead.
        let mut syms: Vec<Symbol> = Vec::new();
        for sbn in 0..enc.num_blocks() as u32 {
            let k = meta.blocks[sbn as usize].num_source_symbols;
            syms.extend(enc.source_symbols(sbn).unwrap());
            syms.extend(enc.repair_symbols(sbn, 0, k / 2 + 1).unwrap());
            let _ = k;
        }

        if duplicate {
            let extra: Vec<Symbol> = syms.iter().take(5).cloned().collect();
            syms.extend(extra);
        }
        if shuffle {
            // Simple deterministic shuffle.
            let n = syms.len();
            for i in (1..n).rev() {
                let j = (i.wrapping_mul(2654435761)) % (i + 1);
                syms.swap(i, j);
            }
        }
        if drop_pct > 0 {
            // Deterministic drop: keep symbols whose (index % 100) >= drop_pct.
            syms = syms
                .into_iter()
                .enumerate()
                .filter(|(i, _)| (*i as u32 % 100) >= drop_pct)
                .map(|(_, s)| s)
                .collect();
        }

        let mut dec = Decoder::new(meta).unwrap();
        for s in &syms {
            dec.add_symbol(s).unwrap();
        }
        dec.assemble()
    }

    #[test]
    fn pending_log_survives_duplicates_and_reversed_padded_sources() {
        let data = random_data(30_001);
        let enc = Encoder::new(&data, Config::default()).unwrap();
        let mut dec = Decoder::new(enc.meta().clone()).unwrap();
        assert!(dec.pending_packets().is_none());
        let mut sources = enc.source_symbols(0).unwrap();
        let last = sources.remove(0);
        for s in sources.iter().rev() {
            assert_eq!(dec.add_symbol_with_novelty(s).unwrap(), (false, true));
            assert_eq!(dec.add_symbol_with_novelty(s).unwrap(), (false, false));
        }
        let pending = dec.pending_packets().unwrap();
        assert_eq!(pending.len(), sources.len());
        assert_eq!(pending[0].data(), sources.last().unwrap().data);
        assert_eq!(dec.add_owned_symbol(last).unwrap(), (true, true));
        assert!(dec.pending_packets().is_none());
        assert_eq!(dec.into_bytes().unwrap(), data);
    }

    #[test]
    fn decodes_lossless() {
        let data = random_data(70_000);
        let got = encode_decode(&data, 0, false, false).unwrap();
        assert_eq!(got, data);
    }

    #[test]
    fn decodes_with_duplicates_and_shuffle() {
        let data = random_data(35_000);
        let got = encode_decode(&data, 0, true, true).unwrap();
        assert_eq!(got, data);
    }

    #[test]
    fn reports_duplicate_esi_without_progress() {
        let data = random_data(8_000);
        let enc = Encoder::new(&data, Config::default()).unwrap();
        let symbol = enc.source_symbols(0).unwrap().remove(0);
        let mut dec = Decoder::new(enc.meta().clone()).unwrap();
        let (_complete, novel) = dec.add_symbol_with_novelty(&symbol).unwrap();
        assert!(novel);
        let (_complete, novel) = dec.add_symbol_with_novelty(&symbol).unwrap();
        assert!(!novel, "same (sbn, esi) must not inflate progress");
    }

    #[test]
    fn rejects_unbounded_unique_repair_stream() {
        let data = random_data(4_096);
        let enc = Encoder::new(&data, Config::default()).unwrap();
        let meta = enc.meta().clone();
        let k = meta.blocks[0].num_source_symbols;
        let limit = Decoder::symbol_budget(k);
        let mut dec = Decoder::new(meta).unwrap();
        // Seed only the wrapper's hostile-input ledger: this models an upstream
        // decoder that has retained the maximum allowed non-decodable equations
        // without relying on a particular RaptorQ rank outcome in the test.
        let BlockState::Receiving { seen_esi, .. } = &mut dec.blocks[0] else {
            panic!("fresh block must be receiving");
        };
        seen_esi.extend(0..limit);
        let extra = Symbol::new(0, k + limit, vec![0; 1024]);
        assert!(matches!(
            dec.add_symbol_with_novelty(&extra),
            Err(crate::Error::SymbolBudgetExceeded { .. })
        ));
    }

    #[test]
    fn decodes_with_some_drops() {
        // With 50% repair overhead the codec should still recover a modest
        // number of dropped source symbols.
        let data = random_data(35_000);
        let got = encode_decode(&data, 20, true, true).expect("should recover at 20% drop");
        assert_eq!(got, data);
    }

    #[test]
    fn out_of_range_sbn_is_dropped_without_killing_the_decoder() {
        // The AF2 receiver drops its whole chunk-decoder slot when this call
        // returns Err, so a hostile SBN must be ignored like any other
        // malformed coordinate — otherwise one crafted frame stalls the chunk
        // permanently. Accumulated symbols must survive it.
        let data = random_data(4_096);
        let enc = Encoder::new(&data, Config::default()).unwrap();
        let good = enc.source_symbols(0).unwrap().remove(0);
        let mut dec = Decoder::new(enc.meta().clone()).unwrap();
        let (_complete, novel) = dec.add_symbol_with_novelty(&good).unwrap();
        assert!(novel);

        let blocks = dec.blocks.len() as u32;
        let hostile = Symbol::new(blocks + 7, 0, vec![0; dec.meta.symbol_size as usize]);
        let (_complete, novel) = dec
            .add_symbol_with_novelty(&hostile)
            .expect("an out-of-range SBN must not be a decoder-fatal error");
        assert!(!novel, "a dropped symbol must not inflate progress");

        // The previously accepted symbol is still there.
        assert!(matches!(
            &dec.blocks[0],
            BlockState::Receiving { seen_esi, .. } if seen_esi.contains(&good.id.esi)
        ));
    }
}
