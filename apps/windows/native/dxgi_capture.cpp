#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <d3d11.h>
#include <dxgi1_2.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <new>
#include <vector>

#define AIRFERRY_DXGI_EXPORT __declspec(dllexport)

namespace {

inline float HalfToFloat(uint16_t h) {
    const uint32_t sign = (static_cast<uint32_t>(h & 0x8000u)) << 16;
    const uint32_t exp = (h >> 10) & 0x1Fu;
    const uint32_t mant = h & 0x03FFu;
    uint32_t bits = 0;
    if (exp == 0) {
        if (mant == 0) {
            bits = sign;
        } else {
            uint32_t e = 127 - 15 + 1;
            uint32_t m = mant;
            while ((m & 0x0400u) == 0) {
                m <<= 1;
                e -= 1;
            }
            m &= 0x03FFu;
            bits = sign | (e << 23) | (m << 13);
        }
    } else if (exp == 31) {
        bits = sign | 0x7F800000u | (mant << 13);
    } else {
        bits = sign | ((exp + (127 - 15)) << 23) | (mant << 13);
    }
    float f = 0.0f;
    std::memcpy(&f, &bits, sizeof(f));
    return f;
}

inline uint8_t LinearToSrgb8(float v) {
    if (!(v > 0.0f)) return 0;
    // scRGB linear 1.0 corresponds to SDR white; gently tone-map HDR headroom.
    const float tm = v <= 1.0f ? v : (v / (1.0f + 0.15f * (v - 1.0f)));
    const float clamped = std::min(1.0f, std::max(0.0f, tm));
    const float srgb = clamped <= 0.0031308f
        ? 12.92f * clamped
        : 1.055f * std::pow(clamped, 1.0f / 2.4f) - 0.055f;
    return static_cast<uint8_t>(std::lround(std::min(1.0f, std::max(0.0f, srgb)) * 255.0f));
}

struct DxgiCaptureHandle {
    ID3D11Device* device = nullptr;
    ID3D11DeviceContext* context = nullptr;
    IDXGIOutputDuplication* dup = nullptr;
    ID3D11Texture2D* staging = nullptr;
    DXGI_FORMAT staging_format = DXGI_FORMAT_B8G8R8A8_UNORM;
    int32_t local_x = 0;
    int32_t local_y = 0;
    int32_t width = 0;
    int32_t height = 0;
    bool has_first_frame = false;
    std::vector<uint8_t> meta_buf;

    ~DxgiCaptureHandle() {
        if (staging) staging->Release();
        if (dup) dup->Release();
        if (context) context->Release();
        if (device) device->Release();
    }

    bool EnsureStagingFormat(DXGI_FORMAT fmt) {
        if (staging && staging_format == fmt) return true;
        D3D11_TEXTURE2D_DESC td{};
        td.Width = static_cast<UINT>(width);
        td.Height = static_cast<UINT>(height);
        td.MipLevels = 1;
        td.ArraySize = 1;
        td.Format = fmt;
        td.SampleDesc.Count = 1;
        td.Usage = D3D11_USAGE_STAGING;
        td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        ID3D11Texture2D* fresh = nullptr;
        if (FAILED(device->CreateTexture2D(&td, nullptr, &fresh)) || !fresh) {
            return false;
        }
        if (staging) staging->Release();
        staging = fresh;
        staging_format = fmt;
        return true;
    }

    bool IntersectsDirtyRegion(UINT meta_bytes) {
        if (!has_first_frame || meta_bytes == 0) return true;
        if (meta_buf.size() < meta_bytes) meta_buf.resize(meta_bytes);
        UINT move_bytes = 0;
        if (FAILED(dup->GetFrameMoveRects(meta_bytes,
                reinterpret_cast<DXGI_OUTDUPL_MOVE_RECT*>(meta_buf.data()), &move_bytes))) {
            return true;
        }
        if (move_bytes > 0) return true;
        UINT dirty_bytes = 0;
        if (FAILED(dup->GetFrameDirtyRects(meta_bytes,
                reinterpret_cast<RECT*>(meta_buf.data()), &dirty_bytes))) {
            return true;
        }
        if (dirty_bytes == 0) return false;
        const size_t n = dirty_bytes / sizeof(RECT);
        const auto* rects = reinterpret_cast<const RECT*>(meta_buf.data());
        const int32_t rx0 = local_x, ry0 = local_y;
        const int32_t rx1 = local_x + width, ry1 = local_y + height;
        for (size_t i = 0; i < n; ++i) {
            const RECT& rc = rects[i];
            if (rc.right > rx0 && rc.left < rx1 && rc.bottom > ry0 && rc.top < ry1) {
                return true;
            }
        }
        return false;
    }
};

}  // namespace

