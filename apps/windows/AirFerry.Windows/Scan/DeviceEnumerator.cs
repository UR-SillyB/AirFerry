using System.Runtime.InteropServices;
using AirFerry.Windows.Models;
using DirectShowLib;

namespace AirFerry.Windows.Scan;

/// <summary>
/// Enumerates video-input devices via DirectShow — the Windows equivalent of
/// Android's <c>CameraX</c> device discovery. This is the host of the
/// user-requested "device selection" feature: webcams and capture cards
/// (USB/HDMI/SDI) both surface as <c>FilterCategory.VideoInputDevice</c>, so one
/// enumeration covers both and the user picks from a dropdown.
/// </summary>
/// <remarks>
/// <para>
/// Capture-card detection is heuristic: DirectShow doesn't tag a device as
/// "card vs. webcam", so we match friendly-name keywords. The label is cosmetic
/// — the capture path (<see cref="VideoCapture"/>) treats both device kinds
/// identically.
/// </para>
/// <para>
/// COM is initialized to <c>MultiNoWait</c> for the duration of the enumeration
/// call so <c>DsDevice.GetDevicesOfCat</c> can talk to the DirectShow COM APIs
/// regardless of the calling thread's apartment state.
/// </para>
/// </remarks>
public static class DeviceEnumerator
{
    // Names containing any of these (case-insensitive) are labelled capture
    // cards. Tuned for the common vendors / generic descriptions — not
    // exhaustive, purely informational.
    private static readonly string[] CaptureCardKeywords =
    [
        "capture", "采集", "magewell", "avermedia", "elgato", "blackmagic",
        "decklink", "intensity", "cam link", "utv", "hdmi", "sdi", "ms2109",
        "ms2100", "ms2130", "ezcap", "genki", "ivcam",
    ];

