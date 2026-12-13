using System.Runtime.InteropServices;

namespace AirFerry.Windows.Native;

/// <summary>
/// C ABI for the shared ZXing-C++ decoder used by both Android and Windows.
/// Input pixels remain caller-owned; successful decode output is native-owned
/// and must be released with <see cref="BufferFree"/> after copying.
/// </summary>
internal static class NativeZxingBridge
{
    private const string LibName = "airferry_zxing.dll";

    [DllImport(LibName, CallingConvention = CallingConvention.Cdecl,
        EntryPoint = "airferry_zxing_abi_version")]
    internal static extern uint AbiVersion();

    [DllImport(LibName, CallingConvention = CallingConvention.Cdecl,
        EntryPoint = "airferry_zxing_track")]
    internal static extern int Track([In, Out] int[] state, nuint words, int operation, int count);

    [DllImport(LibName, CallingConvention = CallingConvention.Cdecl,
        EntryPoint = "airferry_zxing_decode_multi_y")]
    internal static extern int DecodeMultiY(
        byte[] pixels,
        nuint pixelLen,
        int width,
        int height,
        int rowStride,
        int[]? hints,
        nuint hintCount,
        float marginFraction,
        out IntPtr outBuffer,
        out nuint outLen);

    [DllImport(LibName, CallingConvention = CallingConvention.Cdecl,
        EntryPoint = "airferry_zxing_decode_multi_y_ex")]
    internal static extern int DecodeMultiYEx(
        byte[] pixels,
        nuint pixelLen,
        int width,
        int height,
        int rowStride,
        int[]? hints,
        nuint hintCount,
        float marginFraction,
        int backlogged,
        int allowQrFallback,
        out IntPtr outBuffer,
        out nuint outLen);

    [DllImport(LibName, CallingConvention = CallingConvention.Cdecl,
        EntryPoint = "airferry_zxing_buffer_free")]
    internal static extern void BufferFree(IntPtr buffer);

    // Optional DXGI Desktop Duplication capture (compiled into airferry_zxing.dll on Windows).
    [DllImport(LibName, CallingConvention = CallingConvention.Cdecl,
        EntryPoint = "airferry_dxgi_create")]
    internal static extern IntPtr DxgiCreate(int x, int y, int width, int height);

    [DllImport(LibName, CallingConvention = CallingConvention.Cdecl,
        EntryPoint = "airferry_dxgi_acquire_bgra")]
    internal static extern int DxgiAcquireBgra(IntPtr handle, uint timeoutMs, IntPtr outBgra, nuint outLen);

    [DllImport(LibName, CallingConvention = CallingConvention.Cdecl,
        EntryPoint = "airferry_dxgi_destroy")]
    internal static extern void DxgiDestroy(IntPtr handle);
}
