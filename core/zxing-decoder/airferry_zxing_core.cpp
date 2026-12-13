#include "airferry_zxing_core.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <utility>

#include "BarcodeFormat.h"
#include "ImageView.h"
#include "ReadBarcode.h"

namespace AirFerryZxing {
namespace {

template <typename Bytes>
bool IsAf2Payload(const Bytes& bytes)
{
    if (bytes.size() < 20 || bytes[0] != 'A' || bytes[1] != 'F' || bytes[2] != 2) {
        return false;
    }
    const uint8_t type = bytes[3];
    if (type == 6) {
        return bytes.size() >= 20;
    }
    return ((type >= 1 && type <= 5) || type == 7) && bytes.size() >= 30;
}

template <typename Bytes>
bool IsAf1LegacyPayload(const Bytes& bytes)
{
    return bytes.size() >= 64 && bytes[0] == 'E' && bytes[1] == 'T' && bytes[2] == 1;
}

// ── High-Speed Optical Grid (`AF-Grid` v1 / `AFG1`) Auto-Decoder ────────────
// Matches `core/qr-protocol/src/af_grid.rs` bit-for-bit:
//   - 4 corner 7x7 fiducials: TL/TR/BL = 1:1:3:1:1 dark-center, BR = 1:2:1:2:1 hollow-dot
//   - Perimeter timing tracks on row/col 6 and N-7
//   - 2x 16-byte RS(16,10) protected header + interleaved RS(255,239) payload
//   - Checkerboard mask `((r + c) & 1) == 0`
namespace AfGrid {

constexpr uint8_t kMagic0 = 'A';
constexpr uint8_t kMagic1 = 'G';
constexpr uint8_t kVersion1 = 1;
constexpr uint8_t kVersion2 = 2;
constexpr int kMinSide = 33;
constexpr int kMaxSide = 177;
constexpr int kCenterMinSide = 105;
constexpr size_t kHeaderRaw = 10;
constexpr size_t kHeaderParity = 6;
constexpr size_t kHeaderTotal = 16;
constexpr size_t kHeaderCopies = 2;
constexpr size_t kMaxRsParity = 48;

struct GfTables {
    uint8_t exp[512]{};
    uint8_t log[256]{};
    GfTables() {
        uint16_t x = 1;
        for (int i = 0; i < 255; ++i) {
            exp[i] = static_cast<uint8_t>(x);
            exp[i + 255] = static_cast<uint8_t>(x);
            log[x] = static_cast<uint8_t>(i);
            x <<= 1;
            if (x & 0x100) x ^= 0x11D;
        }
        exp[510] = exp[0];
        exp[511] = exp[1];
    }
};

inline const GfTables& Gf() {
    static const GfTables tables;
    return tables;
}

inline uint8_t GfMul(uint8_t a, uint8_t b) {
    if (a == 0 || b == 0) return 0;
    const auto& t = Gf();
    return t.exp[static_cast<int>(t.log[a]) + static_cast<int>(t.log[b])];
}

inline uint8_t GfDiv(uint8_t a, uint8_t b) {
    if (a == 0) return 0;
    const auto& t = Gf();
    return t.exp[static_cast<int>(t.log[a]) + 255 - static_cast<int>(t.log[b])];
}

inline uint16_t Crc16Ccitt(const uint8_t* data, size_t len) {
    uint16_t crc = 0xFFFF;
    for (size_t i = 0; i < len; ++i) {
        crc ^= static_cast<uint16_t>(data[i]) << 8;
        for (int b = 0; b < 8; ++b) {
            crc = (crc & 0x8000) ? static_cast<uint16_t>((crc << 1) ^ 0x1021)
                                 : static_cast<uint16_t>(crc << 1);
        }
    }
    return crc;
}

// Systematic RS(n, n - nsym) decoder over GF(256) with roots alpha^0..alpha^(nsym-1).
// Returns true if codeword is valid or successfully corrected in place.
bool RsDecodeInPlace(uint8_t* cw, size_t n, size_t nsym) {
    if (n <= nsym || n > 255 || nsym == 0 || nsym > kMaxRsParity) return false;
    const auto& gf = Gf();

    uint8_t synd[kMaxRsParity]{};
    bool has_err = false;
    for (size_t i = 0; i < nsym; ++i) {
        uint8_t s = 0;
        const uint8_t root = gf.exp[i];
        for (size_t j = 0; j < n; ++j) {
            s = GfMul(s, root) ^ cw[j];
        }
        synd[i] = s;
        if (s != 0) has_err = true;
    }
    if (!has_err) return true;

    // Berlekamp-Massey for error locator polynomial C(x)
    uint8_t C[kMaxRsParity + 1]{};
    uint8_t B[kMaxRsParity + 1]{};
    C[0] = 1;
    B[0] = 1;
    size_t L = 0;
    size_t m = 1;
    uint8_t b_val = 1;
    for (size_t r = 0; r < nsym; ++r) {
        uint8_t d = synd[r];
        for (size_t i = 1; i <= L; ++i) {
            d ^= GfMul(C[i], synd[r - i]);
        }
        if (d == 0) {
            ++m;
        } else {
            uint8_t T[kMaxRsParity + 1];
            std::copy(std::begin(C), std::end(C), std::begin(T));
            const uint8_t coef = GfDiv(d, b_val);
            for (size_t i = 0; i + m <= nsym; ++i) {
                C[i + m] ^= GfMul(coef, B[i]);
            }
            if (2 * L <= r) {
                L = r + 1 - L;
                std::copy(std::begin(T), std::end(T), std::begin(B));
                b_val = d;
                m = 1;
            } else {
                ++m;
            }
        }
    }
    if (L == 0 || L * 2 > nsym) return false;

    // Chien search for error locations
    size_t err_pos[kMaxRsParity]{};
    size_t found = 0;
    for (size_t i = 0; i < n; ++i) {
        // Test x = alpha^(-(n - 1 - i)) = alpha^(255 - (n - 1 - i))
        const int pow = static_cast<int>(n - 1 - i);
        const uint8_t x_inv = gf.exp[(255 - (pow % 255)) % 255];
        uint8_t sum = C[0];
        uint8_t x_pow = x_inv;
        for (size_t j = 1; j <= L; ++j) {
            sum ^= GfMul(C[j], x_pow);
            x_pow = GfMul(x_pow, x_inv);
        }
        if (sum == 0) {
            if (found >= L) return false;
            err_pos[found++] = i;
        }
    }
    if (found != L) return false;

    // Error evaluator polynomial Omega(x) = (S(x) * C(x)) mod x^nsym
    uint8_t omega[kMaxRsParity]{};
    for (size_t i = 0; i < nsym; ++i) {
        uint8_t val = 0;
        for (size_t j = 0; j <= L && j <= i; ++j) {
            val ^= GfMul(C[j], synd[i - j]);
        }
        omega[i] = val;
    }

    // Forney algorithm (roots start at alpha^0, so fcr = 0 => mag = X_k * Omega(X_k^-1) / C'(X_k^-1))
    for (size_t k = 0; k < L; ++k) {
        const size_t pos = err_pos[k];
        const int pow = static_cast<int>(n - 1 - pos);
        const uint8_t X = gf.exp[pow % 255];
        const uint8_t X_inv = gf.exp[(255 - (pow % 255)) % 255];

        uint8_t num = 0;
        uint8_t xp = 1;
        for (size_t i = 0; i < L; ++i) {
            num ^= GfMul(omega[i], xp);
            xp = GfMul(xp, X_inv);
        }
        // Formal derivative C'(x) in GF(2^m): odd-indexed terms only
        uint8_t den = 0;
        uint8_t x2 = GfMul(X_inv, X_inv);
        xp = 1;
        for (size_t i = 1; i <= L; i += 2) {
            den ^= GfMul(C[i], xp);
            xp = GfMul(xp, x2);
        }
        if (den == 0) return false;
        const uint8_t mag = GfMul(X, GfDiv(num, den));
        cw[pos] ^= mag;
    }

    // Re-verify all syndromes are zero
    for (size_t i = 0; i < nsym; ++i) {
        uint8_t s = 0;
        const uint8_t root = gf.exp[i];
        for (size_t j = 0; j < n; ++j) {
            s = GfMul(s, root) ^ cw[j];
        }
        if (s != 0) return false;
    }
    return true;
}

inline bool IsFunctionModule(int n, int r, int c, bool has_center = false) {
    const bool top = r < 8;
    const bool bottom = r >= n - 8;
    const bool left = c < 8;
    const bool right = c >= n - 8;
    if ((top || bottom) && (left || right)) return true;
    if (r == 6 || r == n - 7 || c == 6 || c == n - 7) return true;
    if (has_center) {
        const int mid = n / 2;
        if (r >= mid - 2 && r <= mid + 2 && c >= mid - 2 && c <= mid + 2) return true;
    }
    return false;
}

struct Point2f {
    double x = 0.0;
    double y = 0.0;
};

struct Homography {
    double m[9]{};