    /// <summary>
    /// List all video-input devices. Returns an empty list (not null) if none
    /// are attached or enumeration fails — the UI shows an "attach a device"
    /// message rather than throwing.
    /// </summary>
    /// <remarks>
    /// SYNCHRONOUS convenience wrapper for background callers. UI callers
    /// must prefer <see cref="EnumerateAsync"/> (P5): blocking the WPF STA
    /// thread on <c>DsDevice.GetDevicesOfCat</c> freezes the page for as
    /// long as the DirectShow COM enumeration takes (hundreds of ms with
    /// many devices or flaky drivers).
    /// </remarks>
    public static IReadOnlyList<DeviceInfo> Enumerate()
    {
        // DirectShow enumeration requires an STA-equivalent context. Force the
        // right apartment here so callers from any thread work.
        if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA)
        {
            IReadOnlyList<DeviceInfo> result = Array.Empty<DeviceInfo>();
            Thread sta = new(() => result = EnumerateCore())
            {
                IsBackground = true,
                Name = "DeviceEnum",
            };
            sta.SetApartmentState(ApartmentState.STA);
            sta.Start();
            // P2-7: same 10 s watchdog as EnumerateAsync — a wedged DirectShow
            // COM call must not hang a background caller forever. The stale
            // thread is a background thread, so its late write to `result`
            // cannot delay process exit either.
            if (!sta.Join(EnumerationTimeout))
            {
                System.Diagnostics.Debug.WriteLine(
                    "[DeviceEnum] synchronous enumeration exceeded the timeout budget; " +
                    "returning an empty device list");
                return Array.Empty<DeviceInfo>();
            }
            return result;
        }
        return EnumerateCore();
    }

    /// <summary>
    /// P2: watchdog budget for a wedged DirectShow COM enumeration — past
    /// this the await completes with an empty device list instead of hanging
    /// the caller (and its disabled refresh button) forever.
    /// </summary>
    private static readonly TimeSpan EnumerationTimeout = TimeSpan.FromSeconds(10);

    /// <summary>
    /// P5: enumerate video-input devices on a DEDICATED BACKGROUND STA
    /// thread — the WPF UI thread is never blocked on DirectShow COM — and
    /// post the result back to the caller's synchronization context (the UI
    /// thread when invoked from a page). Falls back to a plain task result
    /// when there is no captured context (background callers).
    /// </summary>
    /// <remarks>
    /// P2 hardening: a wedged driver/COM call completes the task with an
    /// empty list after <see cref="EnumerationTimeout"/>, and a torn-down
    /// caller dispatcher (Post throws or never pumps) no longer strands the
    /// TaskCompletionSource — the result is completed from the enumeration
    /// thread instead.
    /// </remarks>
    public static Task<IReadOnlyList<DeviceInfo>> EnumerateAsync()
    {
        SynchronizationContext? callerContext = SynchronizationContext.Current;
        var completion = new TaskCompletionSource<IReadOnlyList<DeviceInfo>>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        Thread sta = new(() =>
        {
            IReadOnlyList<DeviceInfo> result;
            try
            {
                result = EnumerateCore();
            }
            catch (Exception ex)
            {
                // EnumerateCore already degrades COM failures to an empty
                // list; anything escaping here must not fault the caller's
                // await — surface an empty list plus a breadcrumb.
                System.Diagnostics.Debug.WriteLine(
                    $"[DeviceEnum] background enumeration failed: {ex}");
                result = Array.Empty<DeviceInfo>();
            }
            CompleteOnCallerContext(completion, callerContext, result);
        })
        {
            IsBackground = true,
            Name = "DeviceEnum",
        };
        sta.SetApartmentState(ApartmentState.STA);
        sta.Start();

        // P2: watchdog — a hung enumeration must not leave the await pending
        // forever. A late real result is dropped by TrySetResult.
        _ = Task.Delay(EnumerationTimeout).ContinueWith(
            _ =>
            {
                if (completion.TrySetResult(Array.Empty<DeviceInfo>()))
                {
                    System.Diagnostics.Debug.WriteLine(
                        "[DeviceEnum] enumeration exceeded the timeout budget; " +
                        "completing with an empty device list");
                }
            }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
        return completion.Task;
    }

    /// <summary>
    /// Completes <paramref name="completion"/> on the caller's captured
    /// synchronization context when possible. P2: a shut-down WPF dispatcher
    /// makes <c>Post</c> throw (and a stopped dispatcher never pumps) — fall
    /// back to completing from THIS thread so the awaiting handler cannot
    /// hang on a dead message pump.
    /// </summary>
    private static void CompleteOnCallerContext(
        TaskCompletionSource<IReadOnlyList<DeviceInfo>> completion,
        SynchronizationContext? callerContext,
        IReadOnlyList<DeviceInfo> result)
    {
        if (callerContext is null)
        {
            completion.TrySetResult(result);
            return;
        }
        try
        {
            callerContext.Post(_ => completion.TrySetResult(result), null);
        }
        catch (Exception ex)
        {
            System.Diagnostics.Debug.WriteLine(
                $"[DeviceEnum] posting the result to the caller context failed " +
                $"({ex.Message}); completing from the enumeration thread");
            completion.TrySetResult(result);
        }
    }

    private static IReadOnlyList<DeviceInfo> EnumerateCore()
    {
        try
        {
            DsDevice[] ds = DsDevice.GetDevicesOfCat(FilterCategory.VideoInputDevice);
            if (ds.Length == 0)
            {
                return Array.Empty<DeviceInfo>();
            }
            var list = new DeviceInfo[ds.Length];
            for (int i = 0; i < ds.Length; i++)
            {
                string name = ds[i].Name ?? $"Device {i}";
                // DirectShowLib.Standard doesn't expose MonikerString; use
                // index as identifier (VideoCapture binds by index).
                string moniker = i.ToString();
                bool isCard = LooksLikeCaptureCard(name);
                list[i] = new DeviceInfo(name, moniker, i, isCard);
            }
            return list;
        }
        catch (COMException)
        {
            // No DirectShow / no devices — surface an empty list, not a crash.
            return Array.Empty<DeviceInfo>();
        }
    }

    private static bool LooksLikeCaptureCard(string name)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            return false;
        }
        foreach (string keyword in CaptureCardKeywords)
        {
            if (name.Contains(keyword, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }
}