extern "C" {

// Create an event-driven DXGI Desktop Duplication capture session covering
// virtual-screen rect [x, y, x+w, y+h) when contained within one DXGI output.
// Returns nullptr when DXGI is unavailable (VM/RDP without WDDM, multi-monitor
// span, or access denied); the C# host falls back to GDI transparently.
AIRFERRY_DXGI_EXPORT void* airferry_dxgi_create(int32_t x, int32_t y, int32_t width, int32_t height)
{
    if (width <= 0 || height <= 0) return nullptr;

    IDXGIFactory1* factory = nullptr;
    if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory))) || !factory) {
        return nullptr;
    }

    DxgiCaptureHandle* handle = nullptr;
    for (UINT a = 0; handle == nullptr; ++a) {
        IDXGIAdapter1* adapter = nullptr;
        if (factory->EnumAdapters1(a, &adapter) == DXGI_ERROR_NOT_FOUND) break;
        if (!adapter) continue;

        for (UINT o = 0; handle == nullptr; ++o) {
            IDXGIOutput* output = nullptr;
            if (adapter->EnumOutputs(o, &output) == DXGI_ERROR_NOT_FOUND) break;
            if (!output) continue;

            DXGI_OUTPUT_DESC desc{};
            if (SUCCEEDED(output->GetDesc(&desc)) && desc.AttachedToDesktop &&
                desc.Rotation == DXGI_MODE_ROTATION_IDENTITY) {
                const RECT r = desc.DesktopCoordinates;
                if (x >= r.left && y >= r.top &&
                    static_cast<int64_t>(x) + width <= r.right &&
                    static_cast<int64_t>(y) + height <= r.bottom) {
                    IDXGIOutput1* output1 = nullptr;
                    if (SUCCEEDED(output->QueryInterface(__uuidof(IDXGIOutput1),
                                                         reinterpret_cast<void**>(&output1))) && output1) {
                        ID3D11Device* dev = nullptr;
                        ID3D11DeviceContext* ctx = nullptr;
                        const D3D_FEATURE_LEVEL levels[] = {
                            D3D_FEATURE_LEVEL_11_1,
                            D3D_FEATURE_LEVEL_11_0,
                            D3D_FEATURE_LEVEL_10_1,
                            D3D_FEATURE_LEVEL_10_0,
                        };
                        D3D_FEATURE_LEVEL chosen{};
                        HRESULT hr = D3D11CreateDevice(
                            adapter, D3D_DRIVER_TYPE_UNKNOWN, nullptr, 0,
                            levels, static_cast<UINT>(std::size(levels)),
                            D3D11_SDK_VERSION, &dev, &chosen, &ctx);
                        if (SUCCEEDED(hr) && dev && ctx) {
                            IDXGIOutputDuplication* dup = nullptr;
                            if (SUCCEEDED(output1->DuplicateOutput(dev, &dup)) && dup) {
                                D3D11_TEXTURE2D_DESC td{};
                                td.Width = static_cast<UINT>(width);
                                td.Height = static_cast<UINT>(height);
                                td.MipLevels = 1;
                                td.ArraySize = 1;
                                td.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
                                td.SampleDesc.Count = 1;
                                td.Usage = D3D11_USAGE_STAGING;
                                td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
                                ID3D11Texture2D* staging = nullptr;
                                if (SUCCEEDED(dev->CreateTexture2D(&td, nullptr, &staging)) && staging) {
                                    auto* h = new (std::nothrow) DxgiCaptureHandle();
                                    if (h) {
                                        h->device = dev;
                                        h->context = ctx;
                                        h->dup = dup;
                                        h->staging = staging;
                                        h->local_x = x - r.left;
                                        h->local_y = y - r.top;
                                        h->width = width;
                                        h->height = height;
                                        handle = h;
                                    } else {
                                        staging->Release();
                                        dup->Release();
                                        ctx->Release();
                                        dev->Release();
                                    }
                                } else {
                                    dup->Release();
                                    ctx->Release();
                                    dev->Release();
                                }
                            } else {
                                ctx->Release();
                                dev->Release();
                            }
                        }
                        output1->Release();
                    }
                }
            }
            output->Release();
        }
        adapter->Release();
    }
    factory->Release();
    return handle;
}