    inline Point2f Map(double u, double v) const {
        const double w = m[6] * u + m[7] * v + m[8];
        if (std::abs(w) < 1e-12) return {0.0, 0.0};
        return {(m[0] * u + m[1] * v + m[2]) / w, (m[3] * u + m[4] * v + m[5]) / w};
    }
};

// Compute projective homography mapping 4 source points (u,v) -> 4 destination points (x,y).
bool ComputeHomography(const Point2f src[4], const Point2f dst[4], Homography& H) {
    double A[8][9]{};
    for (int i = 0; i < 4; ++i) {
        const double u = src[i].x, v = src[i].y;
        const double x = dst[i].x, y = dst[i].y;
        A[2 * i][0] = u;  A[2 * i][1] = v;  A[2 * i][2] = 1.0;
        A[2 * i][6] = -u * x; A[2 * i][7] = -v * x; A[2 * i][8] = x;

        A[2 * i + 1][3] = u;  A[2 * i + 1][4] = v;  A[2 * i + 1][5] = 1.0;
        A[2 * i + 1][6] = -u * y; A[2 * i + 1][7] = -v * y; A[2 * i + 1][8] = y;
    }
    for (int col = 0; col < 8; ++col) {
        int piv = col;
        for (int row = col + 1; row < 8; ++row) {
            if (std::abs(A[row][col]) > std::abs(A[piv][col])) piv = row;
        }
        if (std::abs(A[piv][col]) < 1e-10) return false;
        if (piv != col) {
            for (int k = col; k < 9; ++k) std::swap(A[col][k], A[piv][k]);
        }
        const double inv = 1.0 / A[col][col];
        for (int k = col; k < 9; ++k) A[col][k] *= inv;
        for (int row = 0; row < 8; ++row) {
            if (row == col) continue;
            const double f = A[row][col];
            for (int k = col; k < 9; ++k) A[row][k] -= f * A[col][k];
        }
    }
    for (int i = 0; i < 8; ++i) H.m[i] = A[i][8];
    H.m[8] = 1.0;
    return true;
}

inline uint8_t SampleLum(const ZXing::ImageView& view, double x, double y) {
    const int ix = std::clamp(static_cast<int>(std::lround(x)), 0, view.width() - 1);
    const int iy = std::clamp(static_cast<int>(std::lround(y)), 0, view.height() - 1);
    return view.data()[static_cast<size_t>(iy) * view.rowStride() + ix];
}

inline int SampleLumBilinear(const ZXing::ImageView& view, double x, double y) {
    const double cx = std::clamp(x, 0.0, static_cast<double>(view.width() - 1));
    const double cy = std::clamp(y, 0.0, static_cast<double>(view.height() - 1));
    const int x0 = static_cast<int>(std::floor(cx));
    const int y0 = static_cast<int>(std::floor(cy));
    const int x1 = std::min(x0 + 1, view.width() - 1);
    const int y1 = std::min(y0 + 1, view.height() - 1);
    const double fx = cx - x0;
    const double fy = cy - y0;
    const uint8_t* r0 = view.data() + static_cast<size_t>(y0) * view.rowStride();
    const uint8_t* r1 = view.data() + static_cast<size_t>(y1) * view.rowStride();
    const double top = r0[x0] * (1.0 - fx) + r0[x1] * fx;
    const double bot = r1[x0] * (1.0 - fx) + r1[x1] * fx;
    return static_cast<int>(std::lround(top * (1.0 - fy) + bot * fy));
}

// Local adaptive binarization grid (16x16 pixel blocks with 3x3 smoothing,
// mirroring ZXing's HybridBinarizer). Immune to dark room bezels around a bright
// monitor, screen glare gradients, and phone exposure shifts.
struct HybridBlockGrid {
    static constexpr int kShift = 4; // 16x16 blocks
    static constexpr int kBlock = 1 << kShift;
    int ox = 0;
    int oy = 0;
    int bw = 0;
    int bh = 0;
    std::vector<uint8_t> thresh;

    void Build(const ZXing::ImageView& view, int x0, int y0, int x1, int y1) {
        ox = std::clamp(x0, 0, view.width() - 1);
        oy = std::clamp(y0, 0, view.height() - 1);
        const int ex = std::clamp(x1, ox + 1, view.width());
        const int ey = std::clamp(y1, oy + 1, view.height());
        bw = (ex - ox + kBlock - 1) >> kShift;
        bh = (ey - oy + kBlock - 1) >> kShift;
        std::vector<uint8_t> raw(static_cast<size_t>(bw) * bh, 128);
        std::vector<uint8_t> contrast(static_cast<size_t>(bw) * bh, 0);

        for (int by = 0; by < bh; ++by) {
            const int py0 = oy + (by << kShift);
            const int py1 = std::min(ey, py0 + kBlock);
            for (int bx = 0; bx < bw; ++bx) {
                const int px0 = ox + (bx << kShift);
                const int px1 = std::min(ex, px0 + kBlock);
                uint8_t lo = 255, hi = 0;
                int sum = 0, cnt = 0;
                // Sample every 2nd pixel inside each 16x16 block (~64 samples/block, <0.25 ms for 1080p)
                for (int y = py0; y < py1; y += 2) {
                    const uint8_t* row = view.data() + static_cast<size_t>(y) * view.rowStride();
                    for (int x = px0; x < px1; x += 2) {
                        const uint8_t v = row[x];
                        if (v < lo) lo = v;
                        if (v > hi) hi = v;
                        sum += v;
                        ++cnt;
                    }
                }
                const size_t idx = static_cast<size_t>(by) * bw + bx;
                const uint8_t diff = static_cast<uint8_t>(hi - lo);
                contrast[idx] = diff;
                if (diff >= 24) {
                    // Blend midpoint & mean so heavily black or white blocks stay centered
                    const int mid = (static_cast<int>(lo) + static_cast<int>(hi)) / 2;
                    const int avg = cnt > 0 ? sum / cnt : mid;
                    raw[idx] = static_cast<uint8_t>((mid * 2 + avg) / 3);
                } else {
                    raw[idx] = static_cast<uint8_t>(cnt > 0 ? sum / cnt : 128);
                }
            }
        }

        // 3x3 neighborhood median over high-contrast blocks: completely rejects
        // dark-room bezel outliers and flat white quiet zones while preserving
        // the true local monitor black/white midpoint across glare gradients.
        thresh.assign(static_cast<size_t>(bw) * bh, 128);
        uint8_t hc[9];
        for (int by = 0; by < bh; ++by) {
            for (int bx = 0; bx < bw; ++bx) {
                int hc_n = 0;
                int all_sum = 0, all_n = 0;
                for (int dy = -1; dy <= 1; ++dy) {
                    const int ny = std::clamp(by + dy, 0, bh - 1);
                    for (int dx = -1; dx <= 1; ++dx) {
                        const int nx = std::clamp(bx + dx, 0, bw - 1);
                        const size_t nidx = static_cast<size_t>(ny) * bw + nx;
                        all_sum += raw[nidx];
                        ++all_n;
                        if (contrast[nidx] >= 24) {
                            hc[hc_n++] = raw[nidx];
                        }
                    }
                }
                if (hc_n > 0) {
                    std::sort(hc, hc + hc_n);
                    thresh[static_cast<size_t>(by) * bw + bx] = hc[hc_n / 2];
                } else {
                    thresh[static_cast<size_t>(by) * bw + bx] =
                        static_cast<uint8_t>(all_sum / std::max(1, all_n));
                }
            }
        }
    }

    inline uint8_t ThreshAt(int x, int y) const {
        const int bx = std::clamp((x - ox) >> kShift, 0, bw - 1);
        const int by = std::clamp((y - oy) >> kShift, 0, bh - 1);
        return thresh[static_cast<size_t>(by) * bw + bx];
    }

