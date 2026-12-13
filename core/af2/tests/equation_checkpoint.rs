//! Recovery must depend on the exact optical data after restart, not on
//! completed-chunk bits, and never count an on-disk page as a verified chunk.
use af2::{id::KIND_FILE, Af2Receiver, Af2Sender, IngestEvent, PreencodedChunk, SenderConfig};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};

const MIB: usize = 1 << 20;

fn tx(bytes: &[u8], t: usize) -> Af2Sender {
    Af2Sender::new_with_preencoded(
        vec![(KIND_FILE, "recovery.bin".into(), bytes.to_vec())],
        SenderConfig { symbol_size: t, chunk_raw_size: MIB as u32, redundancy_pct: 15 },
        vec![(0, PreencodedChunk::RawMarker)],
    ).unwrap()
}

fn receiver(file: &File, capacity: u64) -> Af2Receiver {
    let mut rx = Af2Receiver::new();
    assert!(rx.set_equation_store(Box::new(file.try_clone().unwrap()), capacity));
    rx
}

fn feed(rx: &mut Af2Receiver, sender: &mut Af2Sender, n: usize) {
    for _ in 0..n {
        rx.ingest(&sender.next_frame().unwrap()).unwrap();
    }
}

#[test]
fn hard_stop_recovers_only_validated_pending_equations() {
    let file = tempfile::tempfile().unwrap();
    let data = vec![0x37; MIB];
    let mut sender = tx(&data, 1680);
    let mut old = receiver(&file, 2 << 20);
    feed(&mut old, &mut sender, 418);
    let before = old.progress_bytes().1;
    assert!(before > 512 * 1024);
    drop(old); // No orderly flush. Last partial page may be lost.
    let mut rx = receiver(&file, 2 << 20);
    assert_eq!(rx.storage_status().restored_symbols, 0);
    assert_eq!(rx.progress_bytes(), (0, 0));
    // Continue with the original broadcast, no replay of the dropped prefix.
    let mut got = false;
    for _ in 0..350 {
        if let IngestEvent::ChunkReady { index, raw } = rx.ingest(&sender.next_frame().unwrap()).unwrap() {
            assert_eq!(index, 0);
            assert_eq!(data, raw);
            got = true;
            break;
        }
    }
    assert!(got && rx.storage_status().restored_symbols > 300);
    assert_eq!(rx.progress_bytes(), (MIB as u64, MIB as u64));
    rx.verify_final_stream(&data).unwrap();
}

#[test]
fn restart_ignores_foreign_layout_duplicate_and_torn_records() {
    let mut file = tempfile::tempfile().unwrap();
    let bytes = vec![0x41; MIB];
    let mut rx = receiver(&file, MIB as u64);
    feed(&mut rx, &mut tx(&bytes, 1440), 241);
    rx.flush_equations();
    let expected = rx.progress_bytes();
    drop(rx);
    for (input, t) in [(&bytes, 1680), (&vec![0x42; MIB], 1440)] {
        let mut other = receiver(&file, MIB as u64);
        feed(&mut other, &mut tx(input, t), 14);
        assert_eq!(other.storage_status().restored_symbols, 0);
    }
    let mut resumed = receiver(&file, MIB as u64);
    feed(&mut resumed, &mut tx(&bytes, 1440), 241);
    assert_eq!(resumed.progress_bytes(), expected, "repeated prefix counted twice");
    assert_eq!(resumed.first_missing_chunk(), Some(0));
    drop(resumed);

    // Corrupt a committed data page and truncate the last one.
    let len = file.metadata().unwrap().len();
    file.seek(SeekFrom::Start(100_000)).unwrap();
    let mut v = [0];
    file.read_exact(&mut v).unwrap();
    file.seek(SeekFrom::Current(-1)).unwrap();
    file.write_all(&[v[0] ^ 1]).unwrap();
    file.set_len(len - 1).unwrap();
    let mut resumed = receiver(&file, MIB as u64);
    feed(&mut resumed, &mut tx(&bytes, 1440), 14);
    assert!(resumed.storage_status().restored_symbols > 0);
    assert!(resumed.progress_bytes().1 < expected.1 / 2);
    assert!(resumed.discard_equations());
    resumed.flush_equations();
    assert_eq!(file.metadata().unwrap().len(), 0);
    let mut reset = receiver(&file, MIB as u64);
    feed(&mut reset, &mut tx(&bytes, 1440), 14);
    assert_eq!(reset.storage_status().restored_symbols, 0);
}

#[test]
fn full_or_read_only_cache_degrades_without_affecting_verification() {
    let data = vec![42; MIB];
    let mut rx = receiver(&File::open("Cargo.toml").unwrap(), MIB as u64);
    let mut sender = tx(&data, 1680);
    feed(&mut rx, &mut sender, 720);
    assert_eq!(rx.storage_status().faults, 1);
    assert_eq!(rx.progress_bytes().0, MIB as u64);
    rx.verify_final_stream(&data).unwrap();

    let file = tempfile::tempfile().unwrap();
    let mut bounded = receiver(&file, 384 << 10);
    feed(&mut bounded, &mut tx(&data, 1680), 508);
    assert!(file.metadata().unwrap().len() <= 384 << 10);
    let mut restarted = receiver(&file, 384 << 10);
    feed(&mut restarted, &mut tx(&data, 1680), 14);
    assert!((1..160).contains(&restarted.storage_status().restored_symbols));
}
