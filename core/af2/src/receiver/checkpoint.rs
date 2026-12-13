//! Local AFQ1 journal. Only a live, validated META can activate equations.
//! A page never sets a completion bit or invokes a RaptorQ solver on its own.
//! Fixed offsets bound IO even for an entirely untrusted/partially written file.
use super::{ChunkDecoderSlot, ObjectMetaRecord, Symbol, SymbolScratch};
use std::collections::HashMap;

const PAGE: usize = 128 * 1024;
const HEADER: usize = 104;
const MAX_PAGES: usize = 512;
pub const INDEX_BYTES: usize = HEADER * MAX_PAGES;
pub const MAX_CHECKPOINT_BYTES: u64 = (INDEX_BYTES + MAX_PAGES * PAGE) as u64;

/// A private, exclusively opened file. The host must not reuse a handle
/// across workers. A failed operation only disables this acceleration.
pub trait EquationStore: SymbolScratch {
    fn sync(&mut self) -> bool;
    fn reset(&mut self) -> bool;
}

#[cfg(not(target_arch = "wasm32"))]
pub type EquationBackend = Box<dyn EquationStore + Send + Sync>;
#[cfg(target_arch = "wasm32")]
pub type EquationBackend = Box<dyn EquationStore>;

#[cfg(not(target_arch = "wasm32"))]
impl EquationStore for std::fs::File {
    fn sync(&mut self) -> bool {
        self.sync_data().is_ok()
    }
    fn reset(&mut self) -> bool {
        self.set_len(0).is_ok() && self.sync_data().is_ok()
    }
}

struct Buffer {
    meta_hash: [u8; 32],
    bytes: Vec<u8>,
}

pub(super) struct Checkpoint {
    file: EquationBackend,
    index: Vec<u8>,
    pages: usize,
    next: usize,
    serial: u64,
    buffers: HashMap<u32, Buffer>,
    failed: bool,
    instance: [u8; 16],
    pub(super) restored: u64,
}

// A full META fingerprint also binds raw_hash, which Object ID does not.
fn key(meta: &ObjectMetaRecord, instance: &[u8; 16]) -> Option<[u8; 32]> {
    let mut hasher = blake3::Hasher::new();
    hasher.update(instance);
    hasher.update(&meta.encode_canonical().ok()?);
    Some(*hasher.finalize().as_bytes())
}

fn digest(header: &[u8], page: &[u8]) -> blake3::Hash {
    let mut h = blake3::Hasher::new();
    h.update(&header[..72]);
    h.update(page);
    h.finalize()
}

impl Checkpoint {
    pub(super) fn open(mut file: EquationBackend, capacity: u64) -> Option<Self> {
        let pages = (capacity.min(MAX_CHECKPOINT_BYTES).saturating_sub(INDEX_BYTES as u64)
            / PAGE as u64) as usize;
        if pages == 0 {
            return None;
        }
        let mut index = vec![0; INDEX_BYTES];
        // Fresh or torn file. The zeroed table keeps this a cold start.
        if !file.read_at(0, &mut index) {
            index.fill(0);
        }
        let mut serial = 0;
        let mut next = 0;
        for (i, h) in index.as_chunks::<HEADER>().0.iter().take(pages).enumerate() {
            if &h[..4] == b"AFQ1" {
                let seq = u64::from_le_bytes(h[4..12].try_into().unwrap());
                if seq > serial {
                    serial = seq;
                    next = (i + 1) % pages;
                }
            }
        }
        Some(Self {
            file, index, pages, next, serial, buffers: HashMap::new(),
            failed: false, restored: 0, instance: [0; 16],
        })
    }

    pub(super) fn capacity(&self) -> u64 {
        if self.failed { 0 } else { (self.pages * PAGE) as u64 }
    }

    fn offset(i: usize) -> u64 {
        (INDEX_BYTES + i * PAGE) as u64
    }

