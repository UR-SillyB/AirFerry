// AirFerry WASM decoder: ZXing-C++ compiled to WebAssembly (M3 fast path).
//
// Exposes a luminance (Y-plane) multi-code decode entry point to the browser's
// decode worker, mirroring core/zxing-decoder/airferry_zxing_core.cpp (which is
// pure C++ and used by Windows). Feeding the Y plane directly (1 byte/pixel)
// skips the RGBA→grey conversion zxing-wasm performs internally and cuts the
// per-frame data by 4×. The packed wire layout is identical to PackMultiResults,
// so the web worker parses the same format as Windows/Android:
//   [u32 count LE][u32 payload_len LE][payload][4*s32 bbox LE]...
//
// Compiled with Emscripten as a STANDALONE_WASM module; JS drives it by calling
// the exported `malloc`/`free` and these functions (see CMakeLists.txt / build).
//
// ABI version lets the web worker detect this module and fall back to
// zxing-wasm when the self-built module is missing/failed to load.

#include "airferry_zxing_core.h"

#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>

namespace {
int wasm_last_grid_side = 0;
int wasm_empty_streak = 0;

uint8_t* PackWasmResults(
    const std::vector<AirFerryZxing::DecodeResult>& results,
    size_t* out_len)
{
    const std::vector<uint8_t> packed = AirFerryZxing::PackMultiResults(results);
    if (packed.empty()) {
        return nullptr;
    }
    auto* buffer = static_cast<uint8_t*>(std::malloc(packed.size()));
    if (buffer == nullptr) {
        return nullptr;
    }
    std::memcpy(buffer, packed.data(), packed.size());
    *out_len = packed.size();
    return buffer;
}
}  // namespace

extern "C" {

// Decode all QR codes in a full-frame Y (luminance) plane and return a malloc'd
// buffer in PackMultiResults wire layout, or nullptr when nothing was decoded.
// `out_len` receives the buffer size. Free with airferry_wasm_free().
__attribute__((used)) uint8_t* airferry_wasm_decode_multi_y_ex(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    int32_t allow_qr_fallback,
    size_t* out_len)
{
    if (out_len == nullptr) {
        return nullptr;
    }
    *out_len = 0;
    try {
        // When locked on AF-Grid under load, avoid a slow ZXing QR fallback on a
        // single blurry frame; two consecutive empty full scans clear the hint so a
        // sender mode switch still recovers cleanly.
        const bool skip_qr =
            allow_qr_fallback == 0 && wasm_last_grid_side > 0 && wasm_empty_streak < 2;
        const auto results = AirFerryZxing::DecodeMultiFull(
            pixels, pixel_len, width, height, row_stride, !skip_qr);
        if (!results.empty()) {
            wasm_last_grid_side = results.front().grid_side;
            wasm_empty_streak = 0;
        } else if (skip_qr) {
            ++wasm_empty_streak;
        } else {
            wasm_last_grid_side = 0;
            wasm_empty_streak = 0;
        }
        return PackWasmResults(results, out_len);
    } catch (...) {
        return nullptr;
    }
}

__attribute__((used)) uint8_t* airferry_wasm_decode_multi_y(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    size_t* out_len)
{
    return airferry_wasm_decode_multi_y_ex(
        pixels, pixel_len, width, height, row_stride, 1, out_len);
}

// Tracked-region hot path (the web mirror of Android/Windows
// QrDecodePool::decodeMultiYTracked): decode only the expanded windows around
// the caller's last-known per-code bboxes instead of scanning the full frame.
// `hints` is a packed array of `hint_count` × 4 int32 {minX,minY,maxX,maxY} in
// full-frame pixel coords; `margin_fraction` expands each window (0.35 like
// the native tracker). Same packed wire layout as above — returned bboxes are
// in FULL-frame coords, ready to feed the tracker's nearest-slot update.
__attribute__((used)) uint8_t* airferry_wasm_decode_regions_y_ex(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    const int32_t* hints,
    size_t hint_count,
    float margin_fraction,
    int32_t backlogged,
    size_t* out_len)
{
    if (out_len == nullptr) {
        return nullptr;
    }
    *out_len = 0;
    try {
        const auto results = AirFerryZxing::DecodeMultiRegions(
            pixels, pixel_len, width, height, row_stride,
            hints, hint_count, margin_fraction,
            hint_count >= 6 ? wasm_last_grid_side : 0,
            backlogged != 0);
        if (!results.empty()) {
            wasm_last_grid_side = results.front().grid_side;
            wasm_empty_streak = 0;
        } else if (++wasm_empty_streak >= 3) {
            wasm_last_grid_side = 0;
            wasm_empty_streak = 0;
        }
        return PackWasmResults(results, out_len);
    } catch (...) {
        return nullptr;
    }
}

__attribute__((used)) uint8_t* airferry_wasm_decode_regions_y(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    const int32_t* hints,
    size_t hint_count,
    float margin_fraction,
    size_t* out_len)
{
    return airferry_wasm_decode_regions_y_ex(
        pixels, pixel_len, width, height, row_stride,
        hints, hint_count, margin_fraction, 0, out_len);
}

__attribute__((used)) void airferry_wasm_free(void* ptr)
{
    std::free(ptr);
}

__attribute__((used)) uint32_t airferry_wasm_abi_version()
{
    return 2;
}

__attribute__((used)) int32_t airferry_wasm_track(
    int32_t* state, size_t words, int32_t op, int32_t count)
{
    return AirFerryZxing::TrackTiles(state, words, op, count);
}

}  // extern "C"
