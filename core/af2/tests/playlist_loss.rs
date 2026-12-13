//! Deterministic channel tests. One screen is four consecutive standard QRs.
//! Count actual transmitted QRs, including headers, repeats and lost frames.
use af2::id::KIND_FILE;
use af2::{Af2Receiver, Af2Sender, IngestEvent, PreencodedChunk, SenderConfig};

const MIB: usize = 1 << 20;

fn sender(chunks: usize, chunk_size: usize) -> (Af2Sender, Vec<u8>) {
    sender_with_params(chunks, chunk_size, 1400, 5)
}

fn sender_with_params(
    chunks: usize,
    chunk_size: usize,
    symbol_size: usize,
    redundancy_pct: u8,
) -> (Af2Sender, Vec<u8>) {
    let mut seed = 123456789u32;
    let data = (0..chunks * chunk_size)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed as u8
        })
        .collect::<Vec<_>>();
    let tx = Af2Sender::new_with_preencoded(
        vec![(KIND_FILE, "stream.bin".into(), data.clone())],
        SenderConfig {
            symbol_size,
            chunk_raw_size: chunk_size as u32,
            redundancy_pct,
        },
        (0..chunks as u32)
            .map(|i| (i, PreencodedChunk::RawMarker))
            .collect(),
    )
    .unwrap();
    (tx, data)
}

#[test]
fn partial_views_complete_within_their_recovery_windows() {
    // (name, visible bitmask per pair of screens, drop every tenth screen,
    //  maximum screens to completion). Stronger than eventual convergence:
    //  a missed META or a full extra sweep must fail the latency bound.
    let cases = [
        ("clean", 0xff, false, 880),
        ("10% screens lost", 0xff, true, 950),
        ("top-left covered", 0xee, false, 1270),
        ("even screens", 0x0f, false, 1800),
        ("odd screens", 0xf0, false, 1800),
        ("top left", 0x11, false, 4800),
        ("top right", 0x22, false, 4800),
        ("bottom left", 0x44, false, 4800),
        ("bottom right", 0x88, false, 4800),
    ];
    let (mut tx, bytes) = sender(4, MIB);
    let mut receivers = cases.map(|_| (Af2Receiver::new(), 0u8));
    for slot in 0..4800 * 4 {
        let frame = tx.next_frame().unwrap();
        for ((name, mask, drop, limit), (rx, done)) in cases.iter().zip(&mut receivers) {
            if *done == 15 && rx.manifest().is_some() {
                continue;
            }
            let tick = slot / 4;
            assert!(
                tick < *limit,
                "{name} exceeded {limit} screens, completed mask {done}"
            );
            if mask & (1 << (slot % 8)) == 0 || (*drop && tick % 10 == 4) {
                continue;
            }
            if let IngestEvent::ChunkReady { index, raw } = rx.ingest(&frame).unwrap() {
                let start = index as usize * MIB;
                assert_eq!(raw, &bytes[start..start + MIB]);
                *done |= 1 << index;
            }
        }
    }
    assert!(receivers
        .iter()
        .all(|(rx, done)| *done == 15 && rx.manifest().is_some()));
}

#[test]
fn late_join_fixed_lane_on_alternate_screens_can_lock_in_every_phase() {
    let (mut tx, _) = sender(1, MIB);
    let mut receivers = std::array::from_fn::<_, 8, _>(|_| Af2Receiver::new());
    // Skip the preamble. In 8 periods each of the eight positions sees ROOT,
    // both METAs and at least one fresh Manifest equation in the right order.
    for slot in 0..(100 + 8 * 61 + 24) {
        let wire = tx.next_frame().unwrap();
        if slot >= 100 {
            receivers[slot % 8].ingest(&wire).unwrap();
        }
    }
    for (phase, rx) in receivers.iter().enumerate() {
        assert!(rx.manifest().is_some(), "phase {phase} failed to lock");
    }
}

#[test]
fn steady_late_join_after_warmup_locks_on_every_alternate_tile_phase() {
    let (mut tx, _) = sender(1, 8 * MIB);
    // Join partway through a steady-state cycle, after missing all bootstrap
    // frames. A single fixed tile on alternate screens sees every role.
    for _ in 0..2500 {
        tx.next_frame().unwrap();
    }
    let mut receivers = std::array::from_fn::<_, 8, _>(|_| Af2Receiver::new());
    for slot in 0..(113 * 8 + 24) {
        let wire = tx.next_frame().unwrap();
        receivers[slot % 8].ingest(&wire).unwrap();
    }
    for (phase, rx) in receivers.iter().enumerate() {
        assert!(
            rx.manifest().is_some(),
            "steady phase {phase} failed to lock"
        );
    }
}

