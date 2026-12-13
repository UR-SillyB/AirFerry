using System.Threading;
using System.Windows;
using AirFerry.Windows.Bundle;
using AirFerry.Windows.Native;
using AirFerry.Windows.Scan;
using AirFerry.Windows.Views;

namespace AirFerry.Windows;

/// <summary>
/// Code-behind for App.xaml. Startup shows <see cref="MainWindow"/> — an
/// <c>hc:Window</c> hosting a Frame whose first page is <c>DeviceSelectView</c>
/// (the device-selection page — the user's first interaction), mirroring how
/// Android's launcher Activity is <c>ScanActivity</c>. Navigation between views
/// uses WPF's <c>NavigationService</c>, the WPF analogue of Android's
/// <c>Intent</c>-based Activity switching.
/// </summary>
public partial class App : Application
{
    /// <summary>
    /// P2-5: single-instance guard — held for the whole process lifetime and
    /// released in <see cref="OnExit"/>. A second launch sees createdNew ==
    /// false, tells the user, and exits quietly.
    /// </summary>
    private Mutex? _singleInstanceMutex;

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);

        // P2-5: one receiver instance at a time — concurrent instances would
        // race on the same ContentStore / ledger / share-export roots.
        try
        {
            _singleInstanceMutex = new Mutex(initiallyOwned: true,
                @"Local\AirFerry.Windows.SingleInstance", out bool createdNew);
            if (!createdNew)
            {
                _singleInstanceMutex.Dispose();
                _singleInstanceMutex = null;
                Services.UiMessages.InfoAsync("AirFerry 已在运行，请勿同时打开多个实例。");
                Shutdown(0);
                return;
            }
        }
        catch (AbandonedMutexException)
        {
            // A previous instance died while holding the mutex (crash/kill):
            // ownership transfers to this process, so continue as the sole
            // instance. The handle was lost with the exception; the mutex is
            // simply abandoned again on exit, which the next launch catches.
        }
        try
        {
            // Native ABI handshake (mirrors Android's ScanActivity check): a
            // stale transfer_engine.dll predating the snapshot ABI lacks
            // airferry_receiver_snapshot_json and would otherwise fail on the
            // first decoded QR frame with an EntryPointNotFoundException.
            uint abi = NativeBridge.NativeAbiVersion();
            if (abi < NativeBridge.NativeAbiVersion4)
            {
                Services.UiMessages.ErrorAsync(
                    $"原生引擎版本过旧（ABI v{abi}，需要 v{NativeBridge.NativeAbiVersion4}）。" +
                    "请重新安装最新版 AirFerry。");
                Shutdown(-1);
                return;
            }
        }
        catch (Exception ex) when (ex is DllNotFoundException or TypeInitializationException or EntryPointNotFoundException)
        {
            Services.UiMessages.ErrorAsync(
                "未找到原生引擎 transfer_engine.dll，请重新安装 AirFerry。\n" + ex.Message);
            Shutdown(-1);
            return;
        }
        try
        {
            ContentStore.MigrateLegacyReceivedIfNeeded();
        }
        catch
        {
            // Non-fatal
        }
        try
        {
            // A4: durable §12 spill/ledger pairs and pending-recovery stages
            // moved from %TEMP%\AirFerry to %LOCALAPPDATA%\AirFerry. Sweep
            // any legacy files into the new root BEFORE the retry pass so an
            // upgrade never strands resumable work in a temp directory that
            // OS janitorial tasks may already have scheduled for deletion.
            DurablePaths.MigrateLegacyDurableData();
        }
        catch
        {
            // Non-fatal
        }
        try
        {
            // Fully materialized receive entries may outlive a failed/crashed
            // ContentStore index commit. Their sidecar carries all logical
            // metadata needed for an idempotent publication retry.
            PendingRecoveryStore.RetryAll();
        }
        catch
        {
            // Non-fatal: retain the staged transaction for the next launch.
        }
        try
        {
            ShareExport.PruneExpired();
        }
        catch
        {
            // Non-fatal
        }
        // MainWindow's constructor applies the persisted theme preference.
        new MainWindow().Show();
    }

    protected override void OnExit(ExitEventArgs e)
    {
        Mutex? mutex = _singleInstanceMutex;
        _singleInstanceMutex = null;
        if (mutex is not null)
        {
            try
            {
                mutex.ReleaseMutex();
            }
            catch (ApplicationException)
            {
                // Ownership was lost (should never happen — this process holds
                // it end-to-end); the OS reclaims it at process exit anyway.
            }
            mutex.Dispose();
        }
        base.OnExit(e);
    }
}
