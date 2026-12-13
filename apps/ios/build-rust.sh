#!/bin/bash
set -euo pipefail
export PATH="$HOME/.cargo/bin:/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:$PATH"
cd "$(dirname "$0")/../.."

platform="${PLATFORM_NAME:-iphoneos}"
case "$platform" in
  iphoneos)
    rust_target=aarch64-apple-ios
    cmake_arch=arm64
    ;;
  iphonesimulator)
    case "${NATIVE_ARCH_ACTUAL:-arm64}" in
      arm64)
        rust_target=aarch64-apple-ios-sim
        cmake_arch=arm64
        ;;
      *)
        rust_target=x86_64-apple-ios
        cmake_arch=x86_64
        ;;
    esac ;;
  *) echo 'Unsupported Apple platform' >&2; exit 1 ;;
esac

out_dir="apps/ios/Native/$platform"
mkdir -p "$out_dir"

rustup target add "$rust_target"
# cargo's --crate-type overrides the library output without changing the WASM/Android builds.
cargo rustc --locked -p transfer-engine --lib --release --features cffi --target "$rust_target" --crate-type staticlib
cp "target/$rust_target/release/libtransfer_engine.a" "$out_dir/"

# Build FAST ZXing-C++ + AF-Grid decoder for the exact same Apple SDK and arch.
command -v cmake >/dev/null 2>&1 || { echo 'cmake is required to build airferry_zxing for iOS' >&2; exit 1; }
zxing_build="target/ios-zxing-${platform}-${cmake_arch}"
cmake_args=(
  -S "apps/ios/Native"
  -B "$zxing_build"
  -DCMAKE_BUILD_TYPE=Release
  -DCMAKE_SYSTEM_NAME=iOS
  -DCMAKE_OSX_SYSROOT="$platform"
  -DCMAKE_OSX_ARCHITECTURES="$cmake_arch"
  -DCMAKE_OSX_DEPLOYMENT_TARGET=16.0
)
if [[ -f "core/zxing-decoder/build-wasm/_deps/zxing-src/.airferry-verified-source" ]]; then
  cmake_args+=("-DZXING_SRC_DIR=$PWD/core/zxing-decoder/build-wasm/_deps/zxing-src")
fi
cmake "${cmake_args[@]}"
jobs="$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"
cmake --build "$zxing_build" --config Release --target airferry_zxing -j "$jobs"

core_a="$(find "$zxing_build" -type f -name 'libairferry_zxing.a' | head -1)"
zxing_a="$(find "$zxing_build" -type f -name 'libZXing.a' | head -1)"
[[ -n "$core_a" && -n "$zxing_a" ]] || { echo 'missing static libraries from CMake build' >&2; exit 1; }
/usr/bin/libtool -static -o "$out_dir/libairferry_zxing.a" "$core_a" "$zxing_a"
