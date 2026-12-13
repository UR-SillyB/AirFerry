#!/usr/bin/env bash
# Build the self-compiled ZXing-C++ → WASM fast decoder (M3 fast path) and copy
# it into apps/web/src/fastzxing/ so the web/ext builds bundle it.
#
# Prereqs:
#   - Emscripten installed & on PATH (e.g. `source ~/emsdk/emsdk_env.sh`)
#   - Network for the first SHA-256-verified zxing-cpp source archive download
#
# Usage:
#   ./scripts/build-fastzxing.sh
#   # reuse the Android build cache's zxing-src (no re-download):
#   ./scripts/build-fastzxing.sh --use-cache
set -euo pipefail
cd "$(dirname "$0")/.."

HERE="$(pwd)"
SRC="$HERE/core/zxing-decoder"
OUT="$HERE/apps/web/src/fastzxing"
BUILD="$SRC/build-wasm"

if ! command -v emcc >/dev/null 2>&1; then
  echo "error: emcc not found. Activate Emscripten first (source ~/emsdk/emsdk_env.sh)." >&2
  exit 1
fi

EXTRA_CMAKE=()
if [[ "${1:-}" == "--use-cache" ]]; then
  # 复用 Android .cxx 缓存里的 zxing-cpp 源码树。注意：.cxx 下的哈希目录名
  # （如 Debug/<hash>/arm64-v8a）随 AGP/机器变化，绝不硬编码具体哈希路径——
  # 直接 find 任意 */zxing-src/CMakeLists.txt；命中后由 zxing-source.cmake 的
  # .airferry-verified-source 戳（commit + 归档 SHA-256）验证同一性，
  # 验不过会拒绝编译而不是静默用旧源码。
  CACHE_SRC=""
  CACHE_CMAKE="$(find "$HERE/apps/scanner/app/.cxx" -type f -path '*/zxing-src/CMakeLists.txt' 2>/dev/null | head -1 || true)"
  if [[ -n "$CACHE_CMAKE" ]]; then
    CACHE_SRC="$(dirname "$CACHE_CMAKE")"
  fi
  if [[ -n "$CACHE_SRC" && -f "$CACHE_SRC/CMakeLists.txt" ]]; then
    EXTRA_CMAKE=("-DZXING_SRC_DIR=$CACHE_SRC")
    echo "using cached zxing-cpp source: $CACHE_SRC"
  else
    echo "cache not found; will FetchContent download the pinned zxing-cpp archive" >&2
  fi
fi

echo "== configure (emcmake) =="
# Unconditionally wipe CMake configure cache files: on CI, the restored
# `build-wasm` cache tree retains the previous runner's temporary emsdk paths
# (which causes CMake 3.31+ to fail finding em++). Wiping CMakeCache.txt and
# CMakeFiles/ forces a fresh 1-second configure while preserving the expensive
# downloaded `_deps/` zxing-cpp source tree.
rm -rf "$BUILD/CMakeCache.txt" "$BUILD/CMakeFiles" "$BUILD/CopyOfCMakeCache.txt"
# `${EXTRA_CMAKE[@]+"${EXTRA_CMAKE[@]}"}` — expanding a possibly-empty array
# under `set -u` errors on macOS's stock bash 3.2 ("unbound variable"); the
# guard expands to nothing when the array is empty.
emcmake cmake -S "$SRC" -B "$BUILD" -DCMAKE_BUILD_TYPE=Release ${EXTRA_CMAKE[@]+"${EXTRA_CMAKE[@]}"}

echo "== build =="
# 并行度：nproc（GNU）→ getconf（POSIX/macOS）→ sysctl（macOS 兼容）→ 4。
# 只用 sysctl 会让 Linux CI 永远拿不到核数（sysctl 不存在时静默回退 -j4）。
JOBS="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"
emmake cmake --build "$BUILD" -j"$JOBS"

echo "== link =="
mkdir -p "$OUT"
"$SRC/link-wasm.sh" "$BUILD" "$OUT"
node "$HERE/scripts/fastzxing-fingerprint.mjs" write "$OUT"

# Post-build integrity gate: the web receiver is FAST-only (the zxing-wasm
# fallback was removed), so a truncated/zero-byte artifact must fail HERE
# instead of at page load. Check both files exist, are non-trivially sized,
# and that the JS module really references the exported decoder entrypoint.
echo "== verify =="
for f in airferry_zxing.js airferry_zxing.wasm SOURCE.sha256; do
  if [[ ! -s "$OUT/$f" ]]; then
    echo "error: $OUT/$f missing or empty" >&2
    exit 1
  fi
done
if ! grep -q "_airferry_wasm_decode_multi_y" "$OUT/airferry_zxing.js"; then
  echo "error: airferry_zxing.js does not export _airferry_wasm_decode_multi_y" >&2
  exit 1
fi
if ! grep -q "_airferry_wasm_track" "$OUT/airferry_zxing.js"; then
  echo "error: FAST tracking ABI missing" >&2
  exit 1
fi
for view in HEAPU8 HEAPU32 HEAP32; do
  if ! grep -q "Module\[\"$view\"\]" "$OUT/airferry_zxing.js"; then
    echo "error: airferry_zxing.js does not export Module[\"$view\"] (check link-wasm.sh EXPORTED_RUNTIME_METHODS)" >&2
    exit 1
  fi
done
echo "FAST ZXing artifacts verified (js + wasm, decoder + HEAPU8/HEAPU32/HEAP32 exports present)"

echo "== done =="
ls -la "$OUT"