    inline bool IsDark(const ZXing::ImageView& view, double x, double y) const {
        const int ix = std::clamp(static_cast<int>(std::lround(x)), 0, view.width() - 1);
        const int iy = std::clamp(static_cast<int>(std::lround(y)), 0, view.height() - 1);
        return view.data()[static_cast<size_t>(iy) * view.rowStride() + ix] < ThreshAt(ix, iy);
    }
};

struct FinderCenter {
    double x = 0.0;
    double y = 0.0;
    double mod_px = 0.0;
    int votes = 1;
};

inline bool CheckRatio11311(const int runs[5]) {
    const int total = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
    if (total < 7) return false;
    // Reject 1:1:1:1:1 checkerboard/timing patterns: center bar must be ~3x the ring width.
    if (runs[2] * 10 < (runs[1] + runs[3]) * 9 || runs[2] < runs[0] + runs[4] / 2) {
        return false;
    }
    const double mod = total / 7.0;
    const double tol = mod * 0.50;
    return std::abs(runs[0] - mod) <= tol &&
           std::abs(runs[1] - mod) <= tol &&
           std::abs(runs[2] - 3.0 * mod) <= 3.0 * tol &&
           std::abs(runs[3] - mod) <= tol &&
           std::abs(runs[4] - mod) <= tol;
}

bool VerifyVertical11311(const ZXing::ImageView& view, const HybridBlockGrid& grid,
                         int cx, int cy, double approx_mod, double& out_cy, double& out_mod) {
    const int h = view.height();
    const int stride = view.rowStride();
    const uint8_t* col = view.data() + cx;
    const int max_half = std::max(8, static_cast<int>(approx_mod * 6.0));
    const auto is_dark = [&](int row_y) {
        return col[static_cast<size_t>(row_y) * stride] < grid.ThreshAt(cx, row_y);
    };
    if (cy < 0 || cy >= h || !is_dark(cy)) return false;

    int r = cy;
    int c2_up = 0;
    while (r >= 0 && cy - r < max_half && is_dark(r)) { --r; ++c2_up; }
    int c1 = 0;
    while (r >= 0 && cy - r < max_half && !is_dark(r)) { --r; ++c1; }
    int c0 = 0;
    while (r >= 0 && cy - r < max_half && is_dark(r)) { --r; ++c0; }

    r = cy + 1;
    int c2_dn = 0;
    while (r < h && r - cy < max_half && is_dark(r)) { ++r; ++c2_dn; }
    int c3 = 0;
    while (r < h && r - cy < max_half && !is_dark(r)) { ++r; ++c3; }
    int c4 = 0;
    while (r < h && r - cy < max_half && is_dark(r)) { ++r; ++c4; }

    const int runs[5] = {c0, c1, c2_up + c2_dn, c3, c4};
    if (!CheckRatio11311(runs)) return false;
    const int total = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
    const int top_y = cy - c2_up - c1 - c0 + 1;
    out_cy = top_y + total * 0.5 - 0.5;
    out_mod = total / 7.0;
    return true;
}

bool VerifyDiagonal11311(const ZXing::ImageView& view, const HybridBlockGrid& grid,
                           int cx, int cy, double approx_mod) {
    const int w = view.width();
    const int h = view.height();
    const int stride = view.rowStride();
    const uint8_t* data = view.data();
    const int max_half = std::max(8, static_cast<int>(approx_mod * 6.0));
    const auto is_dark = [&](int x, int y) {
        return data[static_cast<size_t>(y) * stride + x] < grid.ThreshAt(x, y);
    };
    if (cx < 0 || cx >= w || cy < 0 || cy >= h || !is_dark(cx, cy)) return false;

    const auto check_dir = [&](int dx, int dy, bool& has_struct) -> bool {
        int x = cx, y = cy, c2_a = 0;
        while (x >= 0 && x < w && y >= 0 && y < h && std::abs(x - cx) < max_half && is_dark(x, y)) {
            x -= dx; y -= dy; ++c2_a;
        }
        int c1 = 0;
        while (x >= 0 && x < w && y >= 0 && y < h && std::abs(x - cx) < max_half && !is_dark(x, y)) {
            x -= dx; y -= dy; ++c1;
        }
        int c0 = 0;
        while (x >= 0 && x < w && y >= 0 && y < h && std::abs(x - cx) < max_half && is_dark(x, y)) {
            x -= dx; y -= dy; ++c0;
        }
        x = cx + dx; y = cy + dy;
        int c2_b = 0;
        while (x >= 0 && x < w && y >= 0 && y < h && std::abs(x - cx) < max_half && is_dark(x, y)) {
            x += dx; y += dy; ++c2_b;
        }
        int c3 = 0;
        while (x >= 0 && x < w && y >= 0 && y < h && std::abs(x - cx) < max_half && !is_dark(x, y)) {
            x += dx; y += dy; ++c3;
        }
        int c4 = 0;
        while (x >= 0 && x < w && y >= 0 && y < h && std::abs(x - cx) < max_half && is_dark(x, y)) {
            x += dx; y += dy; ++c4;
        }
        const int c2 = c2_a + c2_b;
        const int total = c0 + c1 + c2 + c3 + c4;
        const bool scale_ok = total >= static_cast<int>(approx_mod * 3.8) &&
                              total <= static_cast<int>(approx_mod * 11.5);
        has_struct = scale_ok && (c0 >= 1 && c1 >= 1 && c2 >= 2 && c3 >= 1 && c4 >= 1);
        const int runs[5] = {c0, c1, c2, c3, c4};
        return scale_ok && CheckRatio11311(runs);
    };
    bool s1 = false, s2 = false;
    const bool ok1 = check_dir(1, 1, s1);
    const bool ok2 = check_dir(1, -1, s2);
    // Both 45-degree diagonals must exhibit the B-W-B(>=2)-W-B finder structure,
    // and at least one must pass the strict 1:1:3:1:1 ratio check.
    return s1 && s2 && (ok1 || ok2);
}

std::vector<FinderCenter> FindStandardFinders(
    const ZXing::ImageView& view, const HybridBlockGrid& grid,
    int x0, int y0, int x1, int y1, int row_step)
{
    std::vector<FinderCenter> centers;
    x0 = std::clamp(x0, 0, view.width());
    x1 = std::clamp(x1, x0, view.width());
    y0 = std::clamp(y0, 0, view.height());
    y1 = std::clamp(y1, y0, view.height());
    if (x1 - x0 < 14 || y1 - y0 < 14) return centers;

    for (int y = y0; y < y1; y += row_step) {
        const uint8_t* row = view.data() + static_cast<size_t>(y) * view.rowStride();
        int runs[5]{};
        int state = 0; // 0:B, 1:W, 2:B, 3:W, 4:B
        // A finder ending exactly at the right crop boundary has no
        // trailing white pixel. Flush the last run with one synthetic
        // separator. Never read beyond the exclusive crop (or row stride).
        for (int x = x0;; ++x) {
            const bool dark = x < x1 && row[x] < grid.ThreshAt(x, y);
            if ((state & 1) == 0) { // expecting dark
                if (dark) {
                    runs[state]++;
                } else {
                    if (state == 4) {
                        if (CheckRatio11311(runs)) {
                            const int total = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
                            const double h_mod = total / 7.0;
                            if (h_mod >= 1.5) {
                            const double h_cx = x - 0.5 - runs[4] - runs[3] - runs[2] * 0.5;
                            double v_cy = 0.0, v_mod = 0.0;
                            const int icx = std::clamp(static_cast<int>(std::lround(h_cx)), x0, x1 - 1);
                            if (VerifyVertical11311(view, grid, icx, y, h_mod, v_cy, v_mod) &&
                                std::abs(h_mod - v_mod) <= std::max(1.5, 0.35 * std::max(h_mod, v_mod))) {
                                const double avg_mod = 0.5 * (h_mod + v_mod);
                                const int icy = std::clamp(static_cast<int>(std::lround(v_cy)), y0, y1 - 1);
                                if (VerifyDiagonal11311(view, grid, icx, icy, avg_mod)) {
                                    bool merged = false;
                                    for (auto& c : centers) {
                                        if (std::abs(c.x - h_cx) <= avg_mod * 2.5 &&
                                            std::abs(c.y - v_cy) <= avg_mod * 2.5 &&
                                            std::abs(c.mod_px - avg_mod) <= std::max(1.5, avg_mod * 0.45)) {
                                            const double w = static_cast<double>(c.votes);
                                            c.x = (c.x * w + h_cx) / (w + 1.0);
                                            c.y = (c.y * w + v_cy) / (w + 1.0);
                                            c.mod_px = (c.mod_px * w + avg_mod) / (w + 1.0);
                                            c.votes++;
                                            merged = true;
                                            break;
                                        }
                                    }
                                    if (!merged && centers.size() < 512) {
                                        centers.push_back({h_cx, v_cy, avg_mod, 1});
                                    }
                                }
                            }
                            }
                        }
                        runs[0] = runs[2];
                        runs[1] = runs[3];
                        runs[2] = runs[4];
                        runs[3] = 1;
                        runs[4] = 0;
                        state = 3;
                    } else if (runs[state] > 0) {
                        state++;
                        runs[state] = 1;
                    }
                }
            } else { // expecting light
                if (!dark) {
                    runs[state]++;
                } else {
                    state++;
                    runs[state] = 1;
                }
            }
            if (x == x1) break;
        }
    }
    return centers;
}

// Perspective- and rotation-aware BR hollow-dot corner refinement using the
// quad's own (u, v) unit axes and local adaptive thresholds.
bool RefineBrCorner(const ZXing::ImageView& view, const HybridBlockGrid& grid,
                    Point2f& br, const Point2f& u_unit, const Point2f& v_unit, double mod_px)
{
    const auto score_center = [&](double cx, double cy) -> int {
        int score = 0;
        int outer_dark = 0;
        const double d_hollow = mod_px * 1.15;
        const double d_in = mod_px * 2.0;
        const double d_out = mod_px * 3.0;
        const double dirs[4][2] = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}};
        for (const auto& d : dirs) {
            const double ux = d[0] * u_unit.x + d[1] * v_unit.x;
            const double uy = d[0] * u_unit.y + d[1] * v_unit.y;
            // Distinguish BR hollow-dot (white at +-1 and +-2, solid black ring at +-3)
            // from both standard 7x7 finders (black at +-1) and QR 5x5 alignment
            // patterns (black at +-2, random data at +-3) as well as blank white areas.
            if (!grid.IsDark(view, cx + ux * d_hollow, cy + uy * d_hollow)) score += 3;
            else score -= 3;
            if (!grid.IsDark(view, cx + ux * d_in, cy + uy * d_in)) score += 2;
            else score -= 2;
            if (grid.IsDark(view, cx + ux * d_out, cy + uy * d_out)) {
                score += 2;
                ++outer_dark;
            } else {
                score -= 2;
            }
        }
        // Check 4 diagonal inner-white & outer-black corners along quad axes
        const double diags[4][2] = {{1, 1}, {1, -1}, {-1, 1}, {-1, -1}};
        for (const auto& d : diags) {
            const double ux = d[0] * u_unit.x + d[1] * v_unit.x;
            const double uy = d[0] * u_unit.y + d[1] * v_unit.y;
            if (!grid.IsDark(view, cx + ux * d_hollow, cy + uy * d_hollow)) score += 2;
            else score -= 2;
            if (!grid.IsDark(view, cx + ux * d_in, cy + uy * d_in)) ++score;
            else --score;
            if (grid.IsDark(view, cx + ux * d_out, cy + uy * d_out)) {
                ++score;
                ++outer_dark;
            } else {
                --score;
            }
        }
        // Hard gate on the 7x7 outer dark border: rejects blank white and Standard QR
        // alignment patterns immediately before TryDecodeQuad is ever invoked.
        if (outer_dark < 6) return -100;
        // Center 1x1 black dot bonus (optional when blurred)
        if (grid.IsDark(view, cx, cy)) score += 2;
        return score;
    };

    // Stage 1: fast coarse search within +-11 modules using a 4-point inner-white
    // gate (the 5x5 hollow interior is 2+ modules wide around the center dot, so a
    // 1-module step never skips it and rejects >97% of background in 4 reads).
    const double d_gate = mod_px * 1.75;
    const double gu[4] = {u_unit.x * d_gate, -u_unit.x * d_gate, v_unit.x * d_gate, -v_unit.x * d_gate};
    const double gv[4] = {u_unit.y * d_gate, -u_unit.y * d_gate, v_unit.y * d_gate, -v_unit.y * d_gate};
    double best_x = br.x, best_y = br.y;
    int best_score = score_center(br.x, br.y);
    double best_dist2 = 0.0;
    const int search_r = std::max(10, static_cast<int>(std::ceil(mod_px * 11.0)));
    const int coarse_step = std::max(2, static_cast<int>(std::lround(mod_px * 0.9)));
    for (int dy = -search_r; dy <= search_r; dy += coarse_step) {
        const double cy = br.y + dy;
        if (cy < 4 || cy >= view.height() - 4) continue;
        for (int dx = -search_r; dx <= search_r; dx += coarse_step) {
            const double cx = br.x + dx;
            if (cx < 4 || cx >= view.width() - 4) continue;
            int white_ok = 0;
            for (int k = 0; k < 4; ++k) {
                if (!grid.IsDark(view, cx + gu[k], cy + gv[k])) ++white_ok;
            }
            if (white_ok < 3) continue;
            const int sc = score_center(cx, cy);
            const double d2 = static_cast<double>(dx) * dx + static_cast<double>(dy) * dy;
            if (sc > best_score || (sc == best_score && d2 < best_dist2)) {
                best_score = sc;
                best_dist2 = d2;
                best_x = cx;
                best_y = cy;
            }
        }
    }
    // Stage 2: 1-pixel fine search around coarse peak
    const double peak_x = best_x, peak_y = best_y;
    const int fine_r = coarse_step + 1;
    for (int dy = -fine_r; dy <= fine_r; ++dy) {
        const double cy = peak_y + dy;
        if (cy < 4 || cy >= view.height() - 4) continue;
        for (int dx = -fine_r; dx <= fine_r; ++dx) {
            const double cx = peak_x + dx;
            if (cx < 4 || cx >= view.width() - 4) continue;
            const int sc = score_center(cx, cy);
            const double d2 = (cx - br.x) * (cx - br.x) + (cy - br.y) * (cy - br.y);
            if (sc > best_score || (sc == best_score && d2 < best_dist2)) {
                best_score = sc;
                best_dist2 = d2;
                best_x = cx;
                best_y = cy;
            }
        }
    }
    if (best_score < 20) return false;
    br.x = best_x;
    br.y = best_y;

