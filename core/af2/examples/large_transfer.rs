//! Bounded-memory end-to-end AF2 wire benchmark. No camera or QR rendering.
//! cargo run --release -p af2 --example large_transfer -- 128 5 clean 1432
//! Arguments: MiB (multiple of 8), redundancy %, clean|drop10|burst|lane|half, symbol size (default 1432), optional "scratch" for temp file.
//! Optional phase (0..3 for lane, 0..1 for half) and rotated start chunk.
use af2::{
    id::{hash, KIND_FILE},
    manifest::build_manifest_from_hashes,
    meta::CODEC_RAW,
    Af2Receiver, Af2Sender, IngestEvent, SenderConfig, SenderError,
};

const CHUNK: usize = 8 << 20;

fn main() {
    let mut args = std::env::args().skip(1);
    let mib: u64 = args.next().unwrap_or_else(|| "128".into()).parse().unwrap();
    let redundancy_pct = args.next().unwrap_or_else(|| "5".into()).parse().unwrap();
    let channel = args.next().unwrap_or_else(|| "clean".into());
    let symbol_size = args
        .next()
        .unwrap_or_else(|| "1432".into())
        .parse()
        .unwrap();
    assert!(matches!(
        channel.as_str(),
        "clean" | "drop10" | "burst" | "lane" | "half"
    ));
    assert!((8..=128 * 1024).contains(&mib) && mib.is_multiple_of(8));
    let count = (mib / 8) as usize;
    let len = mib << 20;

    // One deterministic, reusable payload with a unique prefix per chunk.
    let mut state = 19381u32;
    let mut input: Vec<_> = (0..CHUNK)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as u8
        })
        .collect();
    let mut digest = blake3::Hasher::new();
    let mut hashes = Vec::with_capacity(count);
    for i in 0..count {
        input[..8].copy_from_slice(&(i as u64).to_le_bytes());
        digest.update(&input);
        hashes.push(hash(&input));
    }
    let manifest = build_manifest_from_hashes(
        [(
            KIND_FILE,
            "huge.raw".into(),
            len,
            *digest.finalize().as_bytes(),
        )],
        CHUNK as u32,
        hashes,
    )
    .unwrap();
    let config = SenderConfig {
        symbol_size,
        chunk_raw_size: CHUNK as u32,
        redundancy_pct,
    };
    let mut tx = Af2Sender::from_manifest_streamed(manifest, config).unwrap();
    let mut rx = Af2Receiver::new();
    let scratch = args.next().as_deref() == Some("scratch");
    if scratch {
        rx.set_symbol_scratch(Box::new(tempfile::tempfile().unwrap()));
    }
    let phase: u64 = args.next().map_or(1, |v| v.parse().unwrap());
    let start: u32 = args.next().map_or(0, |v| v.parse().unwrap());
    tx.set_start_chunk(start).unwrap();
    let mut epoch1 = 0;
    let mut first = None;
    let mut first_index = 0;
    let mut frames = 0u64;
    let mut next = 0usize;
    let mut ready = vec![None; count];
    let mut verifier = None;
    let mut loss_rng = 0xa94bc831u32;
    let mut drop_screen = false;
    while next < count {
        assert!(tx.epoch() <= 5, "no convergence");
        let expected = tx.next_chunk_index();
        let wire = match tx.next_frame() {
            Ok(bytes) => bytes,
            Err(SenderError::ChunkNotStaged(i)) => {
                assert_eq!(i, expected, "prefetch would stall");
                input[..8].copy_from_slice(&u64::from(i).to_le_bytes());
                tx.stage_chunk(i, CODEC_RAW, input.clone()).unwrap();
                continue;
            }
            Err(e) => panic!("{e}"),
        };
        if tx.epoch() == 1 {
            epoch1 = frames + 1;
        }
        let screen = frames / 4;
        let lane = frames % 4;
        if lane == 0 {
            loss_rng ^= loss_rng << 13;
            loss_rng ^= loss_rng >> 17;
            loss_rng ^= loss_rng << 5;
            drop_screen = match channel.as_str() {
                "drop10" => loss_rng < u32::MAX / 10,
                "half" => screen % 2 == phase % 2,
                "burst" => (screen + 71) % 300 < 30,
                _ => false,
            };
        }
        frames += 1;
        if drop_screen || (channel == "lane" && lane == phase % 4) {
            continue;
        }
        match rx.ingest(&wire).unwrap() {
            IngestEvent::ManifestReady => verifier = Some(rx.final_stream_verifier().unwrap()),
            IngestEvent::ChunkReady { index, raw } => {
                if first.is_none() {
                    first = Some(frames);
                    first_index = index;
                }
                assert!(rx.verify_chunk(index, &raw));
                let i = index as usize;
                assert!(i >= next && ready[i].is_none());
                if i != next {
                    // Store only the decoded digest. Recreate deterministic
                    // spill bytes and check that digest before feeding them.
                    ready[i] = Some(hash(&raw));
                    continue;
                }
                let v = verifier.as_mut().unwrap();
                v.feed(&raw).unwrap();
                next += 1;
                while next < count {
                    let Some(expected) = ready[next].take() else {
                        break;
                    };
                    input[..8].copy_from_slice(&(next as u64).to_le_bytes());
                    assert_eq!(hash(&input), expected);
                    v.feed(&input).unwrap();
                    next += 1;
                }
            }
            _ => {}
        }
    }
    verifier.unwrap().finish().unwrap();
    let stats = rx.storage_status();
    println!("start={start} first_index={first_index} evictions={} io_faults={}", stats.evictions, stats.faults);
    println!(
        "scratch={scratch} first chunk at {} QRs ({} after first pass)",
        first.unwrap(),
        first.unwrap().saturating_sub(epoch1 + 1)
    );
    println!("{mib} MiB {channel} T={symbol_size} R={redundancy_pct}% epoch={} {frames} QRs, {:.2} KiB/s, {:.3} h @ 4x60",
        tx.epoch(), len as f64 * 240.0 / (1024.0 * frames as f64), frames as f64 / 864000.0);
}
