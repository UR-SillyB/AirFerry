#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
fixture_dir=$(mktemp -d "${TMPDIR:-/tmp}/airferry-ios.XXXXXX")
# Retain fixtures on failure so CI/local failures are inspectable.
cargo run --locked -p transfer-engine --example ios_fixture -- "$fixture_dir"
cargo rustc --locked -p transfer-engine --lib --features cffi --crate-type staticlib

zxing_build="target/ios-zxing-host"
cmake_args=(
  -S "apps/ios/Native"
  -B "$zxing_build"
  -DCMAKE_BUILD_TYPE=Release
)
if [[ -f "core/zxing-decoder/build-wasm/_deps/zxing-src/.airferry-verified-source" ]]; then
  cmake_args+=("-DZXING_SRC_DIR=$PWD/core/zxing-decoder/build-wasm/_deps/zxing-src")
fi
cmake "${cmake_args[@]}"
jobs="$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"
cmake --build "$zxing_build" --config Release --target airferry_zxing -j "$jobs"

core_a="$(find "$zxing_build" -type f -name 'libairferry_zxing.a' | head -1)"
zxing_a="$(find "$zxing_build" -type f -name 'libZXing.a' | head -1)"
[[ -n "$core_a" && -n "$zxing_a" ]] || { echo 'missing host static libraries from CMake build' >&2; exit 1; }
/usr/bin/libtool -static -o "$zxing_build/libairferry_zxing_merged.a" "$core_a" "$zxing_a"

swiftc -import-objc-header apps/ios/Native/AirFerry.h \
  apps/ios/AirFerry/QRBytes.swift \
  apps/ios/AirFerry/ZxingDecoder.swift \
  apps/ios/AirFerry/Receiver.swift \
  apps/ios/Integration/main.swift \
  -L target/debug -ltransfer_engine \
  "$zxing_build/libairferry_zxing_merged.a" -lc++ \
  -o "$fixture_dir/integration"
"$fixture_dir/integration" "$fixture_dir"
rm -rf "$fixture_dir"