    // Stage 3: 2-pass sub-pixel centroid of the 7x7 dark outer ring in quad coordinates
    const double inner_r = mod_px * 2.0;
    const double outer_r = mod_px * 3.8;
    for (int iter = 0; iter < 2; ++iter) {
        const int rad = std::max(6, static_cast<int>(std::ceil(mod_px * 4.2)));
        const int x0 = std::clamp(static_cast<int>(std::lround(br.x)) - rad, 0, view.width() - 1);
        const int x1 = std::clamp(static_cast<int>(std::lround(br.x)) + rad, 0, view.width() - 1);
        const int y0 = std::clamp(static_cast<int>(std::lround(br.y)) - rad, 0, view.height() - 1);
        const int y1 = std::clamp(static_cast<int>(std::lround(br.y)) + rad, 0, view.height() - 1);
        double sum_x = 0.0, sum_y = 0.0;
        int count = 0;
        for (int y = y0; y <= y1; ++y) {
            const uint8_t* row = view.data() + static_cast<size_t>(y) * view.rowStride();
            for (int x = x0; x <= x1; ++x) {
                const double dx = x - br.x;
                const double dy = y - br.y;
                const double du = std::abs(dx * u_unit.x + dy * u_unit.y);
                const double dv = std::abs(dx * v_unit.x + dy * v_unit.y);
                const double cheb = std::max(du, dv);
                if (cheb >= inner_r && cheb <= outer_r && row[x] < grid.ThreshAt(x, y)) {
                    sum_x += x;
                    sum_y += y;
                    ++count;
                }
            }
        }
        if (count < 8) return false;
        br.x = sum_x / count;
        br.y = sum_y / count;
    }
    return true;
}

bool ParseHeaderCopy(const uint8_t raw16[kHeaderTotal], int expected_n, size_t& out_payload_len, size_t& out_rs_parity, uint8_t& out_version) {
    uint8_t buf[kHeaderTotal];
    std::copy(raw16, raw16 + kHeaderTotal, buf);
    if (!RsDecodeInPlace(buf, kHeaderTotal, kHeaderParity)) return false;
    if (buf[0] != kMagic0 || buf[1] != kMagic1) return false;
    if (buf[2] != kVersion1 && buf[2] != kVersion2) return false;
    if (buf[3] != static_cast<uint8_t>(expected_n)) return false;
    const size_t rs_p = buf[4];
    if (rs_p == 0 || rs_p > kMaxRsParity) return false;
    if (buf[2] == kVersion1 && (buf[5] != 0 || rs_p > 16)) return false;
    const uint16_t got_crc = (static_cast<uint16_t>(buf[8]) << 8) | buf[9];
    if (Crc16Ccitt(buf, 8) != got_crc) return false;
    const size_t plen = (static_cast<size_t>(buf[6]) << 8) | buf[7];
    if (plen < 14 || plen > 3600) return false;
    out_payload_len = plen;
    out_rs_parity = rs_p;
    out_version = buf[2];
    return true;
}

std::optional<DecodeResult> TryDecodeQuad(
    const ZXing::ImageView& view, const HybridBlockGrid& grid,
    const Point2f& tl, const Point2f& tr, const Point2f& bl, const Point2f& br,
    double mod_px, int grid_side)
{
    const double d_top = std::hypot(tr.x - tl.x, tr.y - tl.y);
    const double d_left = std::hypot(bl.x - tl.x, bl.y - tl.y);
    const double avg_span = 0.5 * (d_top + d_left);
    int n_est = static_cast<int>(std::lround(avg_span / std::max(1.0, mod_px))) + 7;
    if ((n_est & 1) == 0) n_est += 1;
    n_est = std::clamp(n_est, kMinSide, kMaxSide);

    const auto sample_bit = [&](const Homography& H, int r, int c, double du, double dv) -> uint8_t {
        const Point2f p = H.Map(c + 0.5 + du, r + 0.5 + dv);
        const int lum = SampleLumBilinear(view, p.x, p.y);
        const int ix = std::clamp(static_cast<int>(std::lround(p.x)), 0, view.width() - 1);
        const int iy = std::clamp(static_cast<int>(std::lround(p.y)), 0, view.height() - 1);
        const uint8_t dark = lum < grid.ThreshAt(ix, iy) ? 1 : 0;
        const uint8_t mask = ((r + c) & 1) == 0 ? 1 : 0;
        return dark ^ mask;
    };

    // Rank odd grid sizes in [n_est - 16, n_est + 16] by timing-track agreement
    // along top (row 0) and left (col 0) edges so blurred finder widths never miss the true N.
    struct NScore { int n; int score; int dist; };
    std::vector<NScore> ranked;
    ranked.reserve(17);
    const auto sample_dark_raw = [&](const Homography& H, int r, int c) -> bool {
        const Point2f p = H.Map(c + 0.5, r + 0.5);
        const int lum = SampleLumBilinear(view, p.x, p.y);
        const int ix = std::clamp(static_cast<int>(std::lround(p.x)), 0, view.width() - 1);
        const int iy = std::clamp(static_cast<int>(std::lround(p.y)), 0, view.height() - 1);
        return lum < grid.ThreshAt(ix, iy);
    };
    // A validated tracked size bypasses dimension search. Full scans always
    // rediscover the size. Header, RS and payload checks remain unchanged.
    if (grid_side >= kMinSide && grid_side <= kMaxSide && (grid_side & 1)) {
        ranked.push_back({grid_side, 0, 0});
    } else for (int delta = -16; delta <= 16; delta += 2) {
        const int n = n_est + delta;
        if (n < kMinSide || n > kMaxSide || (n & 1) == 0) continue;
        const Point2f src[4] = {{3.5, 3.5}, {n - 3.5, 3.5}, {3.5, n - 3.5}, {n - 3.5, n - 3.5}};
        const Point2f dst[4] = {tl, tr, bl, br};
        Homography H;
        if (!ComputeHomography(src, dst, H)) continue;
        int sc = 0;
        const int span = n - 16;
        const int step = std::max(1, span / 12);
        // Perimeter timing tracks live at r=6, r=n-7, c=6, c=n-7 with dark == (((r+c)&1)==0).
        // Since n is odd, both 6 and n-7 are even, so dark == ((k & 1) == 0).
        for (int k = 8; k < n - 8; k += step) {
            const bool want = (k & 1) == 0;
            if (sample_dark_raw(H, 6, k) == want) ++sc;
            if (sample_dark_raw(H, n - 7, k) == want) ++sc;
            if (sample_dark_raw(H, k, 6) == want) ++sc;
            if (sample_dark_raw(H, k, n - 7) == want) ++sc;
        }
        ranked.push_back({n, sc, std::abs(delta)});
    }
    std::sort(ranked.begin(), ranked.end(), [](const NScore& a, const NScore& b) {
        if (a.score != b.score) return a.score > b.score;
        return a.dist < b.dist;
    });
    const size_t try_count = std::min<size_t>(ranked.size(), 7);
    for (size_t ci = 0; ci < try_count; ++ci) {
        const int n = ranked[ci].n;
        const Point2f src[4] = {
            {3.5, 3.5},
            {n - 3.5, 3.5},
            {3.5, n - 3.5},
            {n - 3.5, n - 3.5},
        };
        const Point2f dst[4] = {tl, tr, bl, br};
        Homography H;
        if (!ComputeHomography(src, dst, H)) continue;

        // Try nominal phase (0,0), then tiny sub-module nudges if blurred/distorted.
        // If a phase's header succeeds but payload RS fails, continue trying other phases.
        const double phases[5][2] = {{0.0, 0.0}, {0.20, 0.0}, {-0.20, 0.0}, {0.0, 0.20}, {0.0, -0.20}};
        uint8_t hdr_bytes[kHeaderTotal * kHeaderCopies]{};

        for (int ph = 0; ph < 5; ++ph) {
            const double du = phases[ph][0];
            const double dv = phases[ph][1];
            std::fill(std::begin(hdr_bytes), std::end(hdr_bytes), 0);
            size_t bit_idx = 0;
            const size_t hdr_bits = kHeaderTotal * kHeaderCopies * 8;
            int cur_r = 0, cur_c = 0;
            for (int r = 0; r < n && bit_idx < hdr_bits; ++r) {
                for (int c = 0; c < n && bit_idx < hdr_bits; ++c) {
                    if (IsFunctionModule(n, r, c, false)) continue;
                    if (sample_bit(H, r, c, du, dv)) {
                        hdr_bytes[bit_idx >> 3] |= static_cast<uint8_t>(1u << (7 - (bit_idx & 7)));
                    }
                    ++bit_idx;
                    cur_r = r;
                    cur_c = c;
                }
            }
            size_t payload_len = 0, rs_parity = 0;
            uint8_t hdr_version = kVersion1;
            if (!ParseHeaderCopy(hdr_bytes, n, payload_len, rs_parity, hdr_version) &&
                !ParseHeaderCopy(hdr_bytes + kHeaderTotal, n, payload_len, rs_parity, hdr_version)) {
                continue;
            }
            const bool has_center = (hdr_version >= kVersion2 && n >= kCenterMinSide);

            // For AF-Grid v2 (N >= 105), locate the 5x5 center alignment target
            // only when the nominal center disagrees (e.g., curved display or lens barrel warp).
            double center_du = 0.0, center_dv = 0.0;
            if (has_center) {
                const int mid = n / 2;
                const auto eval_center = [&](double ox, double oy, int& out_contrast) -> int {
                    int sc = 0;
                    int dark_sum = 0, dark_cnt = 0;
                    int light_sum = 0, light_cnt = 0;
                    for (int dr = -2; dr <= 2; ++dr) {
                        for (int dc = -2; dc <= 2; ++dc) {
                            const bool want = (dr == -2 || dr == 2 || dc == -2 || dc == 2 || (dr == 0 && dc == 0));
                            const Point2f p = H.Map(mid + dc + 0.5 + du + ox, mid + dr + 0.5 + dv + oy);
                            const int lum = SampleLumBilinear(view, p.x, p.y);
                            const int ix = std::clamp(static_cast<int>(std::lround(p.x)), 0, view.width() - 1);
                            const int iy = std::clamp(static_cast<int>(std::lround(p.y)), 0, view.height() - 1);
                            const bool is_dark = lum < grid.ThreshAt(ix, iy);
                            if (is_dark == want) ++sc;
                            if (want) { dark_sum += lum; ++dark_cnt; }
                            else { light_sum += lum; ++light_cnt; }
                        }
                    }
                    out_contrast = (light_cnt > 0 && dark_cnt > 0)
                        ? (light_sum / light_cnt) - (dark_sum / dark_cnt)
                        : 0;
                    return sc;
                };
                int c0 = 0;
                const int sc0 = eval_center(0.0, 0.0, c0);
                if (sc0 < 23) {
                    int best_sc = sc0;
                    int best_contrast = c0;
                    double best_du = 0.0, best_dv = 0.0;
                    for (double oy = -1.5; oy <= 1.55; oy += 0.5) {
                        for (double ox = -1.5; ox <= 1.55; ox += 0.5) {
                            if (ox == 0.0 && oy == 0.0) continue;
                            int contrast = 0;
                            const int sc = eval_center(ox, oy, contrast);
                            if (sc > best_sc || (sc == best_sc && contrast > best_contrast)) {
                                best_sc = sc;
                                best_contrast = contrast;
                                best_du = ox;
                                best_dv = oy;
                            }
                        }
                    }
                    if (best_sc >= 22 && best_sc >= sc0 + 2 && best_contrast > c0) {
                        center_du = best_du;
                        center_dv = best_dv;
                    }
                }
            }

            const size_t max_data = 255 - rs_parity;
            const size_t num_blocks = std::max<size_t>(1, (payload_len + max_data - 1) / max_data);
            const size_t total_cw_bytes = kHeaderTotal * kHeaderCopies + payload_len + num_blocks * rs_parity;
            const size_t usable_bytes = static_cast<size_t>(n * n - 4 * n - 192 - (has_center ? 25 : 0)) / 8;
            if (total_cw_bytes > usable_bytes) continue;

            std::vector<uint8_t> cw(total_cw_bytes, 0);
            std::copy(hdr_bytes, hdr_bytes + kHeaderTotal * kHeaderCopies, cw.begin());
            const size_t total_bits = total_cw_bytes * 8;
            const double half_span = std::max(1.0, n * 0.5 - 3.5);
            for (int r = cur_r; r < n && bit_idx < total_bits; ++r) {
                const int c_start = (r == cur_r) ? cur_c + 1 : 0;
                const double wr = std::max(0.0, 1.0 - std::abs(r + 0.5 - n * 0.5) / half_span);
                for (int c = c_start; c < n && bit_idx < total_bits; ++c) {
                    if (IsFunctionModule(n, r, c, has_center)) continue;
                    double cu = du, cv = dv;
                    if (center_du != 0.0 || center_dv != 0.0) {
                        const double wc = std::max(0.0, 1.0 - std::abs(c + 0.5 - n * 0.5) / half_span);
                        const double w = wr * wc;
                        cu += center_du * w;
                        cv += center_dv * w;
                    }
                    if (sample_bit(H, r, c, cu, cv)) {
                        cw[bit_idx >> 3] |= static_cast<uint8_t>(1u << (7 - (bit_idx & 7)));
                    }
                    ++bit_idx;
                }
            }

            // De-interleave and RS-decode each block
            const size_t base = payload_len / num_blocks;
            const size_t rem = payload_len % num_blocks;
            const size_t max_blk_data = base + (rem > 0 ? 1 : 0);
            std::vector<std::vector<uint8_t>> blocks(num_blocks);
            for (size_t b = 0; b < num_blocks; ++b) {
                const size_t dlen = base + (b < rem ? 1 : 0);
                blocks[b].resize(dlen + rs_parity, 0);
            }
            size_t pos = kHeaderTotal * kHeaderCopies;
            for (size_t j = 0; j < max_blk_data; ++j) {
                for (size_t b = 0; b < num_blocks; ++b) {
                    const size_t dlen = base + (b < rem ? 1 : 0);
                    if (j < dlen) blocks[b][j] = cw[pos++];
                }
            }
            for (size_t j = 0; j < rs_parity; ++j) {
                for (size_t b = 0; b < num_blocks; ++b) {
                    const size_t dlen = base + (b < rem ? 1 : 0);
                    blocks[b][dlen + j] = cw[pos++];
                }
            }

            bool ok = true;
            std::vector<uint8_t> payload;
            payload.reserve(payload_len);
            for (size_t b = 0; b < num_blocks; ++b) {
                const size_t dlen = base + (b < rem ? 1 : 0);
                if (!RsDecodeInPlace(blocks[b].data(), dlen + rs_parity, rs_parity)) {
                    ok = false;
                    break;
                }
                payload.insert(payload.end(), blocks[b].begin(), blocks[b].begin() + dlen);
            }
            if (!ok || !IsAf2Payload(payload)) continue;

            const Point2f c0 = H.Map(0.0, 0.0);
            const Point2f c1 = H.Map(n, 0.0);
            const Point2f c2 = H.Map(0.0, n);
            const Point2f c3 = H.Map(n, n);
            const Bbox bbox = {
                std::clamp(static_cast<int32_t>(std::floor(std::min({c0.x, c1.x, c2.x, c3.x}))), 0, view.width()),
                std::clamp(static_cast<int32_t>(std::floor(std::min({c0.y, c1.y, c2.y, c3.y}))), 0, view.height()),
                std::clamp(static_cast<int32_t>(std::ceil(std::max({c0.x, c1.x, c2.x, c3.x}))), 0, view.width()),
                std::clamp(static_cast<int32_t>(std::ceil(std::max({c0.y, c1.y, c2.y, c3.y}))), 0, view.height()),
            };
            return DecodeResult{std::move(payload), bbox, n};
        }
    }
    return std::nullopt;
}

std::vector<DecodeResult> DecodeInBounds(const ZXing::ImageView& view, int x0, int y0, int x1, int y1, int row_step, size_t max_results, int grid_side = 0) {
    std::vector<DecodeResult> out;
    x0 = std::clamp(x0, 0, view.width());
    x1 = std::clamp(x1, x0, view.width());
    y0 = std::clamp(y0, 0, view.height());
    y1 = std::clamp(y1, y0, view.height());
    if (x1 - x0 < 24 || y1 - y0 < 24) return out;

    HybridBlockGrid grid;
    grid.Build(view, x0, y0, x1, y1);
    auto centers = FindStandardFinders(view, grid, x0, y0, x1, y1, row_step);
    if (centers.size() < 3) return out;
    std::sort(centers.begin(), centers.end(), [](const FinderCenter& a, const FinderCenter& b) {
        return a.votes > b.votes;
    });
    const size_t max_centers = std::max<size_t>(24, max_results * 4 + 16);
    if (centers.size() > max_centers) {
        centers.resize(max_centers);
    }

    std::vector<bool> used(centers.size(), false);

    // Try every plausible TL corner with orthogonal (TR, BL) neighbours of matching scale.
    for (size_t i = 0; i < centers.size() && out.size() < max_results; ++i) {
        if (used[i]) continue;
        const auto& tl = centers[i];
        std::vector<size_t> nbrs;
        for (size_t j = 0; j < centers.size(); ++j) {
            if (j == i || used[j]) continue;
            const double ratio = centers[j].mod_px / std::max(0.5, tl.mod_px);
            if (ratio < 0.60 || ratio > 1.65) continue;
            const double d = std::hypot(centers[j].x - tl.x, centers[j].y - tl.y);
            if (d >= tl.mod_px * 22.0 && d <= tl.mod_px * 180.0) {
                nbrs.push_back(j);
            }
        }
        // Prefer high-vote real finders over closer single-vote noise, breaking ties by distance.
        std::sort(nbrs.begin(), nbrs.end(), [&](size_t a, size_t b) {
            if (centers[a].votes != centers[b].votes) return centers[a].votes > centers[b].votes;
            const double da = std::hypot(centers[a].x - tl.x, centers[a].y - tl.y);
            const double db = std::hypot(centers[b].x - tl.x, centers[b].y - tl.y);
            return da < db;
        });
        if (nbrs.size() > 24) {
            nbrs.resize(24);
        }
        bool matched = false;
        for (size_t a = 0; a < nbrs.size() && !matched; ++a) {
            for (size_t b = a + 1; b < nbrs.size() && !matched; ++b) {
                const auto& p1 = centers[nbrs[a]];
                const auto& p2 = centers[nbrs[b]];
                const double vx1 = p1.x - tl.x, vy1 = p1.y - tl.y;
                const double vx2 = p2.x - tl.x, vy2 = p2.y - tl.y;
                const double d1 = std::hypot(vx1, vy1);
                const double d2 = std::hypot(vx2, vy2);
                if (std::abs(d1 - d2) > std::max(d1, d2) * 0.28) continue;
                const double cos_ang = (vx1 * vx2 + vy1 * vy2) / (d1 * d2);
                if (std::abs(cos_ang) > 0.30) continue;

                // Cross product determines which neighbor is TR (clockwise from TL) vs BL
                const double cross = vx1 * vy2 - vy1 * vx2;
                const size_t tr_idx = cross > 0 ? nbrs[a] : nbrs[b];
                const size_t bl_idx = cross > 0 ? nbrs[b] : nbrs[a];
                const Point2f p_tl{tl.x, tl.y};
                const Point2f p_tr{centers[tr_idx].x, centers[tr_idx].y};
                const Point2f p_bl{centers[bl_idx].x, centers[bl_idx].y};
                Point2f p_br{p_tr.x + p_bl.x - p_tl.x, p_tr.y + p_bl.y - p_tl.y};
                const double raw_mod = (tl.mod_px + centers[tr_idx].mod_px + centers[bl_idx].mod_px) / 3.0;
                const double d_tr = std::max(1.0, std::hypot(p_tr.x - p_tl.x, p_tr.y - p_tl.y));
                const double d_bl = std::max(1.0, std::hypot(p_bl.x - p_tl.x, p_bl.y - p_tl.y));
                const Point2f u_unit{(p_tr.x - p_tl.x) / d_tr, (p_tr.y - p_tl.y) / d_tr};
                const Point2f v_unit{(p_bl.x - p_tl.x) / d_bl, (p_bl.y - p_tl.y) / d_bl};
                // Undo the 1/max(|cos θ|,|sin θ|) scanline oblique-stretch so both
                // RefineBrCorner and TryDecodeQuad see the true perpendicular module size.
                const double cos_rot = 0.5 * (std::max(std::abs(u_unit.x), std::abs(u_unit.y)) +
                                              std::max(std::abs(v_unit.x), std::abs(v_unit.y)));
                const double avg_mod = std::max(1.0, raw_mod * cos_rot);

                // Projective prediction of BR position & local module scale using the 3
                // measured corner depths (w = 1/mod_px): handles steep camera keystone.
                const double w_tl = 1.0 / std::max(1.0, tl.mod_px);
                const double w_tr = std::clamp(1.0 / std::max(1.0, centers[tr_idx].mod_px), w_tl * 0.72, w_tl * 1.38);
                const double w_bl = std::clamp(1.0 / std::max(1.0, centers[bl_idx].mod_px), w_tl * 0.72, w_tl * 1.38);
                const double w_br = std::clamp(w_tr + w_bl - w_tl, w_tl * 0.60, w_tl * 1.65);
                const Point2f p_br_persp{
                    (w_tr * p_tr.x + w_bl * p_bl.x - w_tl * p_tl.x) / w_br,
                    (w_tr * p_tr.y + w_bl * p_bl.y - w_tl * p_tl.y) / w_br,
                };
                const double br_mod_persp = std::max(1.0, (1.0 / w_br) * cos_rot);

                const auto try_br = [&](Point2f cand_br, double cand_mod) -> std::optional<DecodeResult> {
                    if (cand_br.x < -cand_mod * 6.0 || cand_br.x >= view.width() + cand_mod * 6.0 ||
                        cand_br.y < -cand_mod * 6.0 || cand_br.y >= view.height() + cand_mod * 6.0) {
                        return std::nullopt;
                    }
                    if (!RefineBrCorner(view, grid, cand_br, u_unit, v_unit, cand_mod)) {
                        return std::nullopt;
                    }
                    return TryDecodeQuad(view, grid, p_tl, p_tr, p_bl, cand_br, avg_mod, grid_side);
                };

                auto hit = try_br(p_br_persp, br_mod_persp);
                if (!hit && std::hypot(p_br_persp.x - p_br.x, p_br_persp.y - p_br.y) > avg_mod * 2.5) {
                    hit = try_br(p_br, avg_mod);
                }
                if (hit) {
                    used[i] = used[tr_idx] = used[bl_idx] = true;
                    out.push_back(std::move(*hit));
                    matched = true;
                }
            }
        }
    }
    return out;
}

}  // namespace AfGrid