    /// Called after OTI, identity, index and RAM-budget validation. An
    /// unauthenticated length can only address one fixed-size page. Hash
    /// before admitting any packet. Never bring a block up to K here.
    pub(super) fn restore(&mut self, slot: &mut ChunkDecoderSlot, instance: [u8; 16]) {
        self.instance = instance;
        if self.failed || slot.retained_symbols > 0 {
            return;
        }
        let Some(hash) = key(&slot.meta, &self.instance) else { return };
        let stride = slot.decoder.meta().symbol_size as usize + 4;
        let mut bytes = Vec::new();
        for (i, h) in self.index.as_chunks_mut::<HEADER>().0.iter_mut().take(self.pages).enumerate() {
            if &h[..4] != b"AFQ1" || h[12..28] != slot.meta.transfer_id ||
                h[28..32] != slot.index.to_le_bytes() || h[32..64] != hash {
                continue;
            }
            let len = u32::from_le_bytes(h[64..68].try_into().unwrap()) as usize;
            if len == 0 || len > PAGE || !len.is_multiple_of(stride) {
                continue;
            }
            bytes.resize(len, 0);
            if !self.file.read_at(Self::offset(i), &mut bytes)
                || h[72..] != digest(h, &bytes).as_bytes()[..] {
                h.fill(0);
                continue;
            }
            for packet in bytes.chunks_exact(stride) {
                let packed = u32::from_le_bytes(packet[..4].try_into().unwrap());
                let sbn = (packed >> 24) as usize;
                let Some(block) = slot.decoder.meta().blocks.get(sbn) else { continue };
                if slot.decoder.pending_len(sbn).is_none_or(|n| n + 1 >= block.num_source_symbols as usize) {
                    continue;
                }
                let symbol = Symbol::new(sbn as u32, packed & 0x00ff_ffff, packet[4..].to_vec());
                if let Ok((false, true)) = slot.decoder.add_owned_symbol(symbol) {
                    slot.retained_symbols += 1;
                    self.restored += 1;
                }
            }
        }
    }

    /// Only novel symbols retained below K reach the journal. Avoid
    /// reserializing a whole growing decoder on each write.
    pub(super) fn record(&mut self, slot: &ChunkDecoderSlot, sbn: usize) {
        if self.failed { return; }
        let Some(packet) = slot.decoder.last_pending(sbn) else { return };
        let buffer = match self.buffers.entry(slot.index) {
            std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::hash_map::Entry::Vacant(e) => {
                let Some(meta_hash) = key(&slot.meta, &self.instance) else { return };
                e.insert(Buffer { meta_hash, bytes: Vec::with_capacity(PAGE) })
            }
        };
        let packed = ((sbn as u32) << 24) | packet.payload_id().encoding_symbol_id();
        buffer.bytes.extend_from_slice(&packed.to_le_bytes());
        buffer.bytes.extend_from_slice(packet.data());
        if buffer.bytes.len() + 4 + packet.data().len() > PAGE {
            self.flush_slot(slot.index, slot.meta.transfer_id);
        }
    }

    pub(super) fn flush_slot(&mut self, index: u32, tid: [u8; 16]) {
        let Some(buffer) = self.buffers.remove(&index) else { return };
        if self.failed { return; }
        let pos = self.next;
        self.serial = self.serial.wrapping_add(1);
        self.next = (pos + 1) % self.pages;
        let mut h = [0; HEADER];
        h[..4].copy_from_slice(b"AFQ1");
        h[4..12].copy_from_slice(&self.serial.to_le_bytes());
        h[12..28].copy_from_slice(&tid);
        h[28..32].copy_from_slice(&index.to_le_bytes());
        h[32..64].copy_from_slice(&buffer.meta_hash);
        h[64..68].copy_from_slice(&(buffer.bytes.len() as u32).to_le_bytes());
        let hash = digest(&h, &buffer.bytes);
        h[72..].copy_from_slice(hash.as_bytes());
        // Body first, commit header last. Any torn pair fails its digest.
        let start = pos * HEADER;
        if !self.file.write_at(Self::offset(pos), &buffer.bytes)
            || !self.file.write_at(start as u64, &h)
            || (self.serial.is_multiple_of(8) && !self.file.sync()) {
            self.failed = true;
            return;
        }
        self.index[start..start + HEADER].copy_from_slice(&h);
    }

    pub(super) fn remove(&mut self, index: u32) {
        self.buffers.remove(&index);
    }

    pub(super) fn flush(&mut self, tid: [u8; 16]) {
        for index in self.buffers.keys().copied().collect::<Vec<_>>() {
            self.flush_slot(index, tid);
        }
        if !self.failed && !self.file.sync() { self.failed = true; }
    }

    pub(super) fn discard(&mut self) -> bool {
        self.buffers.clear();
        self.index.fill(0);
        self.next = 0;
        self.serial = 0;
        self.restored = 0;
        self.file.reset()
    }

    pub(super) fn switch(&mut self) {
        self.buffers.clear();
        self.restored = 0;
    }

    // Corrupt equations must not poison a retry after integrity rejection.
    pub(super) fn reject(&mut self, meta: &ObjectMetaRecord) {
        self.remove(meta.object_index);
        let Some(key) = key(meta, &self.instance) else { return };
        for (i, h) in self.index.as_chunks_mut::<HEADER>().0.iter_mut().enumerate() {
            if h[32..64] == key {
                h.fill(0);
                if !self.file.write_at((i * HEADER) as u64, h) {
                    self.failed = true;
                }
            }
        }
    }
}
