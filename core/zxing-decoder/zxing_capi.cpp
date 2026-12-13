#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>

#include "airferry_zxing_core.h"

#if defined(_WIN32)
#define AIRFERRY_ZXING_EXPORT __declspec(dllexport)
#else
#define AIRFERRY_ZXING_EXPORT __attribute__((visibility("default")))
#endif

namespace {
// Remember the most recent detected AF-Grid side length on this decoder thread so
// tracked 6+ tile decodes can skip guessing candidate dimensions.
thread_local int last_grid_side = 0;
thread_local int empty_tracked_streak = 0;
}  // namespace

extern "C" {

AIRFERRY_ZXING_EXPORT uint32_t airferry_zxing_abi_version()
{
    return 2;
}

AIRFERRY_ZXING_EXPORT int32_t airferry_zxing_track(
    int32_t* state, size_t words, int32_t op, int32_t count)
{
    return AirFerryZxing::TrackTiles(state, words, op, count);
}

AIRFERRY_ZXING_EXPORT int airferry_zxing_decode_multi_y_ex(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    const int32_t* hints,
    size_t hint_count,
    float margin_fraction,
    int32_t backlogged,
    int32_t allow_qr_fallback,
    uint8_t** out_buffer,
    size_t* out_len)
{
    if (out_buffer == nullptr || out_len == nullptr) {
        return 0;
    }
    *out_buffer = nullptr;
    *out_len = 0;

    try {
        const bool skip_qr = hint_count == 0 && allow_qr_fallback == 0 &&
                             last_grid_side > 0 && empty_tracked_streak < 2;
        const auto decoded = hint_count == 0
            ? AirFerryZxing::DecodeMultiFull(
                pixels, pixel_len, width, height, row_stride, !skip_qr)
            : AirFerryZxing::DecodeMultiRegions(
                pixels, pixel_len, width, height, row_stride,
                hints, hint_count, margin_fraction,
                hint_count >= 6 ? last_grid_side : 0,
                backlogged != 0);
        if (!decoded.empty()) {
            last_grid_side = decoded.front().grid_side;
            empty_tracked_streak = 0;
        } else if (skip_qr) {
            ++empty_tracked_streak;
        } else if (hint_count == 0 || ++empty_tracked_streak >= 3) {
            last_grid_side = 0;
            empty_tracked_streak = 0;
        }
        const std::vector<uint8_t> packed = AirFerryZxing::PackMultiResults(decoded);
        if (packed.empty()) {
            return 0;
        }
        auto* buffer = static_cast<uint8_t*>(std::malloc(packed.size()));
        if (buffer == nullptr) {
            return 0;
        }
        std::memcpy(buffer, packed.data(), packed.size());
        *out_buffer = buffer;
        *out_len = packed.size();
        return 1;
    } catch (...) {
        return 0;
    }
}

AIRFERRY_ZXING_EXPORT int airferry_zxing_decode_multi_y(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    const int32_t* hints,
    size_t hint_count,
    float margin_fraction,
    uint8_t** out_buffer,
    size_t* out_len)
{
    return airferry_zxing_decode_multi_y_ex(
        pixels, pixel_len, width, height, row_stride,
        hints, hint_count, margin_fraction, 0, 1, out_buffer, out_len);
}

AIRFERRY_ZXING_EXPORT void airferry_zxing_buffer_free(uint8_t* buffer)
{
    std::free(buffer);
}

}  // extern "C"