ZXing::ReaderOptions ReaderOptions(bool try_invert = true)
{
    ZXing::ReaderOptions options;
    options.setFormats(ZXing::BarcodeFormat::QRCode);
    options.setTryHarder(true);
    options.setTryInvert(try_invert);
    return options;
}

ZXing::ReaderOptions ReaderOptionsFast()
{
    ZXing::ReaderOptions options;
    options.setFormats(ZXing::BarcodeFormat::QRCode);
    options.setTryHarder(false);
    options.setTryRotate(false);
    options.setTryDownscale(false);
    options.setTryInvert(false);
    return options;
}

template <typename Position>
Bbox PositionBbox(const Position& position, int32_t offset_x = 0, int32_t offset_y = 0)
{
    Bbox bbox = {
        std::numeric_limits<int32_t>::max(),
        std::numeric_limits<int32_t>::max(),
        std::numeric_limits<int32_t>::min(),
        std::numeric_limits<int32_t>::min(),
    };
    for (size_t i = 0; i < 4; ++i) {
        const int32_t x = static_cast<int32_t>(position[i].x) + offset_x;
        const int32_t y = static_cast<int32_t>(position[i].y) + offset_y;
        bbox[0] = std::min(bbox[0], x);
        bbox[1] = std::min(bbox[1], y);
        bbox[2] = std::max(bbox[2], x);
        bbox[3] = std::max(bbox[3], y);
    }
    return bbox;
}

