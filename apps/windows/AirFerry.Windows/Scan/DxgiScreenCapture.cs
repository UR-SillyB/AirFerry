using System.Runtime.InteropServices;
using AirFerry.Windows.Models;
using AirFerry.Windows.Native;
using OpenCvSharp;

namespace AirFerry.Windows.Scan;

/// <summary>
/// Event-driven DXGI Desktop Duplication <see cref="IFrameSource"/> for a
/// fixed screen region. Blocks cleanly on DWM presentation (0% idle CPU,
/// locks to 60/120/144 Hz without duplicate frames, captures hardware-accelerated
/// windows). Transparently falls back to <see cref="ScreenCapture"/> (GDI) if
/// DXGI is unavailable (headless RDP/VM without WDDM, multi-monitor span, or
/// DXGI_ERROR_ACCESS_LOST after display-mode switch / UAC).
/// </summary>
public sealed class DxgiScreenCapture : IFrameSource
{
    private readonly ScreenRegionSource _region;
    private IntPtr _handle;
    private ScreenCapture? _gdiFallback;
    private readonly Mat _bgra = new();
    private readonly Mat _bgrPreview = new();
    private readonly Mat _gray = new();
    private bool _hasFrame;
    private int _consecutiveTimeouts;
    private long _lastStaticEmitTicks;
    private bool _disposed;

    public int Width => _gdiFallback?.Width ?? _region.Width;
    public int Height => _gdiFallback?.Height ?? _region.Height;
    public bool IsOpen => !_disposed && (_gdiFallback?.IsOpen ?? _handle != IntPtr.Zero);

    private DxgiScreenCapture(ScreenRegionSource region, IntPtr handle)
    {
        _region = region;
        _handle = handle;
        _bgra.Create(region.Height, region.Width, MatType.CV_8UC4);
    }

    public static IFrameSource CreateOrFallback(ScreenRegionSource region)
    {
        if (region.Width > 0 && region.Height > 0)
        {
            try
            {
                IntPtr h = NativeZxingBridge.DxgiCreate(region.X, region.Y, region.Width, region.Height);
                if (h != IntPtr.Zero)
                {
                    return new DxgiScreenCapture(region, h);
                }
            }
            catch (Exception ex) when (ex is EntryPointNotFoundException or DllNotFoundException or SEHException)
            {
                // Older DLL or non-DXGI environment: fall through to GDI cleanly.
            }
        }
        return new ScreenCapture(region, fps: 120);
    }

    public Mat? ReadGray()
    {
        if (_disposed) return null;
        if (_gdiFallback is { } gdi) return gdi.ReadGray();
        if (_handle == IntPtr.Zero) return null;

        nuint bytes = (nuint)(_region.Width * _region.Height * 4L);
        int status;
        try
        {
            status = NativeZxingBridge.DxgiAcquireBgra(_handle, 16, _bgra.Data, bytes);
        }
        catch
        {
            status = -1;
        }
        if (status == 0)
        {
            _consecutiveTimeouts++;
            // Static/paused screen (e.g. single-frame INLINE_SMALL or paused sender):
            // 1) If we already have a frame, re-emit it every ~100 ms so preview stays
            //    alive and late-locked decoding never stalls.
            // 2) If DXGI times out before the first desktop repaint (~130 ms),
            //    seed once via GDI while keeping DXGI alive for future DWM frames!
            long now = Environment.TickCount64;
            if (_hasFrame)
            {
                if (now - _lastStaticEmitTicks >= 100)
                {
                    _lastStaticEmitTicks = now;
                    return _gray;
                }
                return null;
            }
            if (_consecutiveTimeouts >= 8)
            {
                if (TrySeedStaticFrameFromGdi())
                {
                    _hasFrame = true;
                    _lastStaticEmitTicks = now;
                    return _gray;
                }
                if (_consecutiveTimeouts >= 30)
                {
                    SwitchToGdiFallback();
                    return _gdiFallback?.ReadGray();
                }
            }
            return null;
        }
        if (status < 0)
        {
            SwitchToGdiFallback();
            return _gdiFallback?.ReadGray();
        }
        _consecutiveTimeouts = 0;
        _hasFrame = true;
        _lastStaticEmitTicks = Environment.TickCount64;
        Cv2.CvtColor(_bgra, _gray, ColorConversionCodes.BGRA2GRAY);
        return _gray;
    }

    public PreviewFrame? SnapshotBgr()
    {
        if (_disposed) return null;
        if (_gdiFallback is { } gdi) return gdi.SnapshotBgr();
        if (_bgra.Empty() || !_hasFrame) return null;
        _bgrPreview.Create(_bgra.Rows, _bgra.Cols, MatType.CV_8UC3);
        Cv2.CvtColor(_bgra, _bgrPreview, ColorConversionCodes.BGRA2BGR);
        return PreviewFrameCopy.FromBgr(_bgrPreview);
    }

    private bool TrySeedStaticFrameFromGdi()
    {
        try
        {
            using var gdi = new ScreenCapture(_region, fps: 15);
            Mat? gray = gdi.ReadGray();
            if (gray is null || gray.Empty()) return false;
            gray.CopyTo(_gray);
            Cv2.CvtColor(_gray, _bgra, ColorConversionCodes.GRAY2BGRA);
            return true;
        }
        catch
        {
            return false;
        }
    }

    private void SwitchToGdiFallback()
    {
        if (_handle != IntPtr.Zero)
        {
            try { NativeZxingBridge.DxgiDestroy(_handle); } catch { }
            _handle = IntPtr.Zero;
        }
        try
        {
            _gdiFallback ??= new ScreenCapture(_region, fps: 60);
        }
        catch
        {
            // Leave IsOpen false if GDI also fails.
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (_handle != IntPtr.Zero)
        {
            try { NativeZxingBridge.DxgiDestroy(_handle); } catch { }
            _handle = IntPtr.Zero;
        }
        _gdiFallback?.Dispose();
        _gdiFallback = null;
        _gray.Dispose();
        _bgrPreview.Dispose();
        _bgra.Dispose();
    }
}
