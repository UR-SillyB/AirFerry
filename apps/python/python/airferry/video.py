"""Encode QR video offline, using filesystem paths chosen by the caller.

AF2 (AirFerry Protocol 2) adaptation of the v1 video pipeline: the native
sender now emits the §9.2 automatic playlist (Bootstrap + per-chunk source
and repair symbols, BLAKE3 identity, no segment descriptors), playback is
bounded by ``repeats`` full epochs, and every frame carries the same wire
payload area so a video frame always holds one fixed QR version.
"""

from __future__ import annotations

import errno
import json
import os
import shutil
import subprocess
import sys
import sysconfig
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlsplit
from urllib.request import url2pathname

import imageio_ffmpeg
from imageio_ffmpeg._definitions import FNAME_PER_PLATFORM
from PIL import Image, ImageOps

from ._native import (
    DEFAULT_CHUNK_RAW_SIZE,
    NativeTransfer,
    SENDER_PROFILES_JSON,
    recommended_chunk_raw_size,
)

SENDER_PROFILES = json.loads(SENDER_PROFILES_JSON)

#: AF2 wire payload area bounds (SPEC §5); the native layer re-checks them.
MIN_SYMBOL_SIZE = 256
MAX_SYMBOL_SIZE = 2400
# AF2 core treats the repair ratio as a percentage capped at 100 (the v1
# sender's 255-byte ceiling does not apply to the AF2 wire protocol).
MAX_REDUNDANCY = 100
MAX_REPEATS = 100


@dataclass(frozen=True)
class VideoProgress:
    frames_written: int
    total_frames: int
    #: Playlist position of the tiles emitted into the frame: ``None`` during
    #: bootstrap / manifest windows (the last chunk seen within the frame is
    #: reported in that case).
    chunk_index: int | None
    chunk_count: int
    #: 1-based broadcast epoch of the tiles emitted into the frame — never an
    #: epoch the playlist did not actually play.
    epoch: int


@dataclass(frozen=True)
class VideoResult:
    path: Path
    width: int
    height: int
    frame_count: int
    fps: int
    transfer_id_hex: str
    content_id_hex: str
    chunk_count: int
    original_size: int
    compression: str

    @property
    def duration(self) -> float:
        """Exact encoded duration in seconds."""
        return self.frame_count / self.fps


def _integer(name: str, value: int, minimum: int, maximum: int) -> None:
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or not minimum <= value <= maximum
    ):
        raise ValueError(f"{name} must be an integer in {minimum}..{maximum}")


def _filesystem_path(value: str | os.PathLike[str]) -> Path:
    """Accept ordinary OS paths and file URLs without storage-location policy."""
    raw = os.fspath(value)
    if isinstance(raw, str) and raw.lower().startswith("file:"):
        parsed = urlsplit(raw)
        location = parsed.path
        local_authority = parsed.netloc.lower() == "localhost"
        windows_drive = (
            len(location) >= 3 and location[0] == "/" and location[2] in (":", "|")
        )
        if parsed.netloc and not (
            local_authority and (os.name != "nt" or windows_drive)
        ):
            location = f"//{parsed.netloc}{location}"
        if location.startswith("//"):
            # UNC-style path. Python 3.14's url2pathname refuses
            # non-localhost file:// authorities, but all that is left here
            # is percent-decoding an already-normalized path.
            raw = unquote(location)
        else:
            raw = url2pathname(location)
    return Path(raw).absolute()


