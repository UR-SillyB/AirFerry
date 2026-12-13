//! Verify Python-sender frames through the AF2 Rust receiver, independent
//! of the Python extension — the Python ↔ Rust interop gate.
//!
//! Two input shapes are accepted:
//!
//! - a **records file**: big-endian `u32` length followed by the exact wire
//!   bytes of each QR payload decoded from the video (the format the Python
//!   interop tests write);
//! - a **raw-frame directory**: every regular file inside (sorted by name)
//!   is exactly one AF2 wire frame.
//!
//! The tool ingests every frame into [`ReceiverSession`], requires
//! `is_complete()`, reassembles the canonical stream, runs the §13
//! `verify_final_stream` integrity chain and compares the result
//! byte-for-byte with the expected file.
//!
//! ```text
//! cargo run -p transfer-engine --example python_video_verify --release -- \
//!     RECORDS_OR_DIR EXPECTED_FILE OUTPUT_FILE
//! ```

use std::error::Error;
use std::fs::{self, File};
use std::io::{self, BufReader, Read};
use std::path::Path;

use transfer_engine::{ingest_status::INGEST_ERROR, ReceiverSession};

/// Legal AF2 wire frame length range: 26 B header + T (256..=2400) + 4 B CRC.
const MIN_FRAME_BYTES: usize = af2::HEADER_SIZE + af2::frame::MIN_T + af2::frame::FOOTER_SIZE;
const MAX_FRAME_BYTES: usize = af2::HEADER_SIZE + af2::frame::MAX_T + af2::frame::FOOTER_SIZE;

fn invalid(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// Iterator over length-prefixed records; a clean EOF ends the stream, a
/// truncated prefix is an error.
struct RecordReader<R: Read> {
    input: R,
}

impl<R: Read> Iterator for RecordReader<R> {
    type Item = io::Result<Vec<u8>>;

    fn next(&mut self) -> Option<io::Result<Vec<u8>>> {
        let mut length = [0u8; 4];
        // Distinguish clean EOF from a truncated length prefix.
        match self.input.read(&mut length[..1]) {
            Ok(0) => return None,
            Ok(_) => {}
            Err(error) => return Some(Err(error)),
        }
        if let Err(error) = self.input.read_exact(&mut length[1..]) {
            return Some(Err(error));
        }
        let length = u32::from_be_bytes(length) as usize;
        if !(MIN_FRAME_BYTES..=MAX_FRAME_BYTES).contains(&length) {
            return Some(Err(invalid(format!(
                "QR record length {length} is outside the AF2 wire range \
                 {MIN_FRAME_BYTES}..={MAX_FRAME_BYTES}"
            ))));
        }
        let mut bytes = vec![0u8; length];
        match self.input.read_exact(&mut bytes) {
            Ok(()) => Some(Ok(bytes)),
            Err(error) => Some(Err(error)),
        }
    }
}

fn ingest_all(
    receiver: &mut ReceiverSession,
    frames: impl Iterator<Item = io::Result<Vec<u8>>>,
) -> Result<u64, Box<dyn Error>> {
    let mut count = 0u64;
    for frame in frames {
        let frame = frame?;
        let status = receiver.ingest(&frame);
        if status == INGEST_ERROR {
            return Err(invalid(format!(
                "receiver rejected frame #{count} as corrupt"
            )).into());
        }
        count += 1;
    }
    Ok(count)
}

fn main() -> Result<(), Box<dyn Error>> {
    let usage = "usage: python_video_verify RECORDS_OR_DIR EXPECTED OUTPUT";
    let mut args = std::env::args_os().skip(1);
    let Some(input) = args.next() else {
        return Err(usage.into());
    };
    let Some(expected_path) = args.next() else {
        return Err(usage.into());
    };
    let Some(output) = args.next() else {
        return Err(usage.into());
    };
    if args.next().is_some() {
        return Err(usage.into());
    }
    let expected = fs::read(&expected_path)?;
    let input_path = Path::new(&input);
    let mut receiver = ReceiverSession::new();
    let frames_seen = if input_path.is_dir() {
        let mut paths: Vec<_> = fs::read_dir(input_path)?
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| path.is_file())
            .collect();
        paths.sort();
        ingest_all(&mut receiver, paths.into_iter().map(fs::read))?
    } else {
        let input = BufReader::new(File::open(input_path)?);
        ingest_all(&mut receiver, RecordReader { input })?
    };
    if !receiver.is_complete() {
        return Err(
            invalid("the ingested frames did not complete the AF2 transfer".into()).into(),
        );
    }
    let stream = receiver
        .assemble_all()
        .ok_or_else(|| invalid("a complete session failed to reassemble".to_owned()))?;
    if !receiver.verify_final_stream(&stream) {
        return Err(
            invalid("§13 final stream verification failed (BLAKE3 chain mismatch)".into()).into(),
        );
    }
    if stream != expected {
        return Err(invalid(format!(
            "recovered stream differs from the expected file \
             ({} vs {} bytes)",
            stream.len(),
            expected.len()
        )).into());
    }
    fs::write(&output, &stream)?;
    println!(
        "verified {frames_seen} records, {} bytes recovered through the AF2 receiver",
        stream.len()
    );
    Ok(())
}