#[test]
fn missed_start_is_covered_during_the_second_repair_sweep() {
    let (mut tx, bytes) = sender(4, MIB);
    tx.set_start_chunk(2).unwrap();
    let mut rx = Af2Receiver::new();
    let mut done = 0u8;
    for slot in 0..1060 * 4 {
        let frame = tx.next_frame().unwrap();
        if slot < 113 * 4 {
            continue;
        }
        if let IngestEvent::ChunkReady { index, raw } = rx.ingest(&frame).unwrap() {
            let start = index as usize * MIB;
            assert_eq!(raw, &bytes[start..start + MIB]);
            done |= 1 << index;
        }
        if done == 15 && rx.manifest().is_some() {
            return;
        }
    }
    panic!("late start delayed to the third repair sweep: {done}");
}

#[test]
fn overflow_does_not_chase_evictions_at_half_rate() {
    let (mut tx, bytes) = sender(8, 8 * MIB);
    let mut rx = Af2Receiver::new();
    let mut completed = 0u8;
    for slot in 0..40000 * 4 {
        let wire = tx.next_frame().unwrap();
        if slot / 4 % 2 == 0 {
            if let IngestEvent::ChunkReady { index, raw } = rx.ingest(&wire).unwrap() {
                let start = index as usize * 8 * MIB;
                assert_eq!(raw, &bytes[start..start + 8 * MIB]);
                completed |= 1 << index;
                if completed == 0xff && rx.manifest().is_some() {
                    assert_eq!(tx.epoch(), 2);
                    return;
                }
            }
        }
    }
    panic!("half-rate receiver stalled, completed mask {completed}");
}

#[test]
fn scratch_recovers_rotated_overflow_with_light_loss_and_a_blocked_lane() {
    let (mut tx, bytes) = sender(8, 8 * MIB);
    tx.set_start_chunk(6).unwrap();
    let mut receivers = [0, 1].map(|_| {
        let mut rx = Af2Receiver::new();
        rx.set_symbol_scratch(Box::new(tempfile::tempfile().unwrap()));
        (rx, 0u8)
    });
    for slot in 0..108_000 {
        let wire = tx.next_frame().unwrap();
        for (i, (rx, done)) in receivers.iter_mut().enumerate() {
            if *done == 255 {
                continue;
            }
            assert!(slot < [60_000, 108_000][i], "channel {i} mask {done}");
            if (i == 0 && slot / 4 % 10 == 3) || (i == 1 && slot % 4 == 1) {
                continue;
            }
            if let IngestEvent::ChunkReady { index, raw } = rx.ingest(&wire).unwrap() {
                let start = index as usize * 8 * MIB;
                assert_eq!(raw, &bytes[start..start + 8 * MIB]);
                *done |= 1 << index;
            }
        }
        if receivers
            .iter()
            .all(|(rx, done)| *done == 255 && rx.manifest().is_some())
        {
            assert_eq!(tx.epoch(), 2);
            return;
        }
    }
    panic!("blocked lane exceeded the recovery budget");
}

#[test]
fn two_source_blocks_survive_a_fixed_missing_tile() {
    let (mut tx, bytes) = sender_with_params(8, 8 * MIB, 896, 25);
    let mut rx = Af2Receiver::new();
    rx.set_symbol_scratch(Box::new(tempfile::tempfile().unwrap()));
    let mut done = 0u8;
    for slot in 0..112_000 {
        let wire = tx.next_frame().unwrap();
        if slot % 4 == 1 {
            continue;
        }
        if let IngestEvent::ChunkReady { index, raw } = rx.ingest(&wire).unwrap() {
            let start = index as usize * 8 * MIB;
            assert_eq!(raw, &bytes[start..start + 8 * MIB]);
            done |= 1 << index;
            if done == u8::MAX {
                return;
            }
        }
    }
    panic!("blocked lane exceeded the multi-block budget, mask={done}");
}
