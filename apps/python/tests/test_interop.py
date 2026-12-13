"""Real MP4 -> grayscale pixels -> ZXing -> AF2 Rust receiver checks.

Requires the ``test`` extra and a Rust toolchain; run with ``pytest -m interop``.
No sender internals or in-process receiver bindings are used to decode the
video: every QR payload is re-ingested as raw AF2 wire frames.
"""

from __future__ import annotations

import hashlib
import random
import struct
import subprocess
from pathlib import Path

import pytest
from airferry import file_to_video

pytestmark = pytest.mark.interop
REPOSITORY = next(
    (
        parent
        for parent in Path(__file__).resolve().parents
        if (parent / "core/transfer-engine/Cargo.toml").is_file()
    ),
    None,
)

#: AF2 wire frame magic + version (SPEC §5).
AF2_WIRE_PREFIX = b"AF\x02"


@pytest.fixture(scope="module")
def rust_receiver() -> Path:
    """Build the independent receiver with the repository's normal Rust core."""
    if REPOSITORY is None:
        pytest.skip("interop verification requires a repository checkout")
    completed = subprocess.run(
        [
            "cargo",
            "build",
            "--locked",
            "--release",
            "-p",
            "transfer-engine",
            "--example",
            "python_video_verify",
            "--message-format=json",
        ],
        cwd=REPOSITORY,
        capture_output=True,
        text=True,
        timeout=600,
        check=False,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    # Cargo's JSON artifact location also respects CARGO_TARGET_DIR overrides.
    import json

    for line in completed.stdout.splitlines():
        message = json.loads(line)
        if (
            message.get("reason") == "compiler-artifact"
            and message["target"]["name"] == "python_video_verify"
            and message.get("executable")
        ):
            return Path(message["executable"])
    pytest.fail("Cargo did not report the python_video_verify executable")


def extract_video_records(video_path: Path, destination: Path, *, drop_every: int = 0):
    """Read the encoded MP4 itself, preserving the QR codes' binary payloads."""
    imageio_ffmpeg = pytest.importorskip("imageio_ffmpeg")
    zxingcpp = pytest.importorskip("zxingcpp")
    image = pytest.importorskip("PIL.Image")
    frames = imageio_ffmpeg.read_frames(str(video_path), pix_fmt="gray", bits_per_pixel=8)
    counts = []
    try:
        metadata = next(frames)
        with destination.open("wb") as output:
            for index, pixels in enumerate(frames):
                if drop_every and (index + 1) % drop_every == 0:
                    continue
                frame = image.frombytes("L", metadata["size"], pixels)
                codes = zxingcpp.read_barcodes(
                    frame,
                    formats=zxingcpp.BarcodeFormat.QRCode,
                    try_rotate=False,
                    try_invert=False,
                )
                counts.append(len(codes))
                for code in codes:
                    # .text would corrupt arbitrary binary data via transcoding.
                    payload = bytes(code.bytes)
                    assert payload[:3] == AF2_WIRE_PREFIX, "decoded a non-AF2 QR code"
                    output.write(struct.pack(">I", len(payload)))
                    output.write(payload)
    finally:
        frames.close()
    assert counts and sum(counts), "no AirFerry QR code could be read from the MP4"
    return metadata, counts


def recover_records(
    receiver: Path, records: Path, expected: Path, output: Path
) -> str:
    """Ingest every decoded frame, run the §13 gates, compare with EXPECTED."""
    completed = subprocess.run(
        [str(receiver), str(records), str(expected), str(output)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
        check=False,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    return completed.stdout


@pytest.mark.parametrize(
    ("compression", "qr_count", "payload"),
    [
        ("none", 1, random.Random(42).randbytes(16_384)),
        ("zstd", 1, b"Zstandard video QR interoperability\x00\xff\n" * 256),
        (
            "xz",
            4,
            b"AirFerry Python sender binary interoperability\x00\xff\x80\n" * 128,
        ),
        ("auto", 1, "中文文件内容与二进制校验\n".encode() * 128),
    ],
    ids=["raw-single", "zstd-single", "xz-four", "auto-unicode"],
)
def test_generated_mp4_recovers_original_file(
    tmp_path: Path, rust_receiver: Path, compression: str, qr_count: int, payload: bytes
):
    source = tmp_path / "测试文件.bin"
    source.write_bytes(payload)
    result = file_to_video(
        source,
        tmp_path / "transfer.mp4",
        fps=24,
        qr_count=qr_count,
        module_size=4,
        redundancy_pct=50,
        compression=compression,
    )
    assert result.original_size == len(payload)
    records = tmp_path / "decoded-qr-records.bin"
    metadata, counts = extract_video_records(result.path, records)
    assert tuple(metadata["size"]) == (result.width, result.height)
    assert metadata["fps"] == pytest.approx(24)
    assert len(counts) == result.frame_count
    # Every full video frame carries exactly qr_count codes; the final frame
    # may be short when the playlist length is not divisible by qr_count.
    assert all(count == qr_count for count in counts[:-1]), counts
    assert 1 <= counts[-1] <= qr_count
    recovered = tmp_path / "recovered.bin"
    recover_records(rust_receiver, records, source, recovered)
    assert recovered.read_bytes() == payload


def test_mp4_repair_symbols_recover_after_video_frame_loss(
    tmp_path: Path, rust_receiver: Path
):
    # Enough independent source symbols to exercise repair recovery, including
    # dropping source data frames. The bootstrap ROOT frames (×4) survive.
    payload = random.Random(12345).randbytes(32_768)
    source = tmp_path / "lossy-transfer.bin"
    source.write_bytes(payload)
    result = file_to_video(
        source,
        tmp_path / "lossy-transfer.mp4",
        qr_count=1,
        module_size=4,
        redundancy_pct=50,
        compression="none",
    )
    records = tmp_path / "surviving-qr-records.bin"
    _, counts = extract_video_records(result.path, records, drop_every=7)
    assert len(counts) < result.frame_count
    recovered = tmp_path / "recovered-after-loss.bin"
    recover_records(rust_receiver, records, source, recovered)
    assert recovered.read_bytes() == payload


@pytest.mark.slow
def test_large_compressible_original_uses_every_chunk_window(
    tmp_path: Path, rust_receiver: Path
):
    # 9 MiB of zeros with the default 8 MiB chunk size: two canonical chunks
    # (8 MiB + 1 MiB), both collapsing to a handful of Zstd symbols. Proves
    # the streamed staging path and per-chunk codecs at multi-chunk scale
    # without a giant video.
    original_size = 9 * 1024 * 1024
    source = tmp_path / "large-zero-file.bin"
    with source.open("wb") as output:
        output.truncate(original_size)
    result = file_to_video(
        source,
        tmp_path / "large-original.mp4",
        compression="zstd",
        redundancy_pct=50,
    )
    assert result.original_size == original_size
    assert result.chunk_count == 2
    records = tmp_path / "large-original-qr-records.bin"
    metadata, _ = extract_video_records(result.path, records)
    assert metadata["fps"] == pytest.approx(30)
    with records.open("rb") as stream:
        length = struct.unpack(">I", stream.read(4))[0]
        first = stream.read(length)
    assert first[:3] == AF2_WIRE_PREFIX
    assert first[3] in (1, 4), "expected ROOT or CONTROL_BUNDLE carrying ROOT"
    recovered = tmp_path / "large-original-recovered.bin"
    recover_records(rust_receiver, records, source, recovered)
    assert recovered.stat().st_size == original_size

    def sha256_file(path: Path) -> bytes:
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            while chunk := stream.read(1024 * 1024):
                digest.update(chunk)
        return digest.digest()

    assert sha256_file(recovered) == sha256_file(source)