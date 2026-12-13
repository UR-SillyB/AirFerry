"""Offline AirFerry file-to-QR-video sender (AF2 wire protocol)."""

from importlib.metadata import PackageNotFoundError, version

from .video import VideoProgress, VideoResult, file_to_video

try:
    # Single source of truth: the Rust crate version (workspace-aligned via
    # `dynamic = ["version"]` in pyproject.toml).
    __version__ = version("airferry")
except PackageNotFoundError:  # pragma: no cover - source tree without install
    __version__ = "0.0.0"

__all__ = ["VideoProgress", "VideoResult", "__version__", "file_to_video"]