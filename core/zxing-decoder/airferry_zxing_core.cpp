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
constexpr uint8_t kVersion3 = 3;
constexpr int kDenseSide = 151;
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
    // Reed-Solomon evaluates at the same small set of roots for every
    // codeword. Keep their products contiguous (12 KiB for all parities).
    uint8_t products[kMaxRsParity][256]{};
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
        for (size_t i = 0; i < kMaxRsParity; ++i)
            for (int j = 1; j < 256; ++j)
                products[i][j] = exp[log[j] + i];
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

// Systematic RS(n, n - nsym) errors-and-erasures decoder over GF(256) with
// roots alpha^0..alpha^(nsym-1). Corrects e unknown errors and s_er known
// erasures as long as 2*e + s_er <= nsym. Returns true if valid/corrected.
bool RsDecodeWithErasures(uint8_t* cw, size_t n, size_t nsym, const size_t* erasures = nullptr, size_t s_er = 0) {
    if (n <= nsym || n > 255 || nsym == 0 || nsym > kMaxRsParity || s_er > nsym) return false;
    const auto& gf = Gf();

    uint8_t synd[kMaxRsParity]{};
    bool has_err = false;
    for (size_t i = 0; i < nsym; ++i) {
        uint8_t s = 0;
        const auto& product = gf.products[i];
        for (size_t j = 0; j < n; ++j) {
            s = product[s] ^ cw[j];
        }
        synd[i] = s;
        if (s != 0) has_err = true;
    }
    if (!has_err) return true;

    // Seed C(x) and B(x) with the erasure locator Gamma(x) = prod(1 + X_k * x).
    uint8_t C[kMaxRsParity + 1]{};
    uint8_t B[kMaxRsParity + 1]{};
    C[0] = 1;
    size_t L = 0;
    for (size_t e = 0; e < s_er; ++e) {
        const size_t pos = erasures[e];
        if (pos >= n) return false;
        const uint8_t X = gf.exp[(n - 1 - pos) % 255];
        for (size_t i = L + 1; i > 0; --i) {
            C[i] ^= GfMul(X, C[i - 1]);
        }
        ++L;
    }
    std::copy(std::begin(C), std::end(C), std::begin(B));

    size_t m = 1;
    uint8_t b_val = 1;
    for (size_t r = s_er; r < nsym; ++r) {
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
            if (2 * L - s_er <= r) {
                L = r + 1 + s_er - L;
                std::copy(std::begin(T), std::end(T), std::begin(B));
                b_val = d;
                m = 1;
            } else {
                ++m;
            }
        }
    }
    if (L == 0 || L > nsym || (2 * L - s_er) > nsym) return false;

    // Chien search for error + erasure locations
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

    uint8_t work[255];
    std::copy(cw, cw + n, work);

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
        work[pos] ^= mag;
    }

    // Re-verify all syndromes are zero before committing in place
    for (size_t i = 0; i < nsym; ++i) {
        uint8_t s = 0;
        const auto& product = gf.products[i];
        for (size_t j = 0; j < n; ++j) {
            s = product[s] ^ work[j];
        }
        if (s != 0) return false;
    }
    std::copy(work, work + n, cw);
    return true;
}

bool RsDecodeInPlace(uint8_t* cw, size_t n, size_t nsym) {
    return RsDecodeWithErasures(cw, n, nsym, nullptr, 0);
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

inline int SampleLumSharp(const ZXing::ImageView& view, double x, double y, double alpha) {
    const int w1 = view.width() - 1;
    const int h1 = view.height() - 1;
    const double cx = std::clamp(x, 0.0, static_cast<double>(w1));
    const double cy = std::clamp(y, 0.0, static_cast<double>(h1));
    const int ix = static_cast<int>(std::floor(cx));
    const int iy = static_cast<int>(std::floor(cy));
    const int x1 = std::min(ix + 1, w1);
    const int y1 = std::min(iy + 1, h1);
    const double fx = cx - ix;
    const double fy = cy - iy;
    const double w00 = (1.0 - fx) * (1.0 - fy);
    const double w10 = fx * (1.0 - fy);
    const double w01 = (1.0 - fx) * fy;
    const double w11 = fx * fy;
    const size_t stride = static_cast<size_t>(view.rowStride());
    const uint8_t* base = view.data();
    const uint8_t* r0 = base + static_cast<size_t>(iy) * stride;
    const uint8_t* r1 = base + static_cast<size_t>(y1) * stride;
    const double c = r0[ix] * w00 + r0[x1] * w10 + r1[ix] * w01 + r1[x1] * w11;
    if (alpha <= 0.0) {
        return static_cast<int>(std::lround(c));
    }
    const int xm = std::max(0, ix - 1);
    const int x2 = std::min(ix + 2, w1);
    const int ym = std::max(0, iy - 1);
    const int y2 = std::min(iy + 2, h1);
    const uint8_t* rm = base + static_cast<size_t>(ym) * stride;
    const uint8_t* r2 = base + static_cast<size_t>(y2) * stride;
    const double l = r0[xm] * w00 + r0[ix] * w10 + r1[xm] * w01 + r1[ix] * w11;
    const double r = r0[x1] * w00 + r0[x2] * w10 + r1[x1] * w01 + r1[x2] * w11;
    const double u = rm[ix] * w00 + rm[x1] * w10 + r0[ix] * w01 + r0[x1] * w11;
    const double d = r1[ix] * w00 + r1[x1] * w10 + r2[ix] * w01 + r2[x1] * w11;
    return static_cast<int>(std::lround(c + alpha * (c - 0.25 * (l + r + u + d))));
}

// Projective base + 9-node biquadratic Lagrange residual surface: preserves exact
// projective tilt while smoothly modeling radial lens barrel / rolling-shutter curvature.
struct WarpGrid {
    Homography H;
    double half_span = 1.0;
    double mid = 0.0;
    // Residual deltas (px) at [r_idx: 0=top, 1=mid, 2=bot][c_idx: 0=left, 1=mid, 2=right]
    // Corners (0,0),(0,2),(2,0),(2,2) are zero (already anchored by H).
    double dx[3][3]{};
    double dy[3][3]{};
    bool has_warp = false;

    inline Point2f MapGrid(int r, int c, double du = 0.0, double dv = 0.0) const {
        Point2f p = H.Map(c + 0.5 + du, r + 0.5 + dv);
        if (!has_warp) return p;
        const double u = std::clamp((c + du - mid) / half_span, -1.0, 1.0);
        const double v = std::clamp((r + dv - mid) / half_span, -1.0, 1.0);
        const double lu[3] = {0.5 * u * (u - 1.0), 1.0 - u * u, 0.5 * u * (u + 1.0)};
        const double lv[3] = {0.5 * v * (v - 1.0), 1.0 - v * v, 0.5 * v * (v + 1.0)};
        // Only the 5 non-corner nodes (TM, ML, C, MR, BM) have non-zero residuals.
        const double w01 = lv[0] * lu[1];
        const double w10 = lv[1] * lu[0];
        const double w11 = lv[1] * lu[1];
        const double w12 = lv[1] * lu[2];
        const double w21 = lv[2] * lu[1];
        p.x += w01 * dx[0][1] + w10 * dx[1][0] + w11 * dx[1][1] + w12 * dx[1][2] + w21 * dx[2][1];
        p.y += w01 * dy[0][1] + w10 * dy[1][0] + w11 * dy[1][1] + w12 * dy[1][2] + w21 * dy[2][1];
        return p;
    }
};

// Continuous grayscale symmetry score for a 7x7 finder (is_br=true for hollow-dot BR).
double ScoreCornerContinuous(const ZXing::ImageView& view, double cx, double cy,
                             const Point2f& u_unit, const Point2f& v_unit,
                             double mod_px, bool is_br) {
    double white_sum = 0.0, dark_sum = 0.0, sym_pen = 0.0;
    const double r_in = 2.0 * mod_px;
    const double r_out = 3.0 * mod_px;
    const double axes[4][2] = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}};
    double l_ring[4]{}, d_ring[4]{};
    for (int k = 0; k < 4; ++k) {
        const double dx = axes[k][0] * u_unit.x + axes[k][1] * v_unit.x;
        const double dy = axes[k][0] * u_unit.y + axes[k][1] * v_unit.y;
        l_ring[k] = SampleLumBilinear(view, cx + dx * r_in, cy + dy * r_in);
        d_ring[k] = SampleLumBilinear(view, cx + dx * r_out, cy + dy * r_out);
        white_sum += l_ring[k];
        dark_sum += d_ring[k];
        const double r1 = SampleLumBilinear(view, cx + dx * mod_px, cy + dy * mod_px) * 0.5;
        if (is_br) white_sum += r1;
        else dark_sum += r1;
    }
    sym_pen += std::abs(d_ring[0] - d_ring[1]) + std::abs(d_ring[2] - d_ring[3]);
    sym_pen += std::abs(l_ring[0] - l_ring[1]) + std::abs(l_ring[2] - l_ring[3]);
    const double diags[4][2] = {{1, 1}, {1, -1}, {-1, 1}, {-1, -1}};
    for (int k = 0; k < 4; ++k) {
        const double dx = diags[k][0] * u_unit.x + diags[k][1] * v_unit.x;
        const double dy = diags[k][0] * u_unit.y + diags[k][1] * v_unit.y;
        white_sum += SampleLumBilinear(view, cx + dx * r_in, cy + dy * r_in) * 0.7;
        dark_sum += SampleLumBilinear(view, cx + dx * r_out, cy + dy * r_out) * 0.7;
    }
    return (white_sum - dark_sum) - 0.85 * sym_pen;
}

