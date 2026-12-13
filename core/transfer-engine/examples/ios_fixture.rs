//! Binary fixtures for the Swift AF2 C-ABI integration test (no camera needed).
use af2::{manifest::build_manifest, Af2Sender, PreencodedChunk, SenderConfig};
use qr_protocol::compress;

fn main() {
    let directory = std::env::args().nth(1).expect("output directory");
    std::fs::create_dir_all(&directory).unwrap();
    let original: Vec<u8> = (0..12000).map(|i| (i % 256) as u8).collect();
    std::fs::write(format!("{directory}/expected.bin"), &original).unwrap();
    let chunk_raw_size = 1 << 20;
    let config = SenderConfig {
        symbol_size: 1024,
        chunk_raw_size,
        redundancy_pct: 25,
    };
    let manifest = build_manifest(
        [(af2::id::KIND_FILE, "nested/binary.dat", original.as_slice())],
        chunk_raw_size,
    )
    .unwrap();
    let items = vec![(
        af2::id::KIND_FILE,
        "nested/binary.dat".to_string(),
        original.clone(),
    )];
    for compression in 0..=2u8 {
        let pre = if compression == 0 {
            PreencodedChunk::RawMarker
        } else {
            PreencodedChunk::Encoded(
                compression,
                compress::compress_with(&original, compression).unwrap(),
            )
        };
        let mut sender = Af2Sender::from_manifest_with_preencoded(
            manifest.clone(),
            items.clone(),
            config.clone(),
            vec![(0, pre)],
        )
        .unwrap();
        let mut frames = Vec::new();
        for _ in 0..64 {
            let frame = sender.next_frame().unwrap();
            frames.extend_from_slice(&(frame.len() as u32).to_be_bytes());
            frames.extend_from_slice(&frame);
        }
        std::fs::write(format!("{directory}/{compression}.frames"), frames).unwrap();
    }
}