def _render(
    tiles: list[tuple[int, bytes]], qr_count: int, module_size: int, margin: int = 4, cell_side: int = 0
) -> Image.Image:
    """Compose rendered QR tiles into one grayscale video frame.

    Every AF2 frame of a session carries the same payload area, so all tiles
    share one QR version; a short final frame (playlist length not divisible
    by ``qr_count``) is padded with white tiles to keep the layout complete.
    """
    images = []
    for side, modules in tiles:
        tile = ImageOps.expand(
            Image.frombytes("L", (side, side), modules), border=margin, fill=255
        )
        tile = tile.resize(
            (tile.width * module_size, tile.height * module_size),
            Image.Resampling.NEAREST,
        )
        images.append(tile)
    if not images:
        raise RuntimeError("AF2 playlist produced no QR frames")
    if qr_count not in (1, 4, 6, 8) or len(images) > qr_count:
        raise ValueError("qr_count must be 1, 4, 6 or 8 and fit all tiles")
    columns = {1: 1, 4: 2, 6: 3, 8: 4}[qr_count]
    cell = max((cell_side + margin * 2) * module_size, max(tile.width for tile in images))
    width = cell * columns
    height = cell * (qr_count // columns)
    # H.264 yuv420p requires even dimensions. Leave absent tiles white.
    canvas = Image.new("L", (width + width % 2, height + height % 2), 255)
    for index, tile in enumerate(images):
        inset = (cell - tile.width) // 2
        canvas.paste(tile, ((index % columns) * cell + inset, (index // columns) * cell + inset))
    return canvas


class _FrameCanvas:
    """Reusable Pillow grayscale canvas that avoids ImageOps.expand and per-frame canvas allocs."""

    def __init__(self, qr_count: int, module_size: int, margin: int, cell_side: int, bottom_margin: int) -> None:
        if qr_count not in (1, 4, 6, 8):
            raise ValueError("qr_count must be 1, 4, 6 or 8")
        self.qr_count = qr_count
        self.columns = {1: 1, 4: 2, 6: 3, 8: 4}[qr_count]
        self.rows = qr_count // self.columns
        self.module_size = module_size
        self.margin = margin
        self.cell = (cell_side + margin * 2) * module_size
        raw_w = self.cell * self.columns
        raw_h = self.cell * self.rows + max(0, bottom_margin)
        self.width = raw_w + (raw_w % 2)
        self.height = raw_h + (raw_h % 2)
        self._canvas = Image.new("L", (self.width, self.height), 255)

    def render(self, tiles: list[tuple[int, bytes]]) -> bytes:
        if not tiles or len(tiles) > self.qr_count:
            raise ValueError("qr_count must fit all tiles")
        self._canvas.paste(255, (0, 0, self.width, self.height))
        ms = self.module_size
        cols = self.columns
        cell = self.cell
        margin_px = self.margin * ms
        for index, (side, modules) in enumerate(tiles):
            tile_w = (side + self.margin * 2) * ms
            inset = (cell - tile_w) // 2
            x0 = (index % cols) * cell + inset + margin_px
            y0 = (index // cols) * cell + inset + margin_px
            scaled = Image.frombytes("L", (side, side), modules).resize(
                (side * ms, side * ms),
                Image.Resampling.NEAREST,
            )
            self._canvas.paste(scaled, (x0, y0))
        return self._canvas.tobytes()


def _ffmpeg_command(
    executable: str, path: Path, width: int, height: int, fps: int
) -> list[str]:
    return [
        executable,
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-y",
        "-protocol_whitelist",
        "file,pipe",
        "-f",
        "rawvideo",
        "-pixel_format",
        "gray",
        "-video_size",
        f"{width}x{height}",
        "-framerate",
        str(fps),
        "-i",
        "pipe:0",
        "-an",
        "-c:v",
        "libx264",
        "-crf",
        "18",
        "-preset",
        "medium",
        "-tune",
        "stillimage",
        "-g",
        str(fps),
        "-bf",
        "0",
        "-color_range",
        "tv",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-protocol_whitelist",
        "file,pipe",
        "-f",
        "mp4",
        str(path),
    ]


def _platform_key() -> str:
    # platform.machine() calls socket.gethostname() on older Windows Python.
    # These OS/interpreter fields need neither socket APIs nor helper commands.
    if os.name == "nt":
        tag = sysconfig.get_platform().lower()
        if tag == "win-amd64":
            return "windows-x86_64"
        if tag == "win32":
            return "windows-i686"
        return "unsupported"
    machine = os.uname().machine.lower()
    architecture = {
        "x86_64": "x86_64",
        "amd64": "x86_64",
        "arm64": "aarch64",
        "aarch64": "aarch64",
    }.get(machine)
    system = {"darwin": "macos", "linux": "linux"}.get(sys.platform)
    return f"{system}-{architecture}" if system and architecture else "unsupported"


def _ffmpeg_executable() -> Path:
    # Use only the binary delivered during pip installation. No PATH/Conda
    # fallback and no IMAGEIO_FFMPEG_EXE override can launch a remote program.
    name = FNAME_PER_PLATFORM.get(_platform_key())
    if not name:
        raise RuntimeError(
            "No bundled FFmpeg for this platform; install a supported imageio-ffmpeg wheel"
        )
    path = Path(imageio_ffmpeg.__file__).parent / "binaries" / name
    if not path.is_file():
        raise FileNotFoundError(
            "Bundled FFmpeg is missing; reinstall the imageio-ffmpeg wheel"
        )
    return path


def _publish(temporary: Path, destination: Path, overwrite: bool) -> None:
    if overwrite:
        os.replace(temporary, destination)
    elif os.name == "nt":
        os.rename(temporary, destination)  # Windows rename fails if destination exists.
    else:
        try:
            os.link(temporary, destination)  # Atomic no-replace where supported.
        except OSError as error:
            if error.errno not in {
                errno.ENOTSUP,
                errno.EOPNOTSUPP,
                errno.EPERM,
                errno.ENOSYS,
                errno.EXDEV,
            }:
                raise
            # Network shares and some local filesystems do not support links.
            # Exclusive creation still prevents overwriting a concurrent writer.
            with temporary.open("rb") as source:
                output = destination.open("xb")
                try:
                    with output:
                        shutil.copyfileobj(source, output, length=1024 * 1024)
                except BaseException:
                    destination.unlink(missing_ok=True)
                    raise
        temporary.unlink()


def file_to_video(
    input_path: str | os.PathLike[str],
    output_path: str | os.PathLike[str],
    *,
    fps: int | None = None,
    qr_count: int | None = None,
    module_size: int = 4,
    symbol_size: int | None = None,
    redundancy_pct: int | None = None,
    code_mode: str | None = None,
    preset: str | None = None,
    repeats: int = 1,
    compression: str = "auto",
    chunk_raw_size: int | str | None = None,
    lead_in_seconds: float = 0.0,
    bottom_margin: int = 0,
    inline_fec: bool = False,
    overwrite: bool = False,
    progress: Callable[[VideoProgress], None] | None = None,
) -> VideoResult:
    """Convert one file to an AirFerry-compatible H.264 MP4 using offline codecs.

    Choose a shared ``preset`` (e.g. "phone") or set ``code_mode`` to
    "afgrid" or "qr". Explicit options override a preset. With neither,
    standard QR, 1440 B, 1 tile, 30 fps and 50% parity remain the defaults.

    Installation supplies the native encoder and FFmpeg. Compression, RaptorQ
    encoding, QR rendering and video encoding do not use online services or
    download runtime components. Input, output, and temporary storage use
    normal filesystem I/O, including network shares, mapped drives, symbolic
    links, and file URLs. Network storage may produce filesystem traffic
    independently of the offline encoding pipeline.

    ``compression`` selects the per-chunk codec policy: ``auto`` (balanced
    sender policy over RAW / Zstd Lv1 / Xz, strictly-smaller only), ``none``
    (forced RAW), ``zstd``, or ``xz``. The video contains ``repeats`` full
    AF2 epochs — Bootstrap, every chunk's source symbols plus the configured
    repair redundancy, and the between-epoch manifest recovery windows.
    Repeating an already-encoded video never adds distinct repair symbols.

    The output parent must exist. An existing output is preserved unless
    ``overwrite=True``; even then it is replaced only after FFmpeg succeeds.
    A progress callback may raise to cancel, leaving the old output intact.
    """
    if preset is not None and preset not in SENDER_PROFILES:
        raise ValueError("unknown sender preset")
    profile = SENDER_PROFILES.get(preset, {})
    fps = profile.get("fps", 30) if fps is None else fps
    qr_count = profile.get("multiQr", 1) if qr_count is None else qr_count
    code_mode = profile.get("codeMode", "qr") if code_mode is None else code_mode
    if code_mode not in ("qr", "afgrid"):
        raise ValueError("code_mode must be qr or afgrid")
    if symbol_size is None:
        default = SENDER_PROFILES["phone" if code_mode == "afgrid" else "qr"]
        symbol_size = profile.get("symbolSize", default["symbolSize"])
    if redundancy_pct is None:
        redundancy_pct = profile.get("redundancyPct", 50)
    margin = profile.get("quietZone", 4) or (2 if qr_count > 1 else 4)
    _integer("fps", fps, 1, 120)
    _integer("module_size", module_size, 1, 16)
    _integer("symbol_size", symbol_size, MIN_SYMBOL_SIZE, MAX_SYMBOL_SIZE)
    if symbol_size % 8:
        raise ValueError("symbol_size must be divisible by 8")
    _integer("redundancy_pct", redundancy_pct, 1, MAX_REDUNDANCY)
    _integer("repeats", repeats, 1, MAX_REPEATS)
    _integer("qr_count", qr_count, 1, 8)
    if qr_count not in (1, 4, 6, 8):
        raise ValueError("qr_count must be 1, 4, 6 or 8")
    if compression not in ("auto", "none", "zstd", "xz"):
        raise ValueError("compression must be auto, none, zstd, or xz")
    if lead_in_seconds < 0 or lead_in_seconds > 30:
        raise ValueError("lead_in_seconds must be in 0..30")
    _integer("bottom_margin", bottom_margin, 0, 1024)
    if progress is not None and not callable(progress):
        raise TypeError("progress must be callable")
    source = _filesystem_path(input_path)
    destination = _filesystem_path(output_path)
    if not source.is_file():
        raise FileNotFoundError(f"input is not a file: {source}")
    if destination.suffix.lower() != ".mp4":
        raise ValueError("output_path must have the .mp4 extension")
    if not destination.parent.is_dir():
        raise FileNotFoundError(
            f"output directory does not exist: {destination.parent}"
        )
    if source.resolve() == destination.resolve() or (
        destination.exists() and os.path.samefile(source, destination)
    ):
        raise ValueError("input and output must be different files")
    if os.path.lexists(destination) and not overwrite:
        raise FileExistsError(destination)
    if destination.is_dir():
        raise IsADirectoryError(destination)
    if chunk_raw_size is None:
        resolved_chunk_size = DEFAULT_CHUNK_RAW_SIZE
    elif chunk_raw_size == "auto":
        resolved_chunk_size = recommended_chunk_raw_size(source.stat().st_size)
    elif isinstance(chunk_raw_size, int) and not isinstance(chunk_raw_size, bool):
        resolved_chunk_size = chunk_raw_size
    else:
        raise ValueError("chunk_raw_size must be 'auto' or an integer byte size")
    executable_path = _ffmpeg_executable()
    # Playout payload rate for the balanced `auto` policy (SPEC §10.1):
    # frames per second × wire payload area T × QR codes per video frame.
    channel_bps = fps * symbol_size * qr_count
    transfer = NativeTransfer(
        source,
        compression,
        symbol_size,
        redundancy_pct,
        chunk_raw_size=resolved_chunk_size,
        repeats=repeats,
        channel_bps=channel_bps,
        code_mode=code_mode,
        inline_fec=inline_fec,
    )
    # Estimate video frames in O(1) for progress reporting instead of running
    # transfer.total_frames() (which would execute a full throwaway 2nd pass of
    # disk reads, Zstd/XZ compression, and RaptorQ matrix builds).
    lead_in_frames = round(lead_in_seconds * fps) if lead_in_seconds > 0 else 0
    est_wire_frames = max(6, transfer.estimated_frames * repeats)
    est_total_frames = max(fps, lead_in_frames + (est_wire_frames + qr_count - 1) // qr_count)
    # Keep the temporary MP4 on the destination filesystem for atomic commit.
    fd, temporary_name = tempfile.mkstemp(
        prefix=f".{destination.stem}-", suffix=".mp4", dir=destination.parent
    )
    os.close(fd)
    temporary = Path(temporary_name)
    process = None
    written = 0
    width = height = 0
    last_frame_bytes: bytes | None = None
    renderer: _FrameCanvas | None = None
    last_epoch = 1
    last_chunk: int | None = None
    try:
        with tempfile.TemporaryFile(mode="w+b") as errors:
            try:
                while True:
                    tiles = []
                    # Position of the tiles ACTUALLY emitted into this frame.
                    # The native sender flips `epoch` INSIDE the call that
                    # emits an epoch's final symbol, so reading
                    # `transfer.epoch`/`transfer.chunk_index` AFTER a pull
                    # describes the NEXT window: a repeats=1 video's final
                    # frame would claim epoch=2 with chunk_index=None — an
                    # epoch that never played. Record each tile's pre-pull
                    # position instead.
                    tile_epoch = 1
                    tile_chunk: int | None = None
                    frame_chunk: int | None = None
                    while len(tiles) < qr_count:
                        pre_epoch = transfer.epoch
                        pre_chunk = transfer.chunk_index
                        tile = transfer.next_qr()
                        if tile is None:
                            break
                        tiles.append(tile)
                        tile_epoch = pre_epoch
                        tile_chunk = pre_chunk
                        if pre_chunk is not None:
                            frame_chunk = pre_chunk
                    if not tiles:
                        break
                    # Control tiles have the largest wire length (two bytes
                    # more than compact symbols). A custom T can cross a
                    # matrix-size boundary. Pad, never scale or crop modules.
                    if renderer is None:
                        max_side = max(side for side, _ in tiles)
                        renderer = _FrameCanvas(qr_count, module_size, margin, max_side, bottom_margin)
                        width, height = renderer.width, renderer.height
                    if transfer.inline_small:
                        frame_chunk = 0
                        tiles.extend([tiles[-1]] * (qr_count - len(tiles)))
                    max_tile_w = max((side + margin * 2) * module_size for side, _ in tiles)
                    if max_tile_w > renderer.cell:
                        raise RuntimeError(
                            "QR dimensions changed within the transfer"
                        )
                    frame_view = renderer.render(tiles)
                    if process is None:
                        process = subprocess.Popen(
                            _ffmpeg_command(
                                str(executable_path),
                                temporary,
                                width,
                                height,
                                fps,
                            ),
                            stdin=subprocess.PIPE,
                            stdout=subprocess.DEVNULL,
                            stderr=errors,
                            creationflags=subprocess.CREATE_NO_WINDOW
                            if os.name == "nt"
                            else 0,
                        )
                        if lead_in_frames > 0:
                            # Emit calibration bootstrap frames so camera AF/AE locks before chunk 0.
                            lead_bytes = bytes(frame_view)
                            for _ in range(lead_in_frames):
                                process.stdin.write(lead_bytes)
                                written += 1
                                if progress is not None:
                                    progress(
                                        VideoProgress(
                                            written,
                                            max(est_total_frames, written),
                                            None,
                                            transfer.chunk_count,
                                            1,
                                        )
                                    )
                    last_frame_bytes = frame_view
                    last_epoch = min(tile_epoch, repeats)
                    last_chunk = tile_chunk if tile_chunk is not None else frame_chunk
                    process.stdin.write(frame_view)
                    written += 1
                    if progress is not None:
                        progress(
                            VideoProgress(
                                written,
                                max(est_total_frames, written),
                                last_chunk,
                                transfer.chunk_count,
                                last_epoch,
                            )
                        )
                if process is None or last_frame_bytes is None:
                    raise RuntimeError(
                        "AF2 playlist ended before any frame was produced"
                    )
                # Ensure >= 1.0s video duration so tiny InlineSmall files do not
                # flash past media players in 2 frames (0.067s) before camera lock.
                # Repeating a self-contained inline object should still
                # increase the requested display time (one second per loop).
                minimum = fps * repeats if transfer.inline_small else fps
                while written < minimum:
                    process.stdin.write(last_frame_bytes)
                    written += 1
                    if progress is not None:
                        progress(
                            VideoProgress(
                                written,
                                max(minimum, written),
                                last_chunk,
                                transfer.chunk_count,
                                last_epoch,
                            )
                        )
                process.stdin.close()
                returncode = process.wait()
                if returncode:
                    raise RuntimeError(f"FFmpeg exited with status {returncode}")
            except (BrokenPipeError, OSError, RuntimeError) as exc:
                if process is not None:
                    process.kill()
                    process.wait()
                errors.seek(0, os.SEEK_END)
                errors.seek(max(0, errors.tell() - 8192))
                detail = errors.read().decode("utf-8", errors="replace").strip()
                if detail:
                    raise RuntimeError(f"Video encoding failed: {detail}") from exc
                raise
        if written == 0 or temporary.stat().st_size == 0:
            raise RuntimeError("FFmpeg did not produce the complete video")
        _publish(temporary, destination, overwrite)
    finally:
        if process is not None:
            if process.poll() is None:
                process.kill()
            if process.stdin is not None and not process.stdin.closed:
                try:
                    process.stdin.close()
                except OSError:
                    pass
            process.wait()
        temporary.unlink(missing_ok=True)
    return VideoResult(
        destination,
        width,
        height,
        written,
        fps,
        transfer.transfer_id_hex,
        transfer.content_id_hex,
        transfer.chunk_count,
        transfer.original_size,
        transfer.compression,
    )