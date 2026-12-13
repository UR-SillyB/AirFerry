//! Disposable equations from evicted decoders. Only RAM holds the index,
//! object metadata and checksums. Never include these bytes in a resume ledger.
use super::{ChunkDecoderSlot, Decoder, ObjectMetaRecord, Symbol};

const LIMIT: u64 = 512 << 20;
const MAX_SLOTS: usize = 128;
const IO_BYTES: usize = 128 << 10;

fn slot_size(raw_size: u64) -> u64 {
    raw_size + raw_size.div_ceil(64)
}

pub(crate) fn capacity(chunk_size: u32) -> usize {
    MAX_SLOTS.min((LIMIT / slot_size(chunk_size.into())) as usize)
}

pub trait SymbolScratch {
    /// Return false on any error, including short reads and writes.
    fn read_at(&mut self, offset: u64, data: &mut [u8]) -> bool;
    fn write_at(&mut self, offset: u64, data: &[u8]) -> bool;
}

#[cfg(not(target_arch = "wasm32"))]
pub type ScratchBackend = Box<dyn SymbolScratch + Send + Sync>;
#[cfg(target_arch = "wasm32")]
pub type ScratchBackend = Box<dyn SymbolScratch>;

impl<T: std::io::Read + std::io::Write + std::io::Seek> SymbolScratch for T {
    fn read_at(&mut self, offset: u64, data: &mut [u8]) -> bool {
        self.seek(std::io::SeekFrom::Start(offset)).is_ok() && self.read_exact(data).is_ok()
    }

    fn write_at(&mut self, offset: u64, data: &[u8]) -> bool {
        self.seek(std::io::SeekFrom::Start(offset)).is_ok() && self.write_all(data).is_ok()
    }
}

struct Record {
    meta: ObjectMetaRecord,
    offset: u64,
    length: usize,
    digest: blake3::Hash,
    useful_bytes: u64,
}

pub(super) struct Scratch {
    file: ScratchBackend,
    pub(super) limit: u64,
    pub(super) discarded: u32,
    pub(super) faults: u32,
    slots: Vec<Option<Record>>,
}

impl Scratch {
    pub(super) fn new(file: ScratchBackend, limit: u64) -> Self {
        Self {
            file,
            limit: limit.min(LIMIT),
            discarded: 0,
            faults: 0,
            slots: Vec::new(),
        }
    }

    pub(super) fn retain(&mut self, keep: impl Fn(&ObjectMetaRecord) -> bool) {
        for slot in &mut self.slots {
            if slot.as_ref().is_some_and(|r| !keep(&r.meta)) {
                *slot = None;
            }
        }
    }

    pub(super) fn useful_bytes(&self) -> u64 {
        self.slots.iter().flatten().map(|r| r.useful_bytes).sum()
    }

    pub(super) fn save(&mut self, slot: ChunkDecoderSlot, root: &super::RootRecord) {
        let raw_size = u64::from(root.chunk_raw_size);
        if slot.retained_symbols == 0 {
            return;
        }
        self.discarded = self.discarded.saturating_add(1);
        let Some(packets) = slot.decoder.pending_packets() else {
            return;
        };
        let stride = slot.decoder.meta().symbol_size as usize + 4;
        let length = stride * packets.len();
        // Below K, a single block contains < raw_size bytes, plus 4 bytes
        // per ESI. Keep fixed offsets even for compressed or final chunks.
        let slot_bytes = slot_size(raw_size);
        let i = self
            .slots
            .iter()
            .position(Option::is_none)
            .unwrap_or(self.slots.len());
        if i >= MAX_SLOTS || (i as u64 + 1) * slot_bytes > self.limit || length as u64 > slot_bytes {
            // Keep early chunks rather than cycling the whole cache each lap.
            return;
        }
        let offset = i as u64 * slot_bytes;
        let mut pos = offset;
        let mut hash = blake3::Hasher::new();
        let mut buf = Vec::with_capacity(length.min(IO_BYTES));
        for group in packets.chunks(IO_BYTES / stride) {
            buf.clear();
            for p in group {
                let pid = p.payload_id();
                let packed =
                    (u32::from(pid.source_block_number()) << 24) | (pid.encoding_symbol_id() & 0x00FF_FFFF);
                buf.extend_from_slice(&packed.to_le_bytes());
                buf.extend_from_slice(p.data());
            }
            if !self.file.write_at(pos, &buf) {
                // Stop extending a full volume. Other slots remain readable.
                self.limit = offset;
                self.faults = self.faults.saturating_add(1);
                return;
            }
            hash.update(&buf);
            pos += buf.len() as u64;
        }
        let raw = (root.total_raw_size - u64::from(slot.index) * raw_size).min(raw_size);
        let k: u64 = slot
            .decoder
            .meta()
            .blocks
            .iter()
            .map(|b| u64::from(b.num_source_symbols))
            .sum::<u64>()
            .max(1);
        let useful_bytes = raw * (packets.len() as u64).min(k) / k;
        self.discarded -= 1;
        let entry = Some(Record {
            meta: slot.meta,
            offset,
            length,
            digest: hash.finalize(),
            useful_bytes,
        });
        if i == self.slots.len() {
            self.slots.push(entry);
        } else {
            self.slots[i] = entry;
        }
    }

    pub(super) fn restore(&mut self, meta: &ObjectMetaRecord, decoder: &mut Decoder) -> u32 {
        let Some(record) = self
            .slots
            .iter_mut()
            .find(|s| {
                s.as_ref()
                    .is_some_and(|r| r.meta.object_index == meta.object_index)
            })
            .and_then(Option::take)
        else {
            return 0;
        };
        if !record.meta.same_coding_identity(meta) {
            return 0;
        }
        let stride = decoder.meta().symbol_size as usize + 4;
        // RAM owns length and geometry. Strictly fewer than K packets can
        // never invoke the solver. Publish the candidate only after hashing.
        let Ok(mut candidate) = Decoder::new(decoder.meta().clone()) else {
            return 0;
        };
        let mut hash = blake3::Hasher::new();
        let mut buf = vec![0; record.length.min(IO_BYTES / stride * stride)];
        let mut pos = 0;
        while pos < record.length {
            let n = buf.len().min(record.length - pos);
            let part = &mut buf[..n];
            if !self.file.read_at(record.offset + pos as u64, part) {
                self.faults = self.faults.saturating_add(1);
                return 0;
            }
            hash.update(part);
            for p in part.chunks_exact(stride) {
                let packed = u32::from_le_bytes(p[..4].try_into().unwrap());
                let sbn = packed >> 24;
                let esi = packed & 0x00FF_FFFF;
                if !matches!(
                    candidate.add_owned_symbol(Symbol::new(sbn, esi, p[4..].to_vec())),
                    Ok((false, true))
                ) {
                    return 0;
                }
            }
            pos += n;
        }
        if hash.finalize() != record.digest {
            self.faults = self.faults.saturating_add(1);
            return 0;
        }
        *decoder = candidate;
        (pos / stride) as u32
    }
}
