//! Binary and 6-code AF-Grid grayscale fixtures for the Swift AF2 C-ABI integration test.
use af2::{manifest::build_manifest, Af2Sender, PreencodedChunk, SenderConfig};
use qr_protocol::{compress, CodeMode};

fn render_grid_y_plane(
    packed_tiles: &[Vec<u8>],
    cols: usize,
    rows: usize,
    scale: usize,
    margin: usize,
) -> (usize, usize, Vec<u8>) {
    assert_eq!(packed_tiles.len(), cols * rows);
    let mut sides = Vec::with_capacity(packed_tiles.len());
    let mut max_side = 0usize;
    for packed in packed_tiles {
        let side = u32::from_le_bytes(packed[0..4].try_into().unwrap()) as usize;
        assert_eq!(packed.len(), 4 + side * side);
        max_side = max_side.max(side);
        sides.push(side);
    }
    let cell_px = max_side * scale;
    let width = margin + cols * (cell_px + margin);
    let height = margin + rows * (cell_px + margin);
    let mut y = vec![0xffu8; width * height];

    for (idx, packed) in packed_tiles.iter().enumerate() {
        let col = idx % cols;
        let row = idx / cols;
        let side = sides[idx];
        let tile_px = side * scale;
        let ox = margin + col * (cell_px + margin) + (cell_px - tile_px) / 2;
        let oy = margin + row * (cell_px + margin) + (cell_px - tile_px) / 2;
        let modules = &packed[4..];
        for mr in 0..side {
            for mc in 0..side {
                if modules[mr * side + mc] != 0 {
                    for sy in 0..scale {
                        let py = oy + mr * scale + sy;
                        let row_start = py * width + ox + mc * scale;
                        y[row_start..row_start + scale].fill(0x00);
                    }
                }
            }
        }
    }
    (width, height, y)
}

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

    // Generate 6-code (3x2) AF-Grid grayscale frames so Swift integration tests
    // exercise real C++ AF-Grid detection, ROI tracking, and Rust AF2 recovery.
    let mut afgrid_sender = Af2Sender::from_manifest_with_preencoded(
        manifest,
        items,
        config,
        vec![(0, PreencodedChunk::RawMarker)],
    )
    .unwrap();
    let page_count = 6usize;
    let mut dims_lines = Vec::with_capacity(page_count);
    for page in 0..page_count {
        let mut packed_tiles = Vec::with_capacity(6);
        for _ in 0..6 {
            let frame = afgrid_sender.next_frame().unwrap();
            let mut packed = Vec::new();
            CodeMode::AfGrid.encode_append_packed(&frame, &mut packed).unwrap();
            packed_tiles.push(packed);
        }
        let (w, h, y_plane) = render_grid_y_plane(&packed_tiles, 3, 2, 4, 24);
        std::fs::write(format!("{directory}/afgrid_{page}.y"), y_plane).unwrap();
        dims_lines.push(format!("{w} {h}"));
    }
    std::fs::write(format!("{directory}/afgrid_dims.txt"), dims_lines.join("\n")).unwrap();
}
