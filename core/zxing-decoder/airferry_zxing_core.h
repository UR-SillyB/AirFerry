#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <vector>

namespace AirFerryZxing {

inline constexpr size_t MaxTrackedCodes = 18;

// FAST ABI 2. Callers own a zeroed array of TrackingWords int32 values:
// [count, healthy, misses, partial, shrink, frame, 18 current + 18 input boxes].
// op 0 = next plan (returns 1 for full), 1/2 = ROI/full result,
// 3 = rebase hints. Updates return the slot count. Invalid input returns -1.
inline constexpr size_t TrackingWords = 6 + 8 * MaxTrackedCodes;
int TrackTiles(int32_t* state, size_t words, int32_t op, int32_t count) noexcept;

using Bbox = std::array<int32_t, 4>;

struct DecodeResult {
    std::vector<uint8_t> payload;
    Bbox bbox;
    int grid_side = 0; // Worker-local AF-Grid hint only, never serialized.
};

bool ValidLuminanceGeometry(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride) noexcept;

std::optional<DecodeResult> DecodeOneFull(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride);

std::optional<DecodeResult> DecodeOneRegion(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    int32_t x,
    int32_t y,
    int32_t side);

std::vector<DecodeResult> DecodeMultiFull(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    bool allow_qr_fallback = true,
    bool known_qr = false);

std::vector<DecodeResult> DecodeMultiRegions(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    const int32_t* hints,
    size_t hint_count,
    float margin_fraction,
    int grid_side = 0,
    bool backlogged = false,
    bool known_qr = false);

// Wire layout shared by JNI and the Windows C ABI:
// [u32 count LE][u32 payload_len LE][payload][4*s32 bbox LE]...
std::vector<uint8_t> PackMultiResults(const std::vector<DecodeResult>& results);

}  // namespace AirFerryZxing