void RefineCornerSubpixel(const ZXing::ImageView& view, Point2f& pt,
                          const Point2f& u_unit, const Point2f& v_unit,
                          double mod_px, bool is_br, double max_shift_mod) {
    double bx = pt.x, by = pt.y;
    double best = ScoreCornerContinuous(view, bx, by, u_unit, v_unit, mod_px, is_br);
    const double ox0 = bx, oy0 = by;
    const double lim = mod_px * max_shift_mod;
    for (double step : {0.40, 0.16, 0.06}) {
        const double cx = bx, cy = by;
        for (int dy = -2; dy <= 2; ++dy) {
            for (int dx = -2; dx <= 2; ++dx) {
                if (dx == 0 && dy == 0) continue;
                const double nx = cx + dx * step * mod_px;
                const double ny = cy + dy * step * mod_px;
                if (nx < 3.0 || nx >= view.width() - 3.0 || ny < 3.0 || ny >= view.height() - 3.0) continue;
                if (std::hypot(nx - ox0, ny - oy0) > lim) continue;
                const double sc = ScoreCornerContinuous(view, nx, ny, u_unit, v_unit, mod_px, is_br);
                if (sc > best) {
                    best = sc;
                    bx = nx;
                    by = ny;
                }
            }
        }
    }
    pt.x = bx;
    pt.y = by;
}

double ScoreGridPhase(const ZXing::ImageView& view, const Point2f& tl, const Point2f& tr,
                      const Point2f& bl, const Point2f& br, int n, double alpha) {
    const Point2f src[4] = {{3.5, 3.5}, {n - 3.5, 3.5}, {3.5, n - 3.5}, {n - 3.5, n - 3.5}};
    const Point2f dst[4] = {tl, tr, bl, br};
    Homography H;
    if (!ComputeHomography(src, dst, H)) return -1e9;
    double score = 0.0;
    const int step = (n >= 100) ? 2 : 2;
    for (int k = 8; k < n - 8; k += step) {
        if (n >= 105 && k >= 36 && k <= n - 37) continue;
        const double sgn = ((k & 1) == 0) ? -1.0 : 1.0;
        const Point2f pts[4] = {
            H.Map(k + 0.5, 6.5),
            H.Map(k + 0.5, n - 6.5),
            H.Map(6.5, k + 0.5),
            H.Map(n - 6.5, k + 0.5),
        };
        for (int t = 0; t < 4; ++t) {
            score += sgn * SampleLumSharp(view, pts[t].x, pts[t].y, alpha);
        }
    }
    const double cx4[4] = {3.5, n - 3.5, 3.5, n - 3.5};
    const double cy4[4] = {3.5, 3.5, n - 3.5, n - 3.5};
    for (int i = 0; i < 4; ++i) {
        const double ox = cx4[i], oy = cy4[i];
        for (int sgn_d : {-1, 1}) {
            const Point2f hi = H.Map(ox + sgn_d * 2.0, oy), vi = H.Map(ox, oy + sgn_d * 2.0);
            const Point2f ho = H.Map(ox + sgn_d * 3.0, oy), vo = H.Map(ox, oy + sgn_d * 3.0);
            score += 0.6 * (SampleLumSharp(view, hi.x, hi.y, alpha) + SampleLumSharp(view, vi.x, vi.y, alpha));
            score -= 0.6 * (SampleLumSharp(view, ho.x, ho.y, alpha) + SampleLumSharp(view, vo.x, vo.y, alpha));
        }
    }
    return score;
}

