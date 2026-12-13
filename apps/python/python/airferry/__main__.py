"""Command-line file-to-video conversion."""

from __future__ import annotations

import argparse
import sys

from . import __version__, file_to_video
from .video import SENDER_PROFILES


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Convert a file to an AirFerry QR video using offline codecs."
    )
    parser.add_argument("--version", action="version", version=__version__)
    parser.add_argument("input", help="input filesystem path or file URL")
    parser.add_argument("output", help="output .mp4 path")
    parser.add_argument("--preset", choices=tuple(SENDER_PROFILES))
    parser.add_argument("--code-mode", choices=("afgrid", "qr"))
    parser.add_argument("--fps", type=int)
    parser.add_argument("--qr-count", type=int, choices=(1, 4, 6, 8))
    parser.add_argument("--module-size", type=int, default=4)
    parser.add_argument("--symbol-size", type=int)
    parser.add_argument("--redundancy-pct", type=int)
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument(
        "--compression", choices=("auto", "none", "zstd", "xz"), default="auto"
    )
    parser.add_argument(
        "--chunk-size",
        help="chunk raw size: 'auto' or MiB integer/suffix (e.g. 1m, 4m, 8m)",
    )
    parser.add_argument(
        "--lead-in-sec",
        type=float,
        default=0.0,
        help="repeat bootstrap frame at video head for AF/AE lock (0..30s)",
    )
    parser.add_argument(
        "--bottom-margin",
        type=int,
        default=0,
        help="extra bottom margin pixels to clear player controls (0..1024)",
    )
    parser.add_argument(
        "--inline-fec",
        action="store_true",
        help="enable inline RaptorQ FEC parity frames on small objects",
    )
    parser.add_argument("--overwrite", action="store_true")
    args = parser.parse_args(argv)
    chunk_arg: int | str | None = None
    if args.chunk_size is not None:
        raw_cs = args.chunk_size.strip().lower()
        if raw_cs == "auto":
            chunk_arg = "auto"
        elif raw_cs.endswith("m") and raw_cs[:-1].isdigit():
            chunk_arg = int(raw_cs[:-1]) << 20
        else:
            try:
                chunk_arg = int(raw_cs)
            except ValueError as exc:
                parser.error(f"invalid --chunk-size: {args.chunk_size}")
                raise SystemExit(2) from exc
    try:
        result = file_to_video(
            args.input,
            args.output,
            preset=args.preset,
            code_mode=args.code_mode,
            fps=args.fps,
            qr_count=args.qr_count,
            module_size=args.module_size,
            symbol_size=args.symbol_size,
            redundancy_pct=args.redundancy_pct,
            repeats=args.repeats,
            compression=args.compression,
            chunk_raw_size=chunk_arg,
            lead_in_seconds=args.lead_in_sec,
            bottom_margin=args.bottom_margin,
            inline_fec=args.inline_fec,
            overwrite=args.overwrite,
        )
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"airferry: {exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("airferry: cancelled", file=sys.stderr)
        return 130
    print(
        f"{result.path} ({result.width}x{result.height}, {result.frame_count} frames, {result.duration:.2f}s, "
        f"{result.chunk_count} chunks, transfer {result.transfer_id_hex})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())