// Acquire the next DWM frame (event-driven up to timeout_ms) and copy the
// cropped BGRA32 region into out_bgra (must be >= width * height * 4 bytes).
// Return codes:
//   1 = new frame copied into out_bgra
//   0 = timeout (no screen change within timeout_ms)
//  -1 = fatal / DXGI_ERROR_ACCESS_LOST (caller should recreate or fall back to GDI)
AIRFERRY_DXGI_EXPORT int32_t airferry_dxgi_acquire_bgra(
    void* raw_handle,
    uint32_t timeout_ms,
    uint8_t* out_bgra,
    size_t out_len)
{
    auto* h = static_cast<DxgiCaptureHandle*>(raw_handle);
    if (!h || !out_bgra) return -1;
    const size_t row_bytes = static_cast<size_t>(h->width) * 4;
    if (out_len < row_bytes * static_cast<size_t>(h->height)) return -1;

    DXGI_OUTDUPL_FRAME_INFO info{};
    IDXGIResource* resource = nullptr;
    HRESULT hr = h->dup->AcquireNextFrame(timeout_ms, &info, &resource);
    if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
        return 0;
    }
    if (FAILED(hr) || !resource) {
        return -1;
    }
    // Pointer-only update before any desktop frame was presented, or dirty-rect
    // metadata proves zero overlap with our capture ROI: release cleanly and report 0.
    if (info.LastPresentTime.QuadPart == 0 || !h->IntersectsDirtyRegion(info.TotalMetadataBufferSize)) {
        resource->Release();
        h->dup->ReleaseFrame();
        return 0;
    }

    int32_t status = -1;
    ID3D11Texture2D* frame_tex = nullptr;
    if (SUCCEEDED(resource->QueryInterface(__uuidof(ID3D11Texture2D),
                                           reinterpret_cast<void**>(&frame_tex))) && frame_tex) {
        D3D11_TEXTURE2D_DESC tex_desc{};
        frame_tex->GetDesc(&tex_desc);
        const DXGI_FORMAT fmt = tex_desc.Format;
        const bool supported =
            fmt == DXGI_FORMAT_B8G8R8A8_UNORM ||
            fmt == DXGI_FORMAT_R8G8B8A8_UNORM ||
            fmt == DXGI_FORMAT_R10G10B10A2_UNORM ||
            fmt == DXGI_FORMAT_R16G16B16A16_FLOAT;
        if (supported && h->EnsureStagingFormat(fmt)) {
            D3D11_BOX box{};
            box.left = static_cast<UINT>(h->local_x);
            box.top = static_cast<UINT>(h->local_y);
            box.front = 0;
            box.right = static_cast<UINT>(h->local_x + h->width);
            box.bottom = static_cast<UINT>(h->local_y + h->height);
            box.back = 1;
            h->context->CopySubresourceRegion(h->staging, 0, 0, 0, 0, frame_tex, 0, &box);

            D3D11_MAPPED_SUBRESOURCE mapped{};
            if (SUCCEEDED(h->context->Map(h->staging, 0, D3D11_MAP_READ, 0, &mapped))) {
                const auto* src = static_cast<const uint8_t*>(mapped.pData);
                if (fmt == DXGI_FORMAT_B8G8R8A8_UNORM) {
                    for (int32_t y = 0; y < h->height; ++y) {
                        std::memcpy(out_bgra + static_cast<size_t>(y) * row_bytes,
                                    src + static_cast<size_t>(y) * mapped.RowPitch,
                                    row_bytes);
                    }
                } else if (fmt == DXGI_FORMAT_R8G8B8A8_UNORM) {
                    for (int32_t y = 0; y < h->height; ++y) {
                        const uint8_t* sp = src + static_cast<size_t>(y) * mapped.RowPitch;
                        uint8_t* dp = out_bgra + static_cast<size_t>(y) * row_bytes;
                        for (int32_t x = 0; x < h->width; ++x) {
                            dp[x * 4 + 0] = sp[x * 4 + 2];
                            dp[x * 4 + 1] = sp[x * 4 + 1];
                            dp[x * 4 + 2] = sp[x * 4 + 0];
                            dp[x * 4 + 3] = 255;
                        }
                    }
                } else if (fmt == DXGI_FORMAT_R10G10B10A2_UNORM) {
                    for (int32_t y = 0; y < h->height; ++y) {
                        const auto* sp = reinterpret_cast<const uint32_t*>(src + static_cast<size_t>(y) * mapped.RowPitch);
                        uint8_t* dp = out_bgra + static_cast<size_t>(y) * row_bytes;
                        for (int32_t x = 0; x < h->width; ++x) {
                            const uint32_t v = sp[x];
                            dp[x * 4 + 0] = static_cast<uint8_t>((v >> 22) & 0xFFu);
                            dp[x * 4 + 1] = static_cast<uint8_t>((v >> 12) & 0xFFu);
                            dp[x * 4 + 2] = static_cast<uint8_t>((v >> 2) & 0xFFu);
                            dp[x * 4 + 3] = 255;
                        }
                    }
                } else {
                    // DXGI_FORMAT_R16G16B16A16_FLOAT (Windows HDR / scRGB): tone-map to 8-bit BGRA.
                    for (int32_t y = 0; y < h->height; ++y) {
                        const auto* sp = reinterpret_cast<const uint16_t*>(src + static_cast<size_t>(y) * mapped.RowPitch);
                        uint8_t* dp = out_bgra + static_cast<size_t>(y) * row_bytes;
                        for (int32_t x = 0; x < h->width; ++x) {
                            dp[x * 4 + 0] = LinearToSrgb8(HalfToFloat(sp[x * 4 + 2]));
                            dp[x * 4 + 1] = LinearToSrgb8(HalfToFloat(sp[x * 4 + 1]));
                            dp[x * 4 + 2] = LinearToSrgb8(HalfToFloat(sp[x * 4 + 0]));
                            dp[x * 4 + 3] = 255;
                        }
                    }
                }
                h->context->Unmap(h->staging, 0);
                h->has_first_frame = true;
                status = 1;
            }
        }
        frame_tex->Release();
    }
    resource->Release();
    h->dup->ReleaseFrame();
    return status;
}

AIRFERRY_DXGI_EXPORT void airferry_dxgi_destroy(void* raw_handle)
{
    delete static_cast<DxgiCaptureHandle*>(raw_handle);
}

}  // extern "C"

#endif  // _WIN32