std::optional<DecodeResult> ToResult(
    const ZXing::Barcode& barcode,
    int32_t offset_x = 0,
    int32_t offset_y = 0)
{
    if (!barcode.isValid()) {
        return std::nullopt;
    }
    const auto& bytes = barcode.bytes();
    if (!IsAf2Payload(bytes) && !IsAf1LegacyPayload(bytes)) {
        return std::nullopt;
    }
    return DecodeResult{
        std::vector<uint8_t>(bytes.begin(), bytes.end()),
        PositionBbox(barcode.position(), offset_x, offset_y),
    };
}

bool ValidRegion(int32_t width, int32_t height, int32_t x, int32_t y, int32_t side)
{
    if (x < 0 || y < 0 || side <= 0 || x >= width || y >= height) {
        return false;
    }
    return static_cast<int64_t>(x) + side <= width &&
        static_cast<int64_t>(y) + side <= height;
}

Bbox ExpandBbox(const ZXing::ImageView& frame, const Bbox& bbox, int32_t margin)
{
    return {
        std::max(0, bbox[0] - margin),
        std::max(0, bbox[1] - margin),
        static_cast<int32_t>(std::min<int64_t>(frame.width(), static_cast<int64_t>(bbox[2]) + margin)),
        static_cast<int32_t>(std::min<int64_t>(frame.height(), static_cast<int64_t>(bbox[3]) + margin)),
    };
}

bool HasLuminanceVariation(const ZXing::ImageView& frame, const Bbox& bbox)
{
    // A flat patch often means a covered or blank slot. Sample inside the hint
    // so valid neighboring codes in the margin don't trigger extra work.
    constexpr int sample_grid = 5;
    constexpr int flat_range = 16; // allow small fluctuations in camera luminance
    const size_t width = bbox[2] - bbox[0];
    const size_t height = bbox[3] - bbox[1];
    uint8_t darkest = 255;
    uint8_t brightest = 0;
    for (int y = 0; y < sample_grid; ++y) {
        const uint64_t sample_y = bbox[1] + static_cast<uint64_t>(height) * (2 * y + 1) / (2 * sample_grid);
        const auto* row = frame.data() + static_cast<size_t>(sample_y) * frame.rowStride() + bbox[0];
        for (int x = 0; x < sample_grid; ++x) {
            const uint64_t sample_x = static_cast<uint64_t>(width) * (2 * x + 1) / (2 * sample_grid);
            const uint8_t lum = row[sample_x];
            darkest = std::min(darkest, lum);
            brightest = std::max(brightest, lum);
            if (brightest - darkest >= flat_range) {
                return true;
            }
        }
    }
    return false;
}

bool ContainsCenter(const Bbox& outer, const Bbox& inner)
{
    const int64_t x = static_cast<int64_t>(inner[0]) + inner[2];
    const int64_t y = static_cast<int64_t>(inner[1]) + inner[3];
    return 2LL * outer[0] <= x && x <= 2LL * outer[2] &&
        2LL * outer[1] <= y && y <= 2LL * outer[3];
}

bool ContainsBbox(const Bbox& outer, const Bbox& inner)
{
    return outer[0] <= inner[0] && outer[1] <= inner[1] &&
        inner[2] <= outer[2] && inner[3] <= outer[3];
}

// Last resort for integer-scaled, axis-aligned screen captures. A decoded
// neighbour identifies the packed grid. Rebuild only the standard locator
// geometry outside the picture. ZXing still has to correct the missing data.
void RecoverClipped(const ZXing::ImageView& frame, std::vector<DecodeResult>& decoded,
                    const int32_t* hints = nullptr, size_t count = MaxTrackedCodes)
{
    if (decoded.empty() || decoded.size() >= count) return;
    const int w = frame.width(), h = frame.height();
    if (w > 32768 || h > 32768) return;
    const auto sample = [&](int x, int y) {
        return frame.data()[static_cast<size_t>(y) * frame.rowStride() + x];
    };
    const auto inside = [&](int x, int y) { return x >= 0 && x < w && y >= 0 && y < h; };
    const size_t anchors = decoded.size();
    for (size_t i = 0; i < anchors; ++i)
    {
        const auto box = decoded[i].bbox;
        const int side = box[2] - box[0];
        if (side < 100 || side > 177 * 12 || std::abs(box[3] - box[1] - side) > 1) continue;
        for (int scale = 2; scale <= 12; ++scale)
        {
            const int n = (side + scale / 2) / scale;
            if (n < 21 || n > 177 || n % 4 != 1 || std::abs(n * scale - side) > 1) continue;
            const int span = n * scale, pitch = span + 4 * scale;
            const auto matches = [&](int left, int top, int required) {
                int verified = 0, visible_samples = 0;
                for (int corner : {0, 1, 2})
                {
                    const int x = left + (corner == 1 ? n - 7 : 0) * scale + scale / 2;
                    const int y = top + (corner == 2 ? n - 7 : 0) * scale + scale / 2;
                    const auto check = [&](int px, int py, bool black) {
                        if (!inside(px, py)) return true;
                        ++visible_samples;
                        return (sample(px, py) < 128) == black;
                    };
                    for (int j = 0; j < 7; ++j)
                    {
                        const bool black = j != 1 && j != 5;
                        if (!check(x + j * scale, y + 3 * scale, black) ||
                            !check(x + 3 * scale, y + j * scale, black))
                            return false;
                    }
                    if (inside(x, y) && inside(x + 6 * scale, y + 6 * scale)) ++verified;
                }
                return verified >= required || (required == 1 && visible_samples >= 14);
            };
            if (!matches(box[0], box[1], 3)) continue;
            const auto options =
                ReaderOptions(false).setIsPure(true).setBinarizer(ZXing::Binarizer::FixedThreshold);
            // Probe grid neighbours up to 4x4 that clip a frame edge.
            for (int sy = -3; sy <= 3; ++sy)
            {
                for (int sx = -3; sx <= 3; ++sx)
                {
                    if (sx == 0 && sy == 0) continue;
                    const int x = box[0] + sx * pitch;
                    const int y = box[1] + sy * pitch;
                    const int loss = std::max({-x, -y, x + span - w, y + span - h});
                    if (loss <= 0 || loss > 7 * scale) continue;
                    const Bbox visible{std::max(0, x), std::max(0, y), std::min(w, x + span),
                                       std::min(h, y + span)};
                    if (visible[2] <= visible[0] || visible[3] <= visible[1]) continue;
                    if (std::any_of(decoded.begin(), decoded.end(),
                                    [&](const auto& hit) { return ContainsCenter(hit.bbox, visible); }))
                        continue;
                    if (hints)
                    {
                        bool tracked = false;
                        for (size_t k = 0; k < count; ++k)
                        {
                            const int32_t* b = hints + 4 * k;
                            if (ContainsCenter({b[0], b[1], b[2], b[3]}, visible)) tracked = true;
                        }
                        if (!tracked) continue;
                    }
                    if (!matches(x, y, 1)) continue;
                    std::vector<uint8_t> grid(n * n, 255);
                    for (int r = 0; r < n; ++r)
                    {
                        for (int c = 0; c < n; ++c)
                        {
                            const int px = x + c * scale + scale / 2, py = y + r * scale + scale / 2;
                            // A partially visible module still supplies a real sample.
                            if (px - scale / 2 < w && py - scale / 2 < h && px - scale / 2 + scale > 0 &&
                                py - scale / 2 + scale > 0)
                            {
                                grid[r * n + c] = sample(std::clamp(px, 0, w - 1), std::clamp(py, 0, h - 1));
                            }
                            else if ((r < 7 && (c < 7 || c >= n - 7)) || (c < 7 && r >= n - 7))
                            {
                                const int ring = std::min({r, c, n - 1 - r, n - 1 - c});
                                const int local_x = c < 7 ? c : n - 1 - c;
                                const int local_y = r < 7 ? r : n - 1 - r;
                                const int border = std::min({ring, 6 - local_x, 6 - local_y});
                                grid[r * n + c] = border == 1 ? 255 : 0;
                            }
                        }
                    }
                    const ZXing::ImageView view(grid.data(), n, n, ZXing::ImageFormat::Lum);
                    auto hit = ToResult(ZXing::ReadBarcode(view, options));
                    if (hit && hit->payload.size() == decoded[i].payload.size())
                    {
                        hit->bbox = visible;
                        decoded.push_back(std::move(*hit));
                        if (decoded.size() == count) return;
                    }
                }
            }
            return;
        }
    }
}

void AppendU32(std::vector<uint8_t>& out, uint32_t value)
{
    out.push_back(static_cast<uint8_t>(value));
    out.push_back(static_cast<uint8_t>(value >> 8));
    out.push_back(static_cast<uint8_t>(value >> 16));
    out.push_back(static_cast<uint8_t>(value >> 24));
}

}  // namespace

// Keep tracking independent of image decoding. Each parallel pool serializes
// only this small state update. No native handles, image pointers, heap
// allocation, or lock is retained across calls.
int TrackTiles(int32_t* state, size_t words, int32_t op, int32_t count) noexcept
{
    constexpr int limit = static_cast<int>(MaxTrackedCodes);
    if (!state || words != TrackingWords || count < 0 || count > limit ||
        state[0] < 0 || state[0] > limit || op < 0 || op > 3) return -1;
    auto& known = state[0];
    auto& healthy = state[1];
    auto& missed = state[2];
    auto& partial = state[3];
    auto& smaller = state[4];
    auto& ordinal = state[5];
    int32_t* boxes = state + 6;
    const int32_t* fresh = boxes + 4 * limit;
    const auto bump = [](int32_t& value) {
        value = value < 0 || value == std::numeric_limits<int32_t>::max() ? 1 : value + 1;
    };
    if (op == 0) {
        bump(ordinal);
        const int inflight = (smaller >> 16) & 0xFFFF;
        const int smaller_low = smaller & 0xFFFF;
        if (inflight > 0) {
            smaller = ((inflight - 1) << 16) | smaller_low;
            return 0;
        }
        const int period = known && !partial && healthy >= 10 ? 150 : 30;
        const bool due = !known || (known < limit && (ordinal == 3 || ordinal == 9)) ||
            ordinal % period == 0 || (missed > 0 && missed % 3 == 0) ||
            (partial > 0 && partial % 5 == 0);
        if (due) {
            smaller = (4 << 16) | smaller_low;
            return 1;
        }
        return 0;
    }

    const auto seed = [&] {
        std::copy_n(fresh, 4 * count, boxes);
        known = count;
        smaller = 0;
    };
    if (op == 3) {
        // Rebase shared Web worker hints, including a cropped input.
        seed();
        return known;
    }
    const bool full = op == 2;
    if (full) partial = 0;
    if (!count) {
        bump(missed);
        healthy = 0;
        return known;
    }
    missed = 0;
    // Use doubled centers for integer, subpixel-accurate matching.
    const auto center = [](const int32_t* p, int axis) -> int64_t {
        return int64_t(p[axis]) + p[axis + 2];
    };
    bool merged = false;
    if (full && known < limit && count >= 2 && count < limit) {
        // Partial scans can be complementary. Require a common stationary
        // anchor first, or a moving single code will create phantom slots.
        std::array<int32_t, 4 * MaxTrackedCodes> extra{};
        bool anchor = false;
        int unseen = 0;
        for (int i = 0; i < known; ++i) {
            const auto* p = boxes + i * 4;
            bool seen = false;
            for (int j = 0; j < count; ++j) {
                const auto* b = fresh + j * 4;
                if (std::abs(center(p, 0) - center(b, 0)) <= int64_t(b[2]) - b[0] &&
                    std::abs(center(p, 1) - center(b, 1)) <= int64_t(b[3]) - b[1]) {
                    seen = true;
                    anchor = true;
                    break;
                }
            }
            if (!seen) std::copy_n(p, 4, extra.data() + 4 * unseen++);
        }
        if (anchor && unseen && count + unseen > known && count + unseen <= limit) {
            seed();
            std::copy_n(extra.data(), 4 * unseen, boxes + 4 * count);
            known += unseen;
            merged = true;
        }
    }
    if (!merged) {
        int32_t smaller_low = smaller & 0xFFFF;
        const int32_t inflight = full ? 0 : ((smaller >> 16) & 0xFFFF);
        if (count >= known) {
            smaller_low = 0;
        } else if (full) {
            bump(smaller_low);
        }
        smaller = (inflight << 16) | (smaller_low & 0xFFFF);
        if (!known || count > known || (full && smaller_low >= 3)) {
            seed();
        } else {
            // Each slot can be claimed once. Unmatched positions survive
            // until three smaller full discoveries confirm a layout change.
            unsigned claimed = 0;
            for (int j = 0; j < count; ++j) {
                const auto* src = fresh + j * 4;
                int nearest = -1;
                double best = std::numeric_limits<double>::max();
                for (int i = 0; i < known; ++i) {
                    if (claimed & (1u << i)) continue;
                    const auto* dst = boxes + i * 4;
                    const double dx = static_cast<double>(center(src, 0) - center(dst, 0));
                    const double dy = static_cast<double>(center(src, 1) - center(dst, 1));
                    const double dist = dx * dx + dy * dy;
                    if (dist < best) { best = dist; nearest = i; }
                }
                if (nearest >= 0) {
                    claimed |= 1u << nearest;
                    std::copy_n(src, 4, boxes + nearest * 4);
                }
            }
        }
    }
    if (count >= known) {
        partial = 0;
        bump(healthy);
    } else {
        if (!full) bump(partial);
        healthy = 0;
    }
    return known;
}

bool ValidLuminanceGeometry(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride) noexcept
{
    if (pixels == nullptr || width <= 0 || height <= 0 || row_stride < width) {
        return false;
    }
    const uint64_t required =
        static_cast<uint64_t>(height - 1) * static_cast<uint64_t>(row_stride) +
        static_cast<uint64_t>(width);
    return required <= pixel_len;
}

std::optional<DecodeResult> DecodeOneFull(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride)
{
    if (!ValidLuminanceGeometry(pixels, pixel_len, width, height, row_stride)) {
        return std::nullopt;
    }
    const ZXing::ImageView view(pixels, width, height, ZXing::ImageFormat::Lum, row_stride);
    return ToResult(ZXing::ReadBarcode(view, ReaderOptions()));
}

std::optional<DecodeResult> DecodeOneRegion(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    int32_t x,
    int32_t y,
    int32_t side)
{
    if (!ValidLuminanceGeometry(pixels, pixel_len, width, height, row_stride) ||
        !ValidRegion(width, height, x, y, side)) {
        return std::nullopt;
    }
    const ZXing::ImageView full(pixels, width, height, ZXing::ImageFormat::Lum, row_stride);
    const ZXing::ImageView region = full.cropped(x, y, side, side);
    // Region windows are re-decodes of an already-locked code at its
    // last-known position: polarity is known (screen-projected QR is always
    // black-on-white, and a code first found non-inverted stays that way), so
    // the inverted retry only doubles the miss cost. Full-frame scans keep
    // TryInvert as the safety net for a first lock.
    if (auto fast = ToResult(ZXing::ReadBarcode(region, ReaderOptionsFast()), x, y)) {
        return fast;
    }
    return ToResult(ZXing::ReadBarcode(region, ReaderOptions(false)), x, y);
}

std::vector<DecodeResult> DecodeMultiFull(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride)
{
    std::vector<DecodeResult> decoded;
    if (!ValidLuminanceGeometry(pixels, pixel_len, width, height, row_stride)) {
        return decoded;
    }
    // Probe High-Speed AF-Grid first: if any valid AF2 AF-Grid tile decodes,
    // return immediately (a single sender frame never mixes AF-Grid and QR, and
    // skipping ZXing::ReadBarcodes avoids burning >1s trying QR on AF-Grid finders).
    const ZXing::ImageView view(pixels, width, height, ZXing::ImageFormat::Lum, row_stride);
    auto afgrid_hits = AfGrid::DecodeInBounds(view, 0, 0, width, height, 1, MaxTrackedCodes);
    if (!afgrid_hits.empty()) {
        return afgrid_hits;
    }
    for (const auto& barcode : ZXing::ReadBarcodes(view, ReaderOptions())) {
        if (auto result = ToResult(barcode)) {
            bool duplicate = false;
            for (const auto& prior : decoded) {
                if (ContainsCenter(prior.bbox, result->bbox) && ContainsCenter(result->bbox, prior.bbox)) {
                    duplicate = true;
                    break;
                }
            }
            if (!duplicate) {
                decoded.push_back(std::move(*result));
                if (decoded.size() == MaxTrackedCodes) {
                    break;
                }
            }
        }
    }
    RecoverClipped(view, decoded);
    return decoded;
}

std::vector<DecodeResult> DecodeMultiRegions(
    const uint8_t* pixels,
    size_t pixel_len,
    int32_t width,
    int32_t height,
    int32_t row_stride,
    const int32_t* hints,
    size_t hint_count,
    float margin_fraction,
    int grid_side)
{
    std::vector<DecodeResult> decoded;
    if (!ValidLuminanceGeometry(pixels, pixel_len, width, height, row_stride) ||
        hints == nullptr || hint_count == 0 || hint_count > MaxTrackedCodes ||
        !std::isfinite(margin_fraction)) {
        return decoded;
    }

    margin_fraction = std::clamp(margin_fraction, 0.0F, 1.0F);
    const ZXing::ImageView full(pixels, width, height, ZXing::ImageFormat::Lum, row_stride);
    // Tracked regions re-decode known codes at known positions — skip the
    // inverted retry (see DecodeOneRegion); the periodic full-frame re-lock
    // keeps TryInvert for anything exotic.
    const ZXing::ReaderOptions options = ReaderOptions(false);
    const ZXing::ReaderOptions fast_options = ReaderOptionsFast();
    const ZXing::ReaderOptions pure_options = ReaderOptions(false)
        .setIsPure(true).setBinarizer(ZXing::Binarizer::FixedThreshold);
    // The pure reader needs only the code and a sliver of its quiet zone.
    // For a dense QR, 1% of its side is less than two modules.
    constexpr float pure_margin_fraction = 0.01F;
    // Compensate for routine motion without scanning as many neighboring
    // pixels. Any miss still gets the caller's full margin and reader options.
    constexpr float tight_margin_fraction = 0.12F;
    decoded.reserve(hint_count);
    bool prefer_wide = false;
    bool prefer_afgrid = grid_side > 0;
    bool prefer_qr = false;
    // A pan moves all tiles together. Keep this estimate local to one image:
    // workers may process nonconsecutive frames or even a different layout.
    int32_t shift_x = 0;
    int32_t shift_y = 0;

    for (size_t i = 0; i < hint_count; ++i) {
        const int32_t* hint = hints + i * 4;
        const Bbox bbox = {
            std::clamp(hint[0], 0, width),
            std::clamp(hint[1], 0, height),
            std::clamp(hint[2], 0, width),
            std::clamp(hint[3], 0, height),
        };
        if (bbox[2] <= bbox[0] || bbox[3] <= bbox[1]) {
            continue;
        }

        const int32_t qr_side = std::max(bbox[2] - bbox[0], bbox[3] - bbox[1]);
        const auto crop = [&](float fraction) {
            return ExpandBbox(full, bbox, static_cast<int32_t>(qr_side * static_cast<double>(fraction)));
        };
        const auto read = [&](const Bbox& bounds, const ZXing::ReaderOptions& reader) {
            // Keep the entire hint when only one axis hits the frame boundary.
            const auto region = full.cropped(
                bounds[0], bounds[1], bounds[2] - bounds[0], bounds[3] - bounds[1]);
            auto result = ToResult(ZXing::ReadBarcode(region, reader), bounds[0], bounds[1]);
            if (!result) {
                return false;
            }
            // Expanded windows can overlap and report the same physical QR.
            // Distinct code positions may legitimately carry the same bytes.
            for (const auto& prior : decoded) {
                if (ContainsCenter(prior.bbox, result->bbox) && ContainsCenter(result->bbox, prior.bbox) &&
                    prior.payload == result->payload) {
                    return false;
                }
            }
            decoded.push_back(std::move(*result));
            return true;
        };

        const Bbox wide = crop(margin_fraction);
        const Bbox tight = crop(std::min(margin_fraction, tight_margin_fraction));
        if (!HasLuminanceVariation(full, bbox)) {
            if (!prefer_afgrid) read(wide, options);
            continue;
        }
        const auto try_afgrid = [&]() -> bool {
            const Bbox& box = prefer_wide ? wide : tight;
            auto ag = AfGrid::DecodeInBounds(full, box[0], box[1], box[2], box[3], 1, 1, grid_side);
            if (ag.empty() && box != wide) {
                ag = AfGrid::DecodeInBounds(full, wide[0], wide[1], wide[2], wide[3], 1, 1, grid_side);
            }
            if (ag.empty()) return false;
            for (const auto& prior : decoded) {
                if (ContainsCenter(prior.bbox, ag[0].bbox) && ContainsCenter(ag[0].bbox, prior.bbox) &&
                    prior.payload == ag[0].payload) {
                    return true;
                }
            }
            decoded.push_back(std::move(ag[0]));
            prefer_afgrid = true;
            return true;
        };
        if (prefer_afgrid) {
            try_afgrid();
            continue;
        }
        const Bbox pure = crop(std::min(margin_fraction, pure_margin_fraction));
        if (read(pure, pure_options)) {
            prefer_qr = true;
            continue;
        }
        if (shift_x || shift_y) {
            // Try the translated code's quiet zone before repeating the
            // detector. Stay within the original caller's search window.
            const auto slide = [](int32_t a, int32_t delta, int32_t lo, int32_t hi) {
                return static_cast<int32_t>(std::clamp<int64_t>(static_cast<int64_t>(a) + delta, lo, hi));
            };
            const Bbox moved = {
                slide(pure[0], shift_x, wide[0], wide[2]),
                slide(pure[1], shift_y, wide[1], wide[3]),
                slide(pure[2], shift_x, wide[0], wide[2]),
                slide(pure[3], shift_y, wide[1], wide[3]),
            };
            if (moved[2] > moved[0] && moved[3] > moved[1] && moved != pure && read(moved, pure_options)) {
                prefer_qr = true;
                continue;
            }
        }
        // Try ZXing fast + TryHarder before probing AF-Grid so Standard QR frames
        // never pay AF-Grid scan cost on tilted/blurred ROIs; once any tile decodes
        // as QR (`prefer_qr`), skip AF-Grid entirely on the remaining tiles.
        bool found = prefer_wide
            ? read(wide, fast_options)
                || read(wide, options)
                || (tight != wide && read(tight, options))
                || (!prefer_qr && !prefer_afgrid && try_afgrid())
            : (tight != wide && read(tight, fast_options))
                || (tight != wide && read(tight, options))
                || read(wide, options)
                || (!prefer_qr && !prefer_afgrid && try_afgrid());
        if (found && !prefer_afgrid) {
            prefer_qr = true;
        }
        // Remote-desktop / VM scaling & H.264 blur fallback: 2x upsample + light
        // unsharp mask on small blurred ROIs recovers downscaled or compressed QRs.
        if (!found && qr_side <= 440) {
            const int rw = tight[2] - tight[0];
            const int rh = tight[3] - tight[1];
            if (rw >= 48 && rh >= 48 && rw <= 520 && rh <= 520) {
                const int uw = rw * 2;
                const int uh = rh * 2;
                std::vector<uint8_t> up(static_cast<size_t>(uw) * uh);
                for (int y = 0; y < uh; ++y) {
                    const int sy = std::min(rh - 1, y >> 1);
                    const int sy_up = std::max(0, sy - 1);
                    const int sy_dn = std::min(rh - 1, sy + 1);
                    const uint8_t* r_cur = full.data() + static_cast<size_t>(tight[1] + sy) * full.rowStride() + tight[0];
                    const uint8_t* r_up = full.data() + static_cast<size_t>(tight[1] + sy_up) * full.rowStride() + tight[0];
                    const uint8_t* r_dn = full.data() + static_cast<size_t>(tight[1] + sy_dn) * full.rowStride() + tight[0];
                    uint8_t* dst = up.data() + static_cast<size_t>(y) * uw;
                    for (int x = 0; x < uw; ++x) {
                        const int sx = std::min(rw - 1, x >> 1);
                        const int sx_l = std::max(0, sx - 1);
                        const int sx_r = std::min(rw - 1, sx + 1);
                        const int c = r_cur[sx];
                        const int avg = (r_up[sx] + r_dn[sx] + r_cur[sx_l] + r_cur[sx_r]) >> 2;
                        const int sharp = std::clamp(c + ((c - avg) >> 1), 0, 255);
                        dst[x] = static_cast<uint8_t>(sharp);
                    }
                }
                const ZXing::ImageView up_view(up.data(), uw, uh, ZXing::ImageFormat::Lum, uw);
                if (auto up_hit = ToResult(ZXing::ReadBarcode(up_view, options))) {
                    up_hit->bbox = {
                        tight[0] + up_hit->bbox[0] / 2,
                        tight[1] + up_hit->bbox[1] / 2,
                        tight[0] + (up_hit->bbox[2] + 1) / 2,
                        tight[1] + (up_hit->bbox[3] + 1) / 2,
                    };
                    bool dup = false;
                    for (const auto& prior : decoded) {
                        if (ContainsCenter(prior.bbox, up_hit->bbox) && ContainsCenter(up_hit->bbox, prior.bbox) &&
                            prior.payload == up_hit->payload) {
                            dup = true;
                            break;
                        }
                    }
                    if (!dup) {
                        decoded.push_back(std::move(*up_hit));
                        found = true;
                    }
                }
            }
        }
        if (found) {
            const auto& hit = decoded.back().bbox;
            prefer_wide = !ContainsBbox(tight, hit);
            const int32_t dx = hit[0] - bbox[0];
            const int32_t dy = hit[1] - bbox[1];
            const int32_t tolerance = std::max(2, qr_side / 32);
            // Only translate if both corners agree on the same motion.
            if (std::abs(static_cast<int64_t>(hit[2]) - bbox[2] - dx) <= tolerance &&
                std::abs(static_cast<int64_t>(hit[3]) - bbox[3] - dy) <= tolerance) {
                shift_x = dx;
                shift_y = dy;
            } else {
                shift_x = shift_y = 0;
            }
        }
    }
    if (!prefer_afgrid) RecoverClipped(full, decoded, hints, hint_count);
    return decoded;
}

std::vector<uint8_t> PackMultiResults(const std::vector<DecodeResult>& results)
{
    if (results.empty() || results.size() > std::numeric_limits<uint32_t>::max()) {
        return {};
    }
    std::vector<uint8_t> packed;
    size_t bytes = 4;
    for (const DecodeResult& result : results) {
        constexpr size_t overhead = 4 + 4 * 4; // payload length and bounding box
        if (result.payload.size() > std::numeric_limits<uint32_t>::max()
            || packed.max_size() - bytes < overhead
            || result.payload.size() > packed.max_size() - bytes - overhead) {
            return {};
        }
        bytes += overhead + result.payload.size();
    }
    packed.reserve(bytes);
    AppendU32(packed, static_cast<uint32_t>(results.size()));
    for (const DecodeResult& result : results) {
        AppendU32(packed, static_cast<uint32_t>(result.payload.size()));
        packed.insert(packed.end(), result.payload.begin(), result.payload.end());
        for (int32_t coordinate : result.bbox) {
            AppendU32(packed, static_cast<uint32_t>(coordinate));
        }
    }
    return packed;
}

}  // namespace AirFerryZxing