void RefineQuadWithTiming(const ZXing::ImageView& view, Point2f& tl, Point2f& tr,
                          Point2f& bl, Point2f& br, int n, double true_mod) {
    const double alpha = (true_mod < 2.2) ? 1.0 : 0.4;
    Point2f* corners[4] = {&tl, &tr, &bl, &br};
    double cur = ScoreGridPhase(view, tl, tr, bl, br, n, alpha);
    const double d_lim = true_mod * 0.75;
    const Point2f orig[4] = {tl, tr, bl, br};
    for (double step : {0.36, 0.16, 0.06}) {
        const double st = step * true_mod;
        for (int ci = 0; ci < 4; ++ci) {
            const Point2f base = *corners[ci];
            Point2f best_pt = base;
            for (int dy = -1; dy <= 1; ++dy) {
                for (int dx = -1; dx <= 1; ++dx) {
                    if (dx == 0 && dy == 0) continue;
                    const Point2f cand{base.x + dx * st, base.y + dy * st};
                    if (std::hypot(cand.x - orig[ci].x, cand.y - orig[ci].y) > d_lim) continue;
                    *corners[ci] = cand;
                    const double sc = ScoreGridPhase(view, tl, tr, bl, br, n, alpha);
                    if (sc > cur) {
                        cur = sc;
                        best_pt = cand;
                    }
                }
            }
            *corners[ci] = best_pt;
        }
    }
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
        std::vector<uint8_t> high_contrast(static_cast<size_t>(bw) * bh, 0);

        for (int by = 0; by < bh; ++by) {
            const int py0 = oy + (by << kShift);
            const int py1 = std::min(ey, py0 + kBlock);
            for (int bx = 0; bx < bw; ++bx) {
                const int px0 = ox + (bx << kShift);
                const int px1 = std::min(ex, px0 + kBlock);
                uint8_t lo = 255, hi = 0;
                int sum = 0, sum_sq = 0, cnt = 0;
                // Sample every 2nd pixel inside each 16x16 block (~64 samples/block, <0.25 ms for 1080p)
                for (int y = py0; y < py1; y += 2) {
                    const uint8_t* row = view.data() + static_cast<size_t>(y) * view.rowStride();
                    for (int x = px0; x < px1; x += 2) {
                        const uint8_t v = row[x];
                        if (v < lo) lo = v;
                        if (v > hi) hi = v;
                        sum += v;
                        sum_sq += static_cast<int>(v) * static_cast<int>(v);
                        ++cnt;
                    }
                }
                const size_t idx = static_cast<size_t>(by) * bw + bx;
                const uint8_t diff = static_cast<uint8_t>(hi - lo);
                const int mean = cnt > 0 ? sum / cnt : 128;
                const int var = cnt > 0 ? std::max(0, sum_sq / cnt - mean * mean) : 0;
                // Require both dynamic range and variance (stddev >= 12) so noisy
                // flat quiet zones under dark short exposure are not misclassified
                // as high-contrast module blocks.
                const bool is_hc = diff >= 20 && var >= 144;
                high_contrast[idx] = is_hc ? 1 : 0;
                if (is_hc) {
                    // Blend midpoint & mean so heavily black or white blocks stay centered
                    const int mid = (static_cast<int>(lo) + static_cast<int>(hi)) / 2;
                    raw[idx] = static_cast<uint8_t>((mid * 2 + mean) / 3);
                } else {
                    raw[idx] = static_cast<uint8_t>(mean);
                }
            }
        }

        // Ignore flat quiet zones when estimating local screen contrast.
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
                        if (high_contrast[nidx]) {
                            hc[hc_n++] = raw[nidx];
                        }
                    }
                }
                if (hc_n > 0) {
                    std::sort(hc, hc + hc_n);
                    // A dark bezel can occupy half the window at a corner.
                    // Blend towards the upper quintile, limiting the shift
                    // so a bright glare patch cannot dominate the threshold.
                    const int median = hc[hc_n / 2];
                    const int upper = hc[hc_n * 4 / 5];
                    thresh[static_cast<size_t>(by) * bw + bx] = median + std::min(18, (upper - median) / 2);
                } else {
                    thresh[static_cast<size_t>(by) * bw + bx] =
                        static_cast<uint8_t>(all_sum / std::max(1, all_n));
                }
            }
        }
        // At grid intersections the quiet zones can dominate a 3x3
        // window. Clip isolated threshold spikes to the surrounding
        // screen level, keeping smooth illumination gradients intact.
        const auto local = thresh;
        for (int by = 1; by + 1 < bh; ++by) {
            for (int bx = 1; bx + 1 < bw; ++bx) {
                const size_t i = static_cast<size_t>(by) * bw + bx;
                if (!high_contrast[i]) continue;
                const int a = local[i - bw - 1], b = local[i - bw + 1];
                const int c = local[i + bw - 1], d = local[i + bw + 1];
                const int mid = (a + b + c + d - std::min({a, b, c, d}) - std::max({a, b, c, d})) / 2;
                if (std::abs(local[i] - mid) > 12) thresh[i] = static_cast<uint8_t>(mid);
            }
        }
    }

    inline uint8_t ThreshAt(int x, int y) const {
        const int bx = std::clamp((x - ox) >> kShift, 0, bw - 1);
        const int by = std::clamp((y - oy) >> kShift, 0, bh - 1);
        return thresh[static_cast<size_t>(by) * bw + bx];
    }

    inline double ThreshAtBilinear(double x, double y) const {
        if (bw <= 1 || bh <= 1) {
            return static_cast<double>(ThreshAt(static_cast<int>(std::lround(x)), static_cast<int>(std::lround(y))));
        }
        const double fx_pos = std::clamp((x - (ox + 7.5)) / static_cast<double>(kBlock), 0.0, static_cast<double>(bw - 1));
        const double fy_pos = std::clamp((y - (oy + 7.5)) / static_cast<double>(kBlock), 0.0, static_cast<double>(bh - 1));
        const int bx0 = static_cast<int>(std::floor(fx_pos));
        const int by0 = static_cast<int>(std::floor(fy_pos));
        const int bx1 = std::min(bx0 + 1, bw - 1);
        const int by1 = std::min(by0 + 1, bh - 1);
        const double fx = fx_pos - bx0;
        const double fy = fy_pos - by0;
        const size_t r0 = static_cast<size_t>(by0) * bw;
        const size_t r1 = static_cast<size_t>(by1) * bw;
        const double t0 = thresh[r0 + bx0] * (1.0 - fx) + thresh[r0 + bx1] * fx;
        const double t1 = thresh[r1 + bx0] * (1.0 - fx) + thresh[r1 + bx1] * fx;
        return t0 * (1.0 - fy) + t1 * fy;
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

inline bool CheckRatio11311(const int runs[5], double small_slack = 0.45) {
    const int total = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
    if (total < 7) return false;
    // Reject 1:1:1:1:1 checkerboard/timing patterns: center bar must be ~3x the ring width.
    if (runs[2] * 10 < (runs[1] + runs[3]) * 9 || runs[2] < runs[0] + runs[4] / 2) {
        return false;
    }
    const double mod = total / 7.0;
    // Allow sub-pixel edge quantization slack when modules are only 2-3 px wide.
    const double tol = mod * 0.50 + (total <= 24 ? small_slack : 0.0);
    return std::abs(runs[0] - mod) <= tol &&
           std::abs(runs[1] - mod) <= tol &&
           std::abs(runs[2] - 3.0 * mod) <= 3.0 * tol &&
           std::abs(runs[3] - mod) <= tol &&
           std::abs(runs[4] - mod) <= tol;
}

int FinderHits2D(const ZXing::ImageView& view, const HybridBlockGrid& grid,
                    double cx, double cy, double mod_px) {
    int hits = 0;
    const double d1 = mod_px * 0.9, d2 = mod_px * 1.9, d3 = mod_px * 2.85;
    const double dirs[8][2] = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}, {1, 1}, {1, -1}, {-1, 1}, {-1, -1}};
    for (const auto& d : dirs) {
        if (grid.IsDark(view, cx + d[0] * d1, cy + d[1] * d1)) ++hits;
        if (!grid.IsDark(view, cx + d[0] * d2, cy + d[1] * d2)) ++hits;
        if (grid.IsDark(view, cx + d[0] * d3, cy + d[1] * d3)) ++hits;
    }
    return hits;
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
    if (!CheckRatio11311(runs, 0.62)) return false;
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
        return scale_ok && CheckRatio11311(runs, 0.55);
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
    int x0, int y0, int x1, int y1, int row_step, bool edge_rows)
{
    std::vector<FinderCenter> centers;
    x0 = std::clamp(x0, 0, view.width());
    x1 = std::clamp(x1, x0, view.width());
    y0 = std::clamp(y0, 0, view.height());
    y1 = std::clamp(y1, y0, view.height());
    if (x1 - x0 < 14 || y1 - y0 < 14) return centers;

    for (int y = y0; y < y1; y += row_step) {
        if (edge_rows && y - y0 >= (y1 - y0) / 4 && y1 - y > (y1 - y0) / 4) continue;
        const uint8_t* row = view.data() + static_cast<size_t>(y) * view.rowStride();
        int runs[5]{};
        int state = 0; // 0:B, 1:W, 2:B, 3:W, 4:B
        // A finder ending exactly at the right crop boundary has no
        // trailing white pixel. Flush the last run with one synthetic
        // separator. Never read beyond the exclusive crop (or row stride).
        const int gby = std::clamp((y - grid.oy) >> HybridBlockGrid::kShift, 0, grid.bh - 1);
        const uint8_t* trow = grid.thresh.data() + static_cast<size_t>(gby) * grid.bw;
        for (int x = x0;; ++x) {
            const bool dark = x < x1 && row[x] < trow[std::clamp((x - grid.ox) >> HybridBlockGrid::kShift, 0, grid.bw - 1)];
            if ((state & 1) == 0) { // expecting dark
                if (dark) {
                    runs[state]++;
                } else {
                    if (state == 4) {
                        if (CheckRatio11311(runs, 0.62)) {
                            const int total = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
                            const double h_mod = total / 7.0;
                            if (h_mod >= 1.32) {
                            const double h_cx = x - 0.5 - runs[4] - runs[3] - runs[2] * 0.5;
                            double v_cy = 0.0, v_mod = 0.0;
                            const int icx = std::clamp(static_cast<int>(std::lround(h_cx)), x0, x1 - 1);
                            if (VerifyVertical11311(view, grid, icx, y, h_mod, v_cy, v_mod) &&
                                std::abs(h_mod - v_mod) <= std::max(1.5, 0.35 * std::max(h_mod, v_mod))) {
                                const double avg_mod = 0.5 * (h_mod + v_mod);
                                const int icy = std::clamp(static_cast<int>(std::lround(v_cy)), y0, y1 - 1);
                                // At two pixels per module, a diagonal can lose a whole
                                // white run to blur. Strong ring agreement on eight rays
                                // can confirm the two axial runs independently.
                                const int hits = FinderHits2D(view, grid, h_cx, v_cy, avg_mod);
                                if (hits >= 20 || (hits >= 17 && VerifyDiagonal11311(view, grid, icx, icy, avg_mod))) {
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
                    Point2f& br, const Point2f& u_unit, const Point2f& v_unit,
                    double mod_px, bool allow_wide = true)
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
    // Check immediate +-3px neighborhood first so well-predicted tiles stay locked on true BR.
    if (best_score < 34) {
        for (int dy = -3; dy <= 3; ++dy) {
            const double cy = br.y + dy;
            if (cy < 4 || cy >= view.height() - 4) continue;
            for (int dx = -3; dx <= 3; ++dx) {
                if (dx == 0 && dy == 0) continue;
                const double cx = br.x + dx;
                if (cx < 4 || cx >= view.width() - 4) continue;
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
    }
    const int local_best = best_score;
    const int search_r = std::max(10, static_cast<int>(std::ceil(mod_px * 11.0)));
    const int coarse_step = std::max(2, static_cast<int>(std::lround(mod_px * 0.75)));
    if (allow_wide && best_score < (local_best >= 22 ? 30 : 34)) {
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
                const int min_need = (local_best >= 22 && d2 > 16.0) ? (local_best + 6) : -999;
                if (sc >= min_need && (sc > best_score || (sc == best_score && d2 < best_dist2))) {
                    best_score = sc;
                    best_dist2 = d2;
                    best_x = cx;
                    best_y = cy;
                }
            }
        }
    }
    // Stage 2: 1-pixel fine search around peak when not already strongly locked
    if (best_score < 38) {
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
    }
    if (best_score < 20) return false;
    br.x = best_x;
    br.y = best_y;

    // Stage 3: constrained sub-pixel refinement of the 7x7 dark outer ring
    const double s1_x = best_x, s1_y = best_y;
    const double inner_r = mod_px * 2.2;
    const double outer_r = mod_px * 3.45;
    for (int iter = 0; iter < 2; ++iter) {
        const int rad = std::max(6, static_cast<int>(std::ceil(mod_px * 3.8)));
        const int x0 = std::clamp(static_cast<int>(std::lround(br.x)) - rad, 0, view.width() - 1);
        const int x1 = std::clamp(static_cast<int>(std::lround(br.x)) + rad, 0, view.width() - 1);
        const int y0 = std::clamp(static_cast<int>(std::lround(br.y)) - rad, 0, view.height() - 1);
        const int y1 = std::clamp(static_cast<int>(std::lround(br.y)) + rad, 0, view.height() - 1);
        double sum_x = 0.0, sum_y = 0.0, weight_sum = 0.0;
        int count = 0;
        for (int y = y0; y <= y1; ++y) {
            const uint8_t* row = view.data() + static_cast<size_t>(y) * view.rowStride();
            for (int x = x0; x <= x1; ++x) {
                const double dx = x - br.x;
                const double dy = y - br.y;
                const double du = std::abs(dx * u_unit.x + dy * u_unit.y);
                const double dv = std::abs(dx * v_unit.x + dy * v_unit.y);
                const double cheb = std::max(du, dv);
                const uint8_t th = grid.ThreshAt(x, y);
                if (cheb >= inner_r && cheb <= outer_r && row[x] < th) {
                    const double w = static_cast<double>(th - row[x]);
                    sum_x += x * w;
                    sum_y += y * w;
                    weight_sum += w;
                    ++count;
                }
            }
        }
        if (count < 8 || weight_sum <= 0.0) return false;
        const double nx = sum_x / weight_sum;
        const double ny = sum_y / weight_sum;
        if (std::hypot(nx - s1_x, ny - s1_y) <= mod_px * 0.75) {
            br.x = nx;
            br.y = ny;
        } else {
            br.x = s1_x;
            br.y = s1_y;
            break;
        }
    }
    if (mod_px < 2.7) {
        br.x = s1_x;
        br.y = s1_y;
        RefineCornerSubpixel(view, br, u_unit, v_unit, mod_px, true, 0.85);
    }
    return true;
}

// v3 uses 25 protected 5x5 targets, spaced 32 modules apart. Fit residuals
// in module coordinates so the same search works at any sensor rotation.
struct AlignmentMesh {
    Point2f offsets[5][5]{};

    bool Fit(const ZXing::ImageView& view, const Homography& H) {
        int found = 0;
        for (int y = 0; y < 5; ++y) {
            for (int x = 0; x < 5; ++x) {
                const double u = 11.5 + 32 * x, v = 11.5 + 32 * y;
                Point2f best{};
                double peak = 0;
                for (double step : {0.55, 0.18, 0.06}) {
                    const Point2f origin = best;
                    const int radius = step > 0.5 ? 3 : 1;
                    for (int j = -radius; j <= radius; ++j) {
                        for (int i = -radius; i <= radius; ++i) {
                            const double du = origin.x + step * i, dv = origin.y + step * j;
                            int black = 0, white = 0;
                            for (int r = -2; r <= 2; ++r) {
                                for (int c = -2; c <= 2; ++c) {
                                    const auto p = H.Map(u + du + c, v + dv + r);
                                    const int lum = SampleLumBilinear(view, p.x, p.y);
                                    if (std::max(std::abs(r), std::abs(c)) == 1) white += lum;
                                    else black += lum;
                                }
                            }
                            const double score = white / 8.0 - black / 17.0 - 2 * (du * du + dv * dv);
                            if (score > peak) {
                                peak = score;
                                best = {du, dv};
                            }
                        }
                    }
                }
                if (peak >= 15) {
                    offsets[y][x] = best;
                    ++found;
                }
            }
        }
        return found >= 16;
    }

    // Interpolate between neighbouring targets. Taper the residual at
    // the outer finders, whose centres already define the homography.
    Point2f At(int r, int c) const {
        const double x = std::clamp((c - 11) / 32.0, 0.0, 4.0);
        const double y = std::clamp((r - 11) / 32.0, 0.0, 4.0);
        const int i = std::min(3, static_cast<int>(x));
        const int j = std::min(3, static_cast<int>(y));
        const double fx = x - i, fy = y - j;
        const int last = kDenseSide - 1;
        const int corner_distance = std::max(std::min(r, last - r), std::min(c, last - c));
        const double weight = std::clamp((corner_distance - 3) / 8.0, 0.0, 1.0);
        const auto blend = [&](double Point2f::*axis) {
            const double a = offsets[j][i].*axis * (1 - fx) + offsets[j][i + 1].*axis * fx;
            const double b = offsets[j + 1][i].*axis * (1 - fx) + offsets[j + 1][i + 1].*axis * fx;
            return weight * ((1 - fy) * a + fy * b);
        };
        return {blend(&Point2f::x), blend(&Point2f::y)};
    }
};

// Unknown headers in a wide tracked window often belong to a triangle
// spanning two tiles. Check the alternating tracks near all four corners
// before spending a full alignment search on such a candidate.
bool PlausibleMesh(const ZXing::ImageView& view, const HybridBlockGrid& grid, const Homography& H) {
    int hits = 0;
    for (int i = 8; i < 16; ++i) {
        for (int k : {i, kDenseSide - 1 - i}) {
            for (int edge : {6, kDenseSide - 7}) {
                for (auto p : {H.Map(k + 0.5, edge + 0.5), H.Map(edge + 0.5, k + 0.5)}) {
                    const bool dark = SampleLumBilinear(view, p.x, p.y) < grid.ThreshAtBilinear(p.x, p.y);
                    hits += dark == ((k & 1) == 0);
                }
            }
        }
    }
    return hits >= 44;
}

inline bool V3Axis(int x) {
    return x % 32 >= 9 && x % 32 <= 13;
}

inline int MaskDelta(int id, int r, int c) {
    switch (id) {
        case 1: return (r / 2 + c / 3) & 1;
        case 2: return (r / 3 + c / 2) & 1;
        case 3: return ((r + c) / 3) & 1;
        default: return 0;
    }
}

bool ParseHeaderCopy(const uint8_t raw16[kHeaderTotal], int expected_n, size_t& out_payload_len, size_t& out_rs_parity, uint8_t& out_version, uint8_t& out_mask) {
    uint8_t buf[kHeaderTotal];
    std::copy(raw16, raw16 + kHeaderTotal, buf);
    if (!RsDecodeInPlace(buf, kHeaderTotal, kHeaderParity)) return false;
    if (buf[0] != kMagic0 || buf[1] != kMagic1) return false;
    if (buf[2] != kVersion1 && buf[2] != kVersion2 && buf[2] != kVersion3) return false;
    if (buf[2] == kVersion3 && (expected_n != kDenseSide || buf[5] > 3 || buf[4] != 16)) return false;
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
    out_mask = buf[2] == kVersion3 ? buf[5] : 0;
    return true;
}

// Worker-local geometric hints only. No pixels or payloads survive a call.
// With a stationary camera the previous corners and residuals can bypass
// finder detection. A failed header or RS check falls back to normal tracking.
struct DensePose {
    Bbox box{};
    Point2f tl{}, tr{}, bl{}, br{};
    double mod = 0;
    bool curved = false;
    AlignmentMesh mesh{};
};
struct PoseCache {
    std::array<DensePose, MaxTrackedCodes> poses{};
    size_t next = 0;

    DensePose* Find(const Bbox& box) {
        for (auto& pose : poses)
            if (pose.box == box) return &pose;
        return nullptr;
    }

    void Save(const DensePose& pose) {
        if (auto* existing = Find(pose.box)) *existing = pose;
        else {
            poses[next] = pose;
            next = (next + 1) % poses.size();
        }
    }
};
thread_local PoseCache dense_cache;

std::optional<DecodeResult> TryDecodeQuad(
    const ZXing::ImageView& view, const HybridBlockGrid& grid,
    const Point2f& tl, const Point2f& tr, const Point2f& bl, const Point2f& br,
    double mod_px, int grid_side, const DensePose* cached = nullptr, bool quick = false)
{
    const double d_top = std::hypot(tr.x - tl.x, tr.y - tl.y);
    const double d_left = std::hypot(bl.x - tl.x, bl.y - tl.y);
    const double avg_span = 0.5 * (d_top + d_left);
    int n_est = static_cast<int>(std::lround(avg_span / std::max(1.0, mod_px))) + 7;
    if ((n_est & 1) == 0) n_est += 1;
    n_est = std::clamp(n_est, kMinSide, kMaxSide);

    const double sharp_alpha = (mod_px < 2.15) ? 1.45 : (mod_px < 2.55 ? 0.65 : 0.0);
    const auto sample_bit_warp = [&](const WarpGrid& W, int r, int c, double du, double dv,
                                     double alpha_val, int thresh_bias, int* out_margin = nullptr) -> uint8_t {
        const Point2f p = W.MapGrid(r, c, du, dv);
        const int lum = SampleLumSharp(view, p.x, p.y, alpha_val);
        const double thr = grid.ThreshAtBilinear(p.x, p.y) + thresh_bias;
        if (out_margin) {
            *out_margin = std::clamp(static_cast<int>(std::lround(std::abs(lum - thr))), 0, 255);
        }
        const uint8_t dark = lum < thr ? 1 : 0;
        const uint8_t mask = ((r + c) & 1) == 0 ? 1 : 0;
        return dark ^ mask;
    };

    // Rank odd grid sizes in [n_est - 16, n_est + 16] by timing-track agreement
    // along top (row 0) and left (col 0) edges so blurred finder widths never miss the true N.
    struct NScore { int n; int score; int max_score; int anchor_score; int anchor_max; int dist; };
    std::vector<NScore> ranked;
    ranked.reserve(17);
    const auto sample_dark_raw = [&](const Homography& H, int r, int c) -> bool {
        const Point2f p = H.Map(c + 0.5, r + 0.5);
        const int lum = SampleLumSharp(view, p.x, p.y, sharp_alpha);
        const int ix = std::clamp(static_cast<int>(std::lround(p.x)), 0, view.width() - 1);
        const int iy = std::clamp(static_cast<int>(std::lround(p.y)), 0, view.height() - 1);
        return lum < grid.ThreshAt(ix, iy);
    };
    // A validated tracked size bypasses dimension search. Full scans always
    // rediscover the size. Header, RS and payload checks remain unchanged.
    if (grid_side >= kMinSide && grid_side <= kMaxSide && (grid_side & 1)) {
        ranked.push_back({grid_side, 1, 1, 1, 1, 0});
    } else for (int delta = -16; delta <= 16; delta += 2) {
        const int n = n_est + delta;
        if (n < kMinSide || n > kMaxSide || (n & 1) == 0) continue;
        const Point2f src[4] = {{3.5, 3.5}, {n - 3.5, 3.5}, {3.5, n - 3.5}, {n - 3.5, n - 3.5}};
        const Point2f dst[4] = {tl, tr, bl, br};
        Homography H;
        if (!ComputeHomography(src, dst, H)) continue;
        int sc = 0, sc_max = 0;
        int asc = 0, asc_max = 0;
        const int span = n - 16;
        // An even stride would test only the dark half of the timing pattern.
        const int step = std::max(1, span / 12) | 1;
        // Perimeter timing tracks live at r=6, r=n-7, c=6, c=n-7 with dark == (((r+c)&1)==0).
        // Rank N uniformly across the full edge; also track corner-anchor agreement so
        // barrel-bowed edges are not rejected prematurely at the 62% gate.
        for (int k = 8; k < n - 8; k += step) {
            const bool want = (k & 1) == 0;
            const bool near_corner = (k < 28 || k > n - 29);
            const int hits =
                (sample_dark_raw(H, 6, k) == want ? 1 : 0) +
                (sample_dark_raw(H, n - 7, k) == want ? 1 : 0) +
                (sample_dark_raw(H, k, 6) == want ? 1 : 0) +
                (sample_dark_raw(H, k, n - 7) == want ? 1 : 0);
            sc += hits;
            sc_max += 4;
            if (near_corner) {
                asc += hits;
                asc_max += 4;
            }
        }
        ranked.push_back({n, sc, sc_max, asc, asc_max, std::abs(delta)});
    }
    std::sort(ranked.begin(), ranked.end(), [](const NScore& a, const NScore& b) {
        const int pa = a.max_score > 0 ? (a.score * 1000) / a.max_score : 0;
        const int pb = b.max_score > 0 ? (b.score * 1000) / b.max_score : 0;
        if (pa != pb) return pa > pb;
        return a.dist < b.dist;
    });
    const size_t try_count = std::min<size_t>(ranked.size(), 7);
    for (size_t ci = 0; ci < try_count; ++ci) {
        // Fake inter-tile quads score around ~50% on perimeter timing tracks; allow barrel-bowed
        // tiles whose corner anchors agree even if mid-edge points sag off the chord.
        const bool full_ok = ranked[ci].max_score == 0 || ranked[ci].score * 100 >= ranked[ci].max_score * 62;
        const bool anchor_ok = ranked[ci].anchor_max > 0 && ranked[ci].anchor_score * 100 >= ranked[ci].anchor_max * 75;
        // Sorting by full-edge score does not order the corner scores.
        if (grid_side == 0 && !full_ok && !anchor_ok) {
            continue;
        }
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
        const double true_mod_n = avg_span / std::max(1, n - 7);
        uint8_t mask_id = 0;
        AlignmentMesh mesh;
        if (cached && cached->curved) mesh = cached->mesh;
        bool fit_attempted = false, fit_ok = false;
        const auto fit_mesh = [&]() {
            if (!fit_attempted) {
                fit_attempted = true;
                fit_ok = mesh.Fit(view, H);
            }
            return fit_ok;
        };
        auto sample_header_and_parse = [&](const WarpGrid& W, double pdu, double pdv, double hdr_alpha,
                                           size_t& out_len, size_t& out_par, uint8_t& out_ver,
                                           size_t& out_bit_idx, int& out_cr, int& out_cc, bool local = false) -> bool {
            std::fill(std::begin(hdr_bytes), std::end(hdr_bytes), 0);
            size_t bidx = 0;
            const size_t hdr_bits = kHeaderTotal * kHeaderCopies * 8;
            int cr = 0, cc = 0;
            for (int r = 0; r < n && bidx < hdr_bits; ++r) {
                for (int c = 0; c < n && bidx < hdr_bits; ++c) {
                    if (IsFunctionModule(n, r, c, false)) continue;
                    const Point2f offset = local ? mesh.At(r, c) : Point2f{};
                    if (sample_bit_warp(W, r, c, pdu + offset.x, pdv + offset.y, hdr_alpha, 0, nullptr)) {
                        hdr_bytes[bidx >> 3] |= static_cast<uint8_t>(1u << (7 - (bidx & 7)));
                    }
                    ++bidx;
                    cr = r;
                    cc = c;
                }
            }
            out_bit_idx = bidx;
            out_cr = cr;
            out_cc = cc;
            return ParseHeaderCopy(hdr_bytes, n, out_len, out_par, out_ver, mask_id) ||
                   ParseHeaderCopy(hdr_bytes + kHeaderTotal, n, out_len, out_par, out_ver, mask_id);
        };

        // Shared builder for timing-locked 9-node biquadratic WarpGrid (handles barrel/rolling warp).
        const auto build_warp_grid = [&](const Homography& Hbase, WarpGrid& Wout) -> bool {
            const int mid = n / 2;
            Wout = WarpGrid{};
            Wout.H = Hbase;
            Wout.mid = static_cast<double>(mid);
            Wout.half_span = std::max(1.0, mid - 3.0);
            const double ta = (true_mod_n < 2.2) ? 1.0 : 0.4;
            const int k_lo = std::max(8, mid - 14);
            const int k_hi = std::min(n - 9, mid + 14);
            auto find_edge_delta = [&](bool horiz, int fixed_rc, double& out_dx, double& out_dy) {
                double bu = 0.0, bv = 0.0, best = -1e12;
                for (double step : {0.55, 0.18, 0.06}) {
                    const double cu = bu, cv = bv;
                    for (int iv = -2; iv <= 2; ++iv) {
                        for (int iu = -2; iu <= 2; ++iu) {
                            const double u = cu + iu * step;
                            const double v = cv + iv * step;
                            if (std::abs(u) > 1.5 || std::abs(v) > 2.5) continue;
                            double sc = 0.0;
                            for (int k = k_lo; k <= k_hi; ++k) {
                                const double sgn = ((k & 1) == 0) ? -1.0 : 1.0;
                                const Point2f p = horiz
                                    ? Hbase.Map(k + 0.5 + u, fixed_rc + 0.5 + v)
                                    : Hbase.Map(fixed_rc + 0.5 + u, k + 0.5 + v);
                                sc += sgn * SampleLumSharp(view, p.x, p.y, ta);
                            }
                            if (sc > best) { best = sc; bu = u; bv = v; }
                        }
                    }
                }
                const Point2f nom = horiz ? Hbase.Map(mid + 0.5, fixed_rc + 0.5)
                                          : Hbase.Map(fixed_rc + 0.5, mid + 0.5);
                const Point2f act = horiz ? Hbase.Map(mid + 0.5 + bu, fixed_rc + 0.5 + bv)
                                          : Hbase.Map(fixed_rc + 0.5 + bu, mid + 0.5 + bv);
                out_dx = act.x - nom.x;
                out_dy = act.y - nom.y;
            };
            find_edge_delta(true, 6, Wout.dx[0][1], Wout.dy[0][1]);
            find_edge_delta(true, n - 7, Wout.dx[2][1], Wout.dy[2][1]);
            find_edge_delta(false, 6, Wout.dx[1][0], Wout.dy[1][0]);
            find_edge_delta(false, n - 7, Wout.dx[1][2], Wout.dy[1][2]);
            if (n >= kCenterMinSide) {
                double cu_off = 0.0, cv_off = 0.0, best_c = -1e12;
                for (double step : {0.50, 0.16, 0.05}) {
                    const double bx = cu_off, by = cv_off;
                    for (int iv = -2; iv <= 2; ++iv) {
                        for (int iu = -2; iu <= 2; ++iu) {
                            const double ox = bx + iu * step;
                            const double oy = by + iv * step;
                            if (std::abs(ox) > 2.2 || std::abs(oy) > 2.2) continue;
                            int dsum = 0, dcnt = 0, lsum = 0, lcnt = 0;
                            for (int dr = -2; dr <= 2; ++dr) {
                                for (int dc = -2; dc <= 2; ++dc) {
                                    const bool want_d = (dr == -2 || dr == 2 || dc == -2 || dc == 2 || (dr == 0 && dc == 0));
                                    const Point2f pt = Hbase.Map(mid + dc + 0.5 + ox, mid + dr + 0.5 + oy);
                                    const int lum = SampleLumBilinear(view, pt.x, pt.y);
                                    if (want_d) { dsum += lum; ++dcnt; }
                                    else { lsum += lum; ++lcnt; }
                                }
                            }
                            const double sc = (lcnt > 0 && dcnt > 0)
                                ? (static_cast<double>(lsum) / lcnt - static_cast<double>(dsum) / dcnt)
                                : 0.0;
                            if (sc > best_c) { best_c = sc; cu_off = ox; cv_off = oy; }
                        }
                    }
                }
                const Point2f nom_c = Hbase.Map(mid + 0.5, mid + 0.5);
                const Point2f act_c = Hbase.Map(mid + 0.5 + cu_off, mid + 0.5 + cv_off);
                Wout.dx[1][1] = act_c.x - nom_c.x;
                Wout.dy[1][1] = act_c.y - nom_c.y;
            } else {
                Wout.dx[1][1] = 0.25 * (Wout.dx[0][1] + Wout.dx[2][1] + Wout.dx[1][0] + Wout.dx[1][2]);
                Wout.dy[1][1] = 0.25 * (Wout.dy[0][1] + Wout.dy[2][1] + Wout.dy[1][0] + Wout.dy[1][2]);
            }
            Wout.has_warp = true;
            return true;
        };

        const bool near_best = ci == 1 && (ranked[1].score + 2) * ranked[0].max_score >=
                                           ranked[0].score * ranked[1].max_score;
        const int max_ph = (grid_side > 0 || ci == 0 || near_best) ? 5 : 1;
        const double br_nudges[5][2] = {{0.0, 0.0}, {0.30, 0.30}, {-0.30, -0.30}, {0.30, -0.30}, {-0.30, 0.30}};
        bool header_verified_once = false;
        bool mesh_attempted = false;
        bool warp_attempted = false;
        Homography Hr_cache{};
        WarpGrid Wq_cache{};
        const auto try_build_warp = [&]() -> bool {
            if (warp_attempted) return false;
            warp_attempted = true;
            Point2f rtl = tl, rtr = tr, rbl = bl, rbr = br;
            RefineQuadWithTiming(view, rtl, rtr, rbl, rbr, n, true_mod_n);
            const Point2f dstr[4] = {rtl, rtr, rbl, rbr};
            if (!ComputeHomography(src, dstr, Hr_cache)) return false;
            return build_warp_grid(Hr_cache, Wq_cache);
        };

        Homography H_bn_scratch{};
        WarpGrid W_top_half{};
        for (int bn = 0; bn < (quick ? 1 : 6); ++bn) {
            // bn == 5: ultra-cheap 1D top-edge midpoint sag probe when barrel warp bowed r=0..1 header.
            if (bn == 5) {
                if (header_verified_once || ci > 1 || n < 105 || mod_px >= 3.6) break;
                const int mid = n / 2;
                const int k_lo = std::max(8, mid - 8);
                const int k_hi = std::min(n - 9, mid + 8);
                double best_dv = 0.0, best_sc = -1e12, sc0 = 0.0;
                for (double cand_dv : {0.0, -2.5, -2.0, -1.5, -1.0, -0.5, 0.5, 1.0, 1.5, 2.0, 2.5}) {
                    double s = 0.0;
                    for (int k = k_lo; k <= k_hi; ++k) {
                        const Point2f pt = H.Map(k + 0.5, 6.5 + cand_dv);
                        s += (((k & 1) == 0) ? -1.0 : 1.0) * SampleLumBilinear(view, pt.x, pt.y);
                    }
                    if (cand_dv == 0.0) sc0 = s;
                    if (s > best_sc) { best_sc = s; best_dv = cand_dv; }
                }
                if (std::abs(best_dv) < 0.4 || best_sc <= sc0 + 60.0) break;
                W_top_half = WarpGrid{};
                W_top_half.H = H;
                W_top_half.mid = static_cast<double>(mid);
                W_top_half.half_span = std::max(1.0, mid - 3.0);
                const Point2f nom_t = H.Map(mid + 0.5, 6.5);
                const Point2f act_t = H.Map(mid + 0.5, 6.5 + best_dv);
                W_top_half.dx[0][1] = act_t.x - nom_t.x;
                W_top_half.dy[0][1] = act_t.y - nom_t.y;
                W_top_half.has_warp = true;
            } else if (bn > 0 && !header_verified_once) {
                bn = 4; // skip bn == 1..4 on unverified header, try curved bn == 5 next
                continue;
            }
            const bool use_quad_hdr = (bn == 5);
            const Homography* H_cur_ptr = &H;
            if (bn > 0 && bn < 5) {
                const Point2f dst_bn[4] = {
                    tl, tr, bl,
                    {br.x + br_nudges[bn][0] * mod_px, br.y + br_nudges[bn][1] * mod_px}
                };
                if (!ComputeHomography(src, dst_bn, H_bn_scratch)) continue;
                H_cur_ptr = &H_bn_scratch;
            }
            const Homography& H_cur = *H_cur_ptr;
            const int ph_limit = bn == 0 ? (quick ? std::min(2, max_ph) : max_ph) : 1;
        for (int ph = 0; ph < ph_limit; ++ph) {
            const double du = phases[ph][0];
            const double dv = phases[ph][1];
            WarpGrid W_cur{};
            if (use_quad_hdr) {
                W_cur = W_top_half;
            } else {
                W_cur.H = H_cur;
            }
            size_t payload_len = 0, rs_parity = 0, bit_idx = 0;
            uint8_t hdr_version = kVersion1;
            int cur_r = 0, cur_c = 0;
            const auto read_header = [&](double alpha, bool local = false) {
                return sample_header_and_parse(W_cur, du, dv, alpha, payload_len, rs_parity,
                                               hdr_version, bit_idx, cur_r, cur_c, local);
            };
            bool local_header = false;
            if (cached) {
                local_header = cached->curved;
                if (!read_header(sharp_alpha, local_header) || hdr_version != kVersion3) return std::nullopt;
            } else if (!read_header(sharp_alpha) &&
                !(sharp_alpha > 0.0 && ph == 0 && (bn == 0 || bn == 5) && read_header(0))) {
                if (n != kDenseSide || bn != 0 || ph != 0 ||
                    (grid_side == 0 && ci > 1) || !PlausibleMesh(view, grid, H) || !fit_mesh() ||
                    !read_header(sharp_alpha, true) || hdr_version != kVersion3) continue;
                local_header = true;
            }
            header_verified_once = true;
            const bool dense = hdr_version == kVersion3;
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
                            const Point2f p = H_cur.Map(mid + dc + 0.5 + du + ox, mid + dr + 0.5 + dv + oy);
                            const int lum = SampleLumBilinear(view, p.x, p.y);
                            const bool is_dark = lum < grid.ThreshAtBilinear(p.x, p.y);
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
            const size_t usable_bytes = static_cast<size_t>(n * n - 4 * n - 192 - (dense ? 625 : has_center ? 25 : 0)) / 8;
            if (total_cw_bytes > usable_bytes) continue;

            std::vector<uint8_t> cw(total_cw_bytes, 0);
            std::vector<uint8_t> cw_conf(total_cw_bytes, 255);
            const size_t total_bits = total_cw_bytes * 8;
            const double half_span = std::max(1.0, n * 0.5 - 3.5);
            const size_t base = payload_len / num_blocks;
            const size_t rem = payload_len % num_blocks;
            const size_t max_blk_data = base + (rem > 0 ? 1 : 0);
            std::vector<std::vector<uint8_t>> blocks(num_blocks);
            std::vector<std::vector<uint8_t>> block_conf(num_blocks);
            for (size_t b = 0; b < num_blocks; ++b) {
                const size_t dlen = base + (b < rem ? 1 : 0);
                blocks[b].resize(dlen + rs_parity, 0);
                block_conf[b].resize(dlen + rs_parity, 255);
            }

            // Sample grid and run RS block decode (with optional low-margin erasure recovery).
            const auto run_sample_and_rs = [&](const WarpGrid& W, bool copy_hdr,
                                               double pdu, double pdv, double alpha_val, int thresh_bias,
                                               bool try_erasures, std::vector<uint8_t>& out_payload,
                                               const AlignmentMesh* mesh = nullptr) -> size_t {
                std::fill(cw.begin(), cw.end(), 0);
                std::fill(cw_conf.begin(), cw_conf.end(), 255);
                size_t bidx = 0;
                if (copy_hdr) {
                    std::copy(hdr_bytes, hdr_bytes + kHeaderTotal * kHeaderCopies, cw.begin());
                    bidx = bit_idx;
                }
                const int r_start = copy_hdr ? cur_r : 0;
                for (int r = r_start; r < n && bidx < total_bits; ++r) {
                    const int c_start = (copy_hdr && r == cur_r) ? cur_c + 1 : 0;
                    const double wr = W.has_warp ? 0.0 : std::max(0.0, 1.0 - std::abs(r + 0.5 - n * 0.5) / half_span);
                    for (int c = c_start; c < n && bidx < total_bits; ++c) {
                        const bool fn_center = has_center && (bidx >= kHeaderTotal * kHeaderCopies * 8);
                        if (IsFunctionModule(n, r, c, fn_center) || (dense && V3Axis(r) && V3Axis(c))) continue;
                        double cu = pdu, cv = pdv;
                        if (mesh) {
                            const auto shift = mesh->At(r, c);
                            cu += shift.x;
                            cv += shift.y;
                        } else if (!W.has_warp && (center_du != 0.0 || center_dv != 0.0)) {
                            const double wc = std::max(0.0, 1.0 - std::abs(c + 0.5 - n * 0.5) / half_span);
                            const double w = wr * wc;
                            cu += center_du * w;
                            cv += center_dv * w;
                        }
                        int bmargin = 255;
                        const int bit = sample_bit_warp(W, r, c, cu, cv, alpha_val, thresh_bias, try_erasures ? &bmargin : nullptr);
                        const int delta = dense && bidx >= kHeaderTotal * kHeaderCopies * 8 ? MaskDelta(mask_id, r, c) : 0;
                        if (bit ^ delta) {
                            cw[bidx >> 3] |= static_cast<uint8_t>(1u << (7 - (bidx & 7)));
                        }
                        if (try_erasures && bmargin < cw_conf[bidx >> 3]) {
                            cw_conf[bidx >> 3] = static_cast<uint8_t>(bmargin);
                        }
                        ++bidx;
                    }
                }
                size_t pos = kHeaderTotal * kHeaderCopies;
                for (size_t j = 0; j < max_blk_data; ++j) {
                    for (size_t b = 0; b < num_blocks; ++b) {
                        const size_t dlen = base + (b < rem ? 1 : 0);
                        if (j < dlen) {
                            block_conf[b][j] = cw_conf[pos];
                            blocks[b][j] = cw[pos++];
                        }
                    }
                }
                for (size_t j = 0; j < rs_parity; ++j) {
                    for (size_t b = 0; b < num_blocks; ++b) {
                        const size_t dlen = base + (b < rem ? 1 : 0);
                        block_conf[b][dlen + j] = cw_conf[pos];
                        blocks[b][dlen + j] = cw[pos++];
                    }
                }
                size_t failed = 0;
                out_payload.clear();
                out_payload.reserve(payload_len);
                for (size_t b = 0; b < num_blocks; ++b) {
                    const size_t dlen = base + (b < rem ? 1 : 0);
                    const size_t clen = dlen + rs_parity;
                    bool ok = RsDecodeInPlace(blocks[b].data(), clen, rs_parity);
                    if (!ok && try_erasures && failed == 0) {
                        std::pair<uint8_t, size_t> ranked[255];
                        for (size_t k = 0; k < clen; ++k) {
                            ranked[k] = {block_conf[b][k], k};
                        }
                        const size_t max_er = std::min(rs_parity >= 6 ? rs_parity - 4 : rs_parity / 2, static_cast<size_t>(10));
                        std::partial_sort(ranked, ranked + max_er, ranked + clen,
                            [](const auto& a, const auto& c) { return a.first < c.first; });
                        size_t er_idx[kMaxRsParity]{};
                        for (size_t s_try : {static_cast<size_t>(4), static_cast<size_t>(8), max_er}) {
                            if (s_try == 0 || s_try > max_er) continue;
                            if (ranked[s_try - 1].first > 28) continue;
                            for (size_t k = 0; k < s_try; ++k) er_idx[k] = ranked[k].second;
                            if (RsDecodeWithErasures(blocks[b].data(), clen, rs_parity, er_idx, s_try)) {
                                ok = true;
                                break;
                            }
                        }
                    }
                    if (!ok) {
                        // Nominal samples need every block. Recovery only
                        // distinguishes up to five failures for the bias retry.
                        ++failed;
                        if (!try_erasures || failed > 5) return failed;
                    } else if (failed == 0) {
                        out_payload.insert(out_payload.end(), blocks[b].begin(), blocks[b].begin() + dlen);
                    }
                }
                return failed;
            };

            const auto make_result = [&](const Homography& Hs, std::vector<uint8_t>&& pl) -> DecodeResult {
                const Point2f c0 = Hs.Map(0.0, 0.0), c1 = Hs.Map(n, 0.0);
                const Point2f c2 = Hs.Map(0.0, n), c3 = Hs.Map(n, n);
                const Bbox bbox = {
                    std::clamp(static_cast<int32_t>(std::floor(std::min({c0.x, c1.x, c2.x, c3.x}))), 0, view.width()),
                    std::clamp(static_cast<int32_t>(std::floor(std::min({c0.y, c1.y, c2.y, c3.y}))), 0, view.height()),
                    std::clamp(static_cast<int32_t>(std::ceil(std::max({c0.x, c1.x, c2.x, c3.x}))), 0, view.width()),
                    std::clamp(static_cast<int32_t>(std::ceil(std::max({c0.y, c1.y, c2.y, c3.y}))), 0, view.height()),
                };
                return DecodeResult{std::move(pl), bbox, n};
            };

            std::vector<uint8_t> payload;
            if (cached && cached->curved) {
                if (run_sample_and_rs(W_cur, false, 0, 0, sharp_alpha, 0, true, payload, &mesh) == 0 &&
                    IsAf2Payload(payload)) return make_result(H, std::move(payload));
                return std::nullopt;
            }
            const size_t fb1 = local_header ? 1 : run_sample_and_rs(W_cur, !use_quad_hdr, du, dv, sharp_alpha, 0, false, payload);
            if (fb1 == 0 && IsAf2Payload(payload)) {
                auto result = make_result(H_cur, std::move(payload));
                if (dense && !cached && bn == 0 && ph == 0)
                    dense_cache.Save({result.bbox, tl, tr, bl, br, mod_px, false, {}});
                return result;
            }
            if (cached) return std::nullopt;
            // Flat screens pay no mesh search. Only fit once per verified size.
            if (dense && !mesh_attempted) {
                mesh_attempted = true;
                WarpGrid base_grid{};
                base_grid.H = H;
                if (fit_mesh() &&
                    run_sample_and_rs(base_grid, false, 0, 0, sharp_alpha, 0, true, payload, &mesh) == 0 &&
                    IsAf2Payload(payload)) {
                    auto result = make_result(H, std::move(payload));
                    dense_cache.Save({result.bbox, tl, tr, bl, br, mod_px, true, mesh});
                    return result;
                }
            }
            // A local-only header has already exhausted the dense model.
            // Global shifts would invalidate that header.
            // Under load, keep the v3 mesh but do not cascade into the
            // independent v2 warp and further payload resampling.
            if (local_header || (quick && dense)) break;
            // Run smooth 9-node biquadratic WarpGrid + erasure RS once per verified grid size N.
            if (mod_px < 3.6 && try_build_warp()) {
                const double a2 = (sharp_alpha > 0.0) ? 0.0 : 0.95;
                const size_t fb2 = run_sample_and_rs(Wq_cache, false, 0.0, 0.0, a2, 0, true, payload);
                if (fb2 == 0 && IsAf2Payload(payload)) {
                    return make_result(Hr_cache, std::move(payload));
                }
                if (quick) break;
                const double a3 = (true_mod_n < 2.2) ? 1.55 : 0.85;
                const size_t fb3 = (std::abs(a3 - a2) > 0.1)
                    ? run_sample_and_rs(Wq_cache, false, 0.0, 0.0, a3, 0, true, payload)
                    : fb2;
                if (fb3 == 0 && IsAf2Payload(payload)) {
                    return make_result(Hr_cache, std::move(payload));
                }
                if (std::min(fb2, fb3) <= 5) {
                    const double ab = (fb2 <= fb3) ? a2 : a3;
                    for (int tb : {-10, 10}) {
                        if (run_sample_and_rs(Wq_cache, false, 0.0, 0.0, ab, tb, true, payload) == 0 &&
                            IsAf2Payload(payload)) {
                            return make_result(Hr_cache, std::move(payload));
                        }
                    }
                }
            }
            continue;
        }
        }
    }
    return std::nullopt;
}

std::vector<DecodeResult> DecodeInBoundsWithGrid(
    const ZXing::ImageView& view, const HybridBlockGrid& grid,
    int x0, int y0, int x1, int y1, int row_step, size_t max_results, int grid_side = 0,
    const Bbox* focus = nullptr, bool edge_rows = false, bool quick = false) {
    std::vector<DecodeResult> out;
    x0 = std::clamp(x0, 0, view.width());
    x1 = std::clamp(x1, x0, view.width());
    y0 = std::clamp(y0, 0, view.height());
    y1 = std::clamp(y1, y0, view.height());
    if (x1 - x0 < 24 || y1 - y0 < 24) return out;

    auto centers = FindStandardFinders(view, grid, x0, y0, x1, y1, row_step, edge_rows);
    if (centers.size() < 3) return out;
    std::sort(centers.begin(), centers.end(), [](const FinderCenter& a, const FinderCenter& b) {
        return a.votes > b.votes;
    });
    const size_t max_centers = std::max<size_t>(32, max_results * 6 + 24);
    if (centers.size() > max_centers) {
        centers.resize(max_centers);
    }

    std::vector<bool> used(centers.size(), false);
    const int min_votes_passes[3] = {3, 2, 1};
    const int max_pass = (quick || (focus && max_results == 1 && row_step > 1)) ? 2 : 3;
    int corner_probes = 0;
    for (int pass = 0; pass < max_pass && out.size() < max_results; ++pass) {
        if (pass == 2 && max_results > 1 && out.size() >= 4) break;
        if (pass >= 1 && max_results > 1) {
            int unused_anchor = 0;
            for (size_t k = 0; k < centers.size(); ++k) {
                if (!used[k] && centers[k].votes >= 3) ++unused_anchor;
            }
            if (unused_anchor < 2 && !out.empty()) break;
        }
        const int min_v = min_votes_passes[pass];

        // Try every plausible TL corner with orthogonal (TR, BL) neighbours of matching scale.
        for (size_t i = 0; i < centers.size() && out.size() < max_results; ++i) {
            if (used[i] || centers[i].votes < min_v) continue;
            const auto& tl = centers[i];
            std::vector<size_t> nbrs;
            for (size_t j = 0; j < centers.size(); ++j) {
                if (j == i || used[j] || centers[j].votes < min_v) continue;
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
                    if (used[nbrs[a]] || used[nbrs[b]]) continue;
                    const auto& p1 = centers[nbrs[a]];
                    const auto& p2 = centers[nbrs[b]];
                    if (pass == 1 && tl.votes >= 3 && p1.votes >= 3 && p2.votes >= 3) continue;
                    if (pass == 2 && ((tl.votes >= 2 && p1.votes >= 2 && p2.votes >= 2) ||
                        (tl.votes >= 2 ? 1 : 0) + (p1.votes >= 2 ? 1 : 0) + (p2.votes >= 2 ? 1 : 0) < 2)) continue;
                    if ((tl.votes + p1.votes + p2.votes) < 6) continue;
                    const bool allow_wide = out.empty() || tl.votes >= 3 || p1.votes >= 3 || p2.votes >= 3;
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
                    if (focus) {
                        const double qcx = 0.5 * (p_tr.x + p_bl.x);
                        const double qcy = 0.5 * (p_tr.y + p_bl.y);
                        if (qcx < (*focus)[0] || qcx > (*focus)[2] || qcy < (*focus)[1] || qcy > (*focus)[3]) {
                            continue;
                        }
                    }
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
                    // Suppress sub-3% rounding noise across 7-module finders so flat grids don't drift.
                    const double w_tl = 1.0 / std::max(1.0, tl.mod_px);
                    const double raw_w_tr = 1.0 / std::max(1.0, centers[tr_idx].mod_px);
                    const double raw_w_bl = 1.0 / std::max(1.0, centers[bl_idx].mod_px);
                    const bool flat_scale = std::abs(raw_w_tr - w_tl) <= w_tl * 0.03 &&
                                            std::abs(raw_w_bl - w_tl) <= w_tl * 0.03;
                    const double w_tr = flat_scale ? w_tl : std::clamp(raw_w_tr, w_tl * 0.72, w_tl * 1.38);
                    const double w_bl = flat_scale ? w_tl : std::clamp(raw_w_bl, w_tl * 0.72, w_tl * 1.38);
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
                        if (!RefineBrCorner(view, grid, cand_br, u_unit, v_unit, cand_mod, allow_wide)) {
                            return std::nullopt;
                        }
                        Point2f r_tl = p_tl, r_tr = p_tr, r_bl = p_bl;
                        if (avg_mod < 2.35) {
                            RefineCornerSubpixel(view, r_tl, u_unit, v_unit, avg_mod, false, 0.60);
                            RefineCornerSubpixel(view, r_tr, u_unit, v_unit, avg_mod, false, 0.60);
                            RefineCornerSubpixel(view, r_bl, u_unit, v_unit, avg_mod, false, 0.60);
                        }
                        return TryDecodeQuad(view, grid, r_tl, r_tr, r_bl, cand_br, avg_mod, grid_side, nullptr, quick);
                    };

                    // Bound work on false triples from adjacent tiles. A
                    // difficult lane must not consume the rest of the frame.
                    if (quick && ++corner_probes > 4) return out;
                    auto hit = try_br(p_br_persp, br_mod_persp);
                    if (!hit && std::hypot(p_br_persp.x - p_br.x, p_br_persp.y - p_br.y) > avg_mod * 1.2) {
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
    }
    return out;
}

std::vector<DecodeResult> DecodeInBounds(const ZXing::ImageView& view, int x0, int y0, int x1, int y1, int row_step, size_t max_results, int grid_side = 0) {
    x0 = std::clamp(x0, 0, view.width());
    x1 = std::clamp(x1, x0, view.width());
    y0 = std::clamp(y0, 0, view.height());
    y1 = std::clamp(y1, y0, view.height());
    if (x1 - x0 < 24 || y1 - y0 < 24) return {};
    HybridBlockGrid grid;
    grid.Build(view, x0, y0, x1, y1);
    return DecodeInBoundsWithGrid(view, grid, x0, y0, x1, y1, row_step, max_results, grid_side);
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

// A torn QR often fails payload correction while both version fields
// remain intact. Match the BCH codeword for the sampled dimensions exactly.
// This is only a routing hint: only ToResult can return a payload.
bool HasQrVersionFields(const ZXing::Barcode& probe)
{
    if (probe.error() != ZXing::Error::Checksum) return false;
    const auto matrix = probe.symbol();
    const int n = matrix.width();
    if (n != matrix.height() || n < 45 || n > 177 || (n - 17) % 4) return false;
    const int version = (n - 17) / 4;
    int remainder = version << 12;
    for (int i = 5; i >= 0; --i) {
        if (remainder & (1 << (i + 12))) remainder ^= 0x1f25 << i;
    }
    const int bits = (version << 12) | remainder;
    for (int i = 0; i < 18; ++i) {
        const int x = n - 11 + i % 3, y = i / 3;
        const bool dark = (bits >> i) & 1;
        if ((*matrix.data(x, y) == 0) != dark || (*matrix.data(y, x) == 0) != dark) return false;
    }
    return true;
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
    int32_t row_stride,
    bool allow_qr_fallback,
    bool known_qr)
{
    std::vector<DecodeResult> decoded;
    if (!ValidLuminanceGeometry(pixels, pixel_len, width, height, row_stride)) {
        return decoded;
    }
    const ZXing::ImageView view(pixels, width, height, ZXing::ImageFormat::Lum, row_stride);
    // A sender never mixes carriers. On periodic QR re-lock skip the grid
    // search. The caller clears its hint on a miss, allowing carrier changes.
    // A 2x2 standard QR layout can generate many false grid candidates.
    // Probe one quadrant with a little overlap for the central quiet zone.
    // If correction fails, both version fields must still match exactly.
    // Never forward an errored probe to a receiver.
    if (!known_qr && allow_qr_fallback && std::min(width, height) >= 720 &&
        std::max(width, height) <= 1920) {
        const auto corner = view.cropped(0, 0, width / 2 + 32, height / 2 + 32);
        const auto probe = ZXing::ReadBarcode(corner, ReaderOptionsFast().setReturnErrors(true));
        known_qr = ToResult(probe).has_value() || HasQrVersionFields(probe);
    }
    if (!known_qr || !allow_qr_fallback) {
        auto hits = AfGrid::DecodeInBounds(view, 0, 0, width, height, 1, MaxTrackedCodes);
        if (!hits.empty() || !allow_qr_fallback) return hits;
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
    int grid_side,
    bool backlogged,
    bool known_qr)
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
    // pixels. Under normal load a miss still gets the full margin.
    constexpr float tight_margin_fraction = 0.12F;
    decoded.reserve(hint_count);
    bool prefer_wide = false;
    // Four large codes can also saturate the queue during a display refresh.
    // Keep the exhaustive recovery paths when the queue drains.
    const bool quick = backlogged && grid_side >= 125 && hint_count >= 4;
    int retries_left = 4;
    bool pan_checked = false;
    bool prefer_afgrid = grid_side > 0;
    bool prefer_qr = known_qr;
    AfGrid::HybridBlockGrid shared_grid;
    bool shared_grid_ready = false;
    const auto ensure_shared_grid = [&]() -> const AfGrid::HybridBlockGrid& {
        if (!shared_grid_ready) {
            shared_grid.Build(full, 0, 0, width, height);
            shared_grid_ready = true;
        }
        return shared_grid;
    };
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
        // Do not wait for a backlog to limit repeated searches on large
        // four-up phone captures. Keep small, blurred tiles eligible for
        // upsampling when there is spare capacity.
        const bool quick_qr = known_qr && ((backlogged && hint_count >= 4) ||
                                           (hint_count == 4 && qr_side >= 300));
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
            const auto& g = ensure_shared_grid();
            const Bbox& box = prefer_wide && !quick ? wide : tight;
            const int step = (prefer_wide || grid_side == 0 || grid_side >= 125) ? 1 : 2;
            const auto pick_novel = [&](std::vector<DecodeResult>& cands) -> bool {
                if (cands.empty()) return false;
                const double target_cx = 0.5 * (bbox[0] + bbox[2]);
                const double target_cy = 0.5 * (bbox[1] + bbox[3]);
                std::sort(cands.begin(), cands.end(), [&](const DecodeResult& a, const DecodeResult& b) {
                    const double acx = 0.5 * (a.bbox[0] + a.bbox[2]) - target_cx;
                    const double acy = 0.5 * (a.bbox[1] + a.bbox[3]) - target_cy;
                    const double bcx = 0.5 * (b.bbox[0] + b.bbox[2]) - target_cx;
                    const double bcy = 0.5 * (b.bbox[1] + b.bbox[3]) - target_cy;
                    return (acx * acx + acy * acy) < (bcx * bcx + bcy * bcy);
                });
                for (auto& cand : cands) {
                    bool dup = false;
                    for (const auto& prior : decoded) {
                        if (ContainsCenter(prior.bbox, cand.bbox) && ContainsCenter(cand.bbox, prior.bbox) &&
                            prior.payload == cand.payload) {
                            dup = true;
                            break;
                        }
                    }
                    if (!dup) {
                        decoded.push_back(std::move(cand));
                        prefer_afgrid = true;
                        const auto& hit = decoded.back().bbox;
                        prefer_wide = !ContainsBbox(tight, hit);
                        const int32_t dx = hit[0] - bbox[0];
                        const int32_t dy = hit[1] - bbox[1];
                        const int32_t tolerance = std::max(2, qr_side / 24);
                        if (std::abs(static_cast<int64_t>(hit[2]) - bbox[2] - dx) <= tolerance &&
                            std::abs(static_cast<int64_t>(hit[3]) - bbox[3] - dy) <= tolerance) {
                            shift_x = dx;
                            shift_y = dy;
                        }
                        return true;
                    }
                }
                return false;
            };
            if (grid_side == AfGrid::kDenseSide && !shift_x && !shift_y) {
                if (const auto* pose = AfGrid::dense_cache.Find(bbox)) {
                    auto hit = AfGrid::TryDecodeQuad(full, g, pose->tl, pose->tr, pose->bl, pose->br,
                                                     pose->mod, grid_side, pose, quick);
                    if (hit) {
                        std::vector<DecodeResult> hits;
                        hits.push_back(std::move(*hit));
                        if (pick_novel(hits)) return true;
                    }
                }
            }
            const Bbox focus_box = {
                std::clamp(bbox[0] + shift_x - qr_side / 5, 0, width),
                std::clamp(bbox[1] + shift_y - qr_side / 5, 0, height),
                std::clamp(bbox[2] + shift_x + qr_side / 5, 0, width),
                std::clamp(bbox[3] + shift_y + qr_side / 5, 0, height),
            };
            // Tracked upright grids have all three finders near the top
            // and bottom. Use one motion-compensated probe, then retry all
            // rows in the wide window for roll, jitter or a stale shift.
            const bool fast = grid_side >= 125 && box != wide;
            // A 12% margin includes complete finders from adjacent tiles.
            // Keep the first probe inside the inter-tile gap, avoiding bogus
            // triples and expensive searches for their fourth corner.
            Bbox probe = fast ? crop(0.035F) : box;
            if ((shift_x || shift_y) && box != wide) {
                for (int k = 0; k < 4; ++k) {
                    const int delta = (k & 1) ? shift_y : shift_x;
                    probe[k] = std::clamp(probe[k] + delta, wide[k & 1], wide[2 + (k & 1)]);
                }
            }
            auto ag = AfGrid::DecodeInBoundsWithGrid(full, g, probe[0], probe[1], probe[2], probe[3],
                                                      step, 1, grid_side, &focus_box, fast, quick);
            if (pick_novel(ag)) return true;
            // Limit retries across the whole frame under pressure. An 8%
            // margin tolerates motion while excluding more adjacent finders.
            if (box != wide && (!quick || retries_left-- > 0)) {
                const Bbox retry = quick ? crop(std::min(margin_fraction, 0.08F)) : wide;
                auto agw = AfGrid::DecodeInBoundsWithGrid(full, g, retry[0], retry[1], retry[2], retry[3],
                                                          1, 1, grid_side, &focus_box, false, quick);
                if (pick_novel(agw)) return true;
            }
            return false;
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
        // Probe AF-Grid between fast and TryHarder only for an unknown carrier.
        // A tracked QR frame may have a blurred first tile.
        bool found;
        if (quick_qr) {
            // Keep one multiscale search per tile. For smaller regions,
            // stop on a damaged symbol and retry with the wider pan window.
            const int span = std::max(tight[2] - tight[0], tight[3] - tight[1]);
            if (span > options.downscaleThreshold() && !prefer_wide) {
                found = read(tight, options);
                // Check once for a pan beyond the tight margin. A successful
                // wide read propagates its offset to the remaining tiles.
                if (!found && !pan_checked && decoded.empty() && tight != wide) {
                    pan_checked = true;
                    found = read(wide, fast_options);
                }
            } else {
                found = read(tight, ReaderOptions(false).setReturnErrors(true))
                    || (tight != wide && read(wide, fast_options));
            }
        } else if (prefer_wide) {
            found = read(wide, fast_options)
                || (!prefer_qr && !prefer_afgrid && try_afgrid())
                || read(wide, options)
                || (tight != wide && read(tight, options));
        } else {
            found = (tight != wide && read(tight, fast_options))
                || (!prefer_qr && !prefer_afgrid && try_afgrid())
                || (tight != wide && read(tight, options))
                || read(wide, options);
        }
        if (found && !prefer_afgrid) {
            prefer_qr = true;
        }
        // Remote-desktop / VM scaling & H.264 blur fallback: 2x upsample + light
        // unsharp mask on small blurred ROIs recovers downscaled or compressed QRs.
        if (!found && !quick_qr && qr_side <= 440) {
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
