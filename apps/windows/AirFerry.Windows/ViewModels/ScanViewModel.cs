using System.Collections.ObjectModel;
using System.Diagnostics;
using System.IO;
using System.Text;
using AirFerry.Windows.Bundle;
using AirFerry.Windows.Models;
using AirFerry.Windows.Native;
using AirFerry.Windows.Scan;
using CommunityToolkit.Mvvm.ComponentModel;
using CommunityToolkit.Mvvm.Input;
using OpenCvSharp;

namespace AirFerry.Windows.ViewModels;

/// <summary>
/// The scan-page state machine — the Windows counterpart of Android's
/// <c>ScanActivity</c>. Owns the <see cref="IFrameSource"/> (producer — a
/// DirectShow device, a screen rectangle or a window), <see cref="QrDecodePool"/>
/// (N parallel decoders + serialized ingest), and a single
/// <see cref="ReceiverSession"/> (the Rust RaptorQ engine). On completion
/// it assembles the bytes, trims RaptorQ zero-padding, verifies CRC, unpacks a
/// bundle if present, and stages the result for the detail/bundle views.
/// </summary>
/// <remarks>
/// <para>
/// <b>Threading model</b>: a dedicated producer thread pulls frames from the
/// camera and feeds the pool. The pool's workers do the ZXing decode in
/// parallel; ingest (the <see cref="ReceiverSession.Ingest"/> call) is
/// serialized inside the pool under <see cref="QrDecodePool.IngestLock"/>. The
/// final assemble also runs under that lock (via <see cref="QrDecodePool.RunExclusive{T}"/>)
/// so no straggler ingest can race the borrow. The recovery task remains part
/// of the session lifetime: teardown waits for it and all workers before
/// destroying the native receiver.
/// </para>
/// <para>
/// <b>Files land in</b> the content-addressed <see cref="ContentStore"/> under
/// <c>%USERPROFILE%\Documents\AirFerry\store\</c>.
/// </para>
/// </remarks>
public partial class ScanViewModel : ObservableObject, IDisposable
{
    private IFrameSource? _capture;
    private QrDecodePool? _pool;
    private ReceiverSession? _session;
    /// <summary>
    /// On-disk staging for completed chunks (bounded-memory ledger): chunks are
    /// spilled + evicted on the ingest thread as they complete; recovery reads
    /// the canonical stream straight from the file. Owns the §12 durable pair
    /// (spill + ledger + resumed re-verification set) behind the P0 stop/reset
    /// race guard — see <see cref="ResumeBacking"/>.
    /// </summary>
    private readonly ResumeBacking _backing = new();
    private Thread? _producerThread;
    private volatile bool _producerRunning;
    private bool _disposed;
    private int _recoveryStarted;
    /// <summary>
    /// Latch for "the Manifest object has been decoded" (the status word's
    /// ManifestReady bit is an EDGE event). Probing
    /// <c>session.GetSnapshot().Entries.Count &gt; 0</c> instead rebuilt the
    /// full native snapshot JSON on EVERY ingested symbol during the
    /// "all chunks done but Manifest pending" window.
    /// </summary>
    private volatile bool _manifestDecoded;
    private long _nextReverifyMs;
    /// <summary>
    /// Set when staging invalidated locally-corrupt spill chunks and returned
    /// None: the receiver stays armed awaiting the sender's next epoch to
    /// re-supply exactly those chunks (NOT a failed assembly).
    /// </summary>
    private bool _awaitingChunkResupply;
    /// <summary>A recovery publication failed while the only recoverable
    /// spill/ledger remains: stop the pipeline and require user retry/abandon.</summary>
    private bool _recoveryPausedAfterFailure;
    private int _sessionEpoch;
    private readonly object _lifecycleGate = new();
    private Task<RecoveryOutcome>? _recoveryCoreTask;
    private Task _deferredCleanupTask = Task.CompletedTask;
    private readonly object _commitGate = new();
    private readonly Queue<SpillCommitItem> _commitQueue = new();
    private int _commitsInFlight;
    private Thread? _commitThread;
    private readonly record struct SpillCommitItem(
        ReceiverSession Session,
        QrDecodePool Pool,
        int Epoch,
        ChunkSpillStore Spill,
        Af2LedgerStore Ledger,
        int Index,
        int ChunkRawSize,
        byte[] Bytes);

    private int[] _trackedBoxes = [];
    private int _trackedWidth;
    private int _trackedHeight;
    public int[] TrackedBoxes => _trackedBoxes;
    public int TrackedFrameWidth => _trackedWidth;
    public int TrackedFrameHeight => _trackedHeight;
    private readonly Queue<RateSample> _rateSamples = new();
    private long _transferStartTimestamp;
    private long _decodePerSecond;
    private long _recentWireBytesPerSecond;
    private const int PreviewFps = 15;
    private const int RateWindowSeconds = 3;
    private const int RateMinMilliseconds = 500;
    /// <summary>Continuous-receive folder sink (null = single-receive mode).</summary>
    private AirFerry.Windows.Bundle.ContinuousSaver? _continuousSaver;
    /// <summary>
    /// Latch for "a background pre-scan duplicate check is in flight" (A2): the
    /// whole-file SHA-256 re-verification never runs on the UI thread, and the
    /// latch stops the 7 Hz refresh timer from dispatching duplicates while one
    /// check is pending.
    /// </summary>
    private int _preScanDedupInFlight;

    /// <summary>Session whose pre-scan duplicate checks already ran (once per receiver).</summary>
    private ReceiverSession? _preScanCheckedSession;

    private sealed record AssembledPayload(
        byte[] Bytes,
        ulong ExpectedCrc,
        bool CrcKnown,
        string DisplayName,
        ulong OriginalSize);

    private readonly record struct RateSample(
        long Timestamp, long DecodedSymbols, long ReceivedSymbols);

    private readonly record struct LiveSnapshot(
        ProgressSnapshot? Progress,
        string FileName,
        ulong FileSize,
        uint SymbolSize,
        int EstimatedTotalSymbols);

    /// <summary>The frame source chosen in the device-select page.</summary>
    [ObservableProperty]
    private ScanSource? _selectedSource;

    [ObservableProperty]
    private string _statusText = "等待扫码…";

    [ObservableProperty]
    private double _progress;

    [ObservableProperty]
    private string _receivedSymbolsText = "0";

    [ObservableProperty]
    private string _totalSymbolsText = "0";

    [ObservableProperty]
    private string _lossRatioText = "0.0%";

    [ObservableProperty]
    private string _recoveryStageText = string.Empty;

    [ObservableProperty]
    private bool _isComplete;

    [ObservableProperty]
    private bool _isRecovering;

    [ObservableProperty]
    private bool _isScanning;

    [ObservableProperty]
    private string _scanMetricsText = "采集 0 帧 · 丢弃 0 帧 · 解码 0 码";

    [ObservableProperty]
    private string _fileSummaryText = "等待描述符…";

    [ObservableProperty]
    private string _transferMetricsText = "解码 0 符号/秒 · 有效 0 B/s · 用时 00:00";

    /// <summary>Raised when a transfer finishes recovering — carries the result.</summary>
    public event Action<RecoveryResult>? TransferCompleted;

    /// <summary>
    /// Raised by the producer thread at most <see cref="PreviewFps"/> times per
    /// second. Subscribers must marshal rendering to their UI dispatcher.
    /// </summary>
    public event Action<PreviewFrame>? PreviewFrameReady;

    /// <summary>One entry in the continuous-receive feed (newest first).</summary>
    public enum ContinuousItemStatus { Saved, Skipped, Failed }

    public sealed record ContinuousReceivedItem(
        string TimeText,
        string Name,
        string SizeText,
        ContinuousItemStatus Status,
        string? Error = null)
    {
        /// <summary>Preformatted feed line for the ItemsControl template.</summary>
        public string Line => Status switch
        {
            ContinuousItemStatus.Skipped => $"{TimeText}  {Name} · 重复，已跳过",
            ContinuousItemStatus.Failed => $"{TimeText}  {Name} · 保存失败: {Error}",
            _ => $"{TimeText}  {Name} · {SizeText}",
        };
    }

    /// <summary>
    /// Continuous mode: on completion do not navigate — save into the chosen
    /// folder, re-arm a fresh receiver and keep scanning for the next file.
    /// </summary>
    public bool ContinuousMode { get; private set; }

    public string ContinuousSaveDir => _continuousSaver?.TargetDir ?? string.Empty;

    public int ContinuousSavedCount { get; private set; }

    public int ContinuousSkippedCount { get; private set; }

    /// <summary>Most-recent-first feed of continuous saves (dispatcher thread only).</summary>
    public ObservableCollection<ContinuousReceivedItem> ContinuousItems { get; } = [];

    public string ContinuousSummaryText =>
        ContinuousMode || ContinuousSavedCount > 0 || ContinuousSkippedCount > 0
            ? $"已保存 {ContinuousSavedCount} 份 · 跳过 {ContinuousSkippedCount} 份重复"
            : string.Empty;

    /// <summary>
    /// Point continuous mode at a folder and enable it. Re-enabling with the
    /// same folder keeps the dedup set (a toggled-off period does not forget
    /// what was already saved); a different folder starts fresh.
    /// </summary>
    public void SetContinuousDir(string dir)
    {
        bool sameDir = _continuousSaver is not null && string.Equals(
            _continuousSaver.TargetDir, dir, StringComparison.OrdinalIgnoreCase);
        if (!sameDir)
        {
            _continuousSaver = new AirFerry.Windows.Bundle.ContinuousSaver(dir);
            ContinuousSavedCount = 0;
            ContinuousSkippedCount = 0;
            ContinuousItems.Clear();
        }
        ContinuousMode = true;
    }

    public void DisableContinuous()
    {
        // Keep the saver instance: toggling back on with the same folder
        // continues to dedup against earlier saves.
        ContinuousMode = false;
    }


    /// <summary>
    /// Durable §12 backing directory (A4): <c>%LOCALAPPDATA%\AirFerry</c> —
    /// spill/ledger pairs must survive reboots and %TEMP% janitorial sweeps.
    /// The disposable share export keeps its own <c>%TEMP%</c> location
    /// (<see cref="DurablePaths.ShareRoot"/>). See <see cref="DurablePaths"/>.
    /// </summary>
    private static string DurableDir => DurablePaths.Root;

    /// <summary>
    /// Start the pipeline on <paramref name="source"/> (device, screen region
    /// or window). Idempotent — calling while running first stops the previous
    /// session.
    /// </summary>
    [RelayCommand]
    public void StartScan(ScanSource source)
    {
        // Retry publication in-place when possible: no fresh camera frames are
        // needed, and even a native-only fallback keeps its recovered bytes.
        if (_recoveryPausedAfterFailure && Equals(source, SelectedSource) &&
            _session is { } retrySession && _pool is { } retryPool)
        {
            if (_recoveryCoreTask is not null) return;
            _recoveryPausedAfterFailure = false;
            IsScanning = true;
            // A5/A8: read the epoch through Volatile like every other guard —
            // a deferred stop may have advanced it between dispatch and retry.
            _ = RecoverAndStageAsync(retrySession, retryPool,
                Volatile.Read(ref _sessionEpoch),
                ContinuousMode ? _continuousSaver : null);
            return;
        }
        StopScan();
        lock (_lifecycleGate)
        {
            if (!_deferredCleanupTask.IsCompleted)
            {
                StatusText = "上一个摄像头仍在后台释放，请稍后重试";
                return;
            }
        }
        Interlocked.Increment(ref _sessionEpoch);
        SelectedSource = source;
        IsComplete = false;
        IsRecovering = false;
        Progress = 0;
        ReceivedSymbolsText = "0";
        TotalSymbolsText = "0";
        LossRatioText = "0.0%";
        ResetLiveMetrics();
        RecoveryStageText = string.Empty;
        _preScanCheckedSession = null;
        // P2: a fresh session must not inherit the previous transfer's
        // "awaiting re-supply" pause state.
        _awaitingChunkResupply = false;
        // Explicit (re)start is the user's retry of the preserved §12 resume.
        _recoveryPausedAfterFailure = false;

        try
        {
            uint zxingAbi = ZxingDecoder.AbiVersion();
            if (zxingAbi != 2)
            {
                throw new InvalidOperationException(
                    $"二维码解码库 ABI 不兼容（期望 2，实际 {zxingAbi}）");
            }
            uint nativeAbi = NativeBridge.NativeAbiVersion();
            if (nativeAbi < NativeBridge.NativeAbiVersion4)
            {
                throw new InvalidOperationException(
                    $"传输引擎 ABI 不兼容（期望 >= {NativeBridge.NativeAbiVersion4}，实际 {nativeAbi}）");
            }
            // Always reload the newest disk candidate, not a ledger left bound
            // by StopScan. An older paused transfer must not hide newer work.
            DetachResumeBacking();
            _session = new ReceiverSession();
            _manifestDecoded = false;
            TryResumeFromLedger();
            Interlocked.Exchange(ref _recoveryStarted, 0);
            _capture = FrameSourceFactory.Create(source);
            if (!_capture.IsOpen)
            {
                StopScan();
                StatusText = source is DeviceSource
                    ? "无法打开设备，请检查是否被其他程序占用"
                    : $"无法打开视频源: {source.DisplayName}";
                return;
            }

            // The onDecoded callback runs under the pool's IngestLock. Returns true
            // when this symbol completes recovery so the pool stops ingesting.
            _pool = new QrDecodePool((payload, bbox) => OnDecoded(payload, bbox));
            _pool.Start();

            // Producer thread: pull frames and enqueue them. The pool handles the
            // drop-newest backpressure when workers can't keep up.
            _producerRunning = true;
            _producerThread = new Thread(ProducerLoop)
            {
                IsBackground = true,
                Name = "video-producer",
            };
            _producerThread.Start();

            IsScanning = true;
            StatusText = $"正在扫描… 视频源: {source.DisplayName}";
        }
        catch (Exception ex)
        {
            StopScan();
            StatusText = $"启动设备失败: {ex.Message}";
        }
    }

    [RelayCommand]
    public void StopScan()
    {
        StopScanCore(expectedEpoch: null, preserveResume: true);
    }

    /// <param name="expectedEpoch">
    /// Epoch guard for deferred stops (frame-source lost dispatched from the
    /// producer thread): if a new pipeline started between dispatch and
    /// execution the epoch moved on, and tearing down whatever is current
    /// would silently kill the fresh pipeline. <see langword="null"/> = stop
    /// unconditionally (user-initiated). Returns true when the stop ran.
    /// </param>
    private bool StopScanCore(long? expectedEpoch, bool preserveResume)
    {
        Thread? producer;
        QrDecodePool? pool;
        IFrameSource? capture;
        ReceiverSession? session;
        ResumeBacking.DetachedPair detached = default;
        ChunkSpillStore? spill;
        Af2LedgerStore? ledgerToDiscard;
        Task<RecoveryOutcome>? recoveryTask;
        Task cleanup;
        lock (_lifecycleGate)
        {
            if (expectedEpoch is long expected && expected != _sessionEpoch)
            {
                return false;
            }
            _producerRunning = false;
            IsScanning = false;
            Interlocked.Increment(ref _sessionEpoch);

            // A previously detached camera read is still being cleaned up. Do
            // not lose that task or attempt to dispose the same pipeline twice.
            if (_capture is null && _pool is null && _session is null &&
                !_deferredCleanupTask.IsCompleted)
            {
                if (!preserveResume)
                {
                    // Reset can arrive while a slow camera teardown still owns
                    // the detached spill. Delete the resume pair only after
                    // that teardown has closed its handle.
                    ResumeBacking.DetachedPair delayed =
                        _backing.Detach(preserveResume: false);
                    Af2LedgerStore? delayedLedger = delayed.Ledger;
                    Task delayedCleanup = _deferredCleanupTask;
                    _ = delayedCleanup.ContinueWith(_ =>
                    {
                        delayed.Release();
                        Af2LedgerStore.SweepOrphanPartials(DurableDir);
                    }, CancellationToken.None,
                        TaskContinuationOptions.ExecuteSynchronously,
                        TaskScheduler.Default);
                }
                StatusText = "摄像头响应缓慢，正在后台安全释放…";
                return true;
            }
            producer = _producerThread;
            _producerThread = null;
            pool = _pool;
            _pool = null;
            capture = _capture;
            _capture = null;
            session = _session;
            _session = null;
            // P0 stop/reset race guard: latch the stop flag FIRST, then detach
            // the durable pair strictly mutually exclusive with the ingest
            // thread. A worker already inside OnDecoded's ChunkReady drain
            // used to re-read the nulled `_chunkSpill` field and its `??=`
            // fallback would construct a FRESH ChunkSpillStore
            // (deleteExisting: true) — deleting the just-preserved .partial
            // bytes, overwriting the ledger header and orphaning the old
            // FileStream. Now: (1) BeginStop makes any later drain attempt
            // refuse (re)creation; (2) holding IngestLock across the detach
            // means no in-flight drain can interleave — it either finished
            // before the latch (its writes are part of the preserved pair)
            // or sees IngestStopped and never starts. Every detached
            // instance is handed to CleanupDetachedPipeline exactly once,
            // which closes or discards it — no orphan streams.
            _backing.BeginStop();
            if (pool is not null)
            {
                pool.RunExclusive(() =>
                {
                    pool.IngestStopped = true;
                    return true;
                });
            }
            WaitPendingSpillCommits();
            detached = _backing.Detach(preserveResume);
            spill = detached.Spill;
            ledgerToDiscard = detached.LedgerToDiscard;
            recoveryTask = _recoveryCoreTask;
            if (producer is null && pool is null && capture is null &&
                session is null && spill is null && ledgerToDiscard is null &&
                recoveryTask is null)
            {
                cleanup = Task.CompletedTask;
            }
            else
            {
                // Publish the cleanup task while still holding the lifecycle
                // gate. A simultaneous StopScan then observes it and cannot
                // detach/dispose a second copy of this pipeline.
                // P0 A3 (audit round 2): CleanupDetachedPipeline RETURNS the
                // task that owns the complete release — on a producer-join
                // timeout that is the quarantine watcher (join producer →
                // release), not a fire-and-forget branch. Task.Run over a
                // Func<Task> auto-unwraps (the returned Task completes only
                // when the watcher completes), so `_deferredCleanupTask`
                // (and therefore StartScan's overlap gate and
                // `_recoveryCoreTask`'s lifetime) stays incomplete until the
                // old producer/recovery has TRULY exited and every resource
                // is released. The typed Func<Task> local pins the overload
                // (a bare lambda would bind Action and drop the watcher).
                Func<Task> release = () => CleanupDetachedPipeline(
                    producer, pool, capture, session, spill, ledgerToDiscard,
                    preserveResume, recoveryTask);
                cleanup = Task.Run(release);
                _deferredCleanupTask = cleanup;
            }
        }

        if (ReferenceEquals(cleanup, Task.CompletedTask))
        {
            ResetStoppedUi();
            return true;
        }

        // Never free a capture, decode pool or Rust session while a producer,
        // native decode, ingest or recovery call may still be using it. Perform
        // the complete ordered teardown as one task. Give the synchronous wait
        // a SHORT budget (StopScan runs on the UI thread via Start/Reset/
        // navigation): the normal teardown finishes well inside it, and a
        // wedged DirectShow read is quarantined to the background instead of
        // freezing the UI for seconds; the task retains every resource and
        // disposes them only after the read exits.
        Task completed = Task.WhenAny(cleanup, Task.Delay(TimeSpan.FromMilliseconds(150)))
            .GetAwaiter().GetResult();
        if (!ReferenceEquals(completed, cleanup))
        {
            _ = cleanup.ContinueWith(t =>
            {
                _ = t.Exception; // Observe a delayed teardown fault.
                lock (_lifecycleGate)
                {
                    if (ReferenceEquals(_deferredCleanupTask, cleanup))
                        _deferredCleanupTask = Task.CompletedTask;
                    if (ReferenceEquals(_recoveryCoreTask, recoveryTask))
                        _recoveryCoreTask = null;
                }
            }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously,
                TaskScheduler.Default);
            StatusText = "摄像头响应缓慢，正在后台安全释放…";
            IsRecovering = false;
            return true;
        }

        try
        {
            cleanup.GetAwaiter().GetResult();
        }
        finally
        {
            lock (_lifecycleGate)
            {
                if (ReferenceEquals(_deferredCleanupTask, cleanup))
                    _deferredCleanupTask = Task.CompletedTask;
                if (ReferenceEquals(_recoveryCoreTask, recoveryTask))
                    _recoveryCoreTask = null;
            }
        }
        ResetStoppedUi();
        return true;
    }

    private static Task CleanupDetachedPipeline(
        Thread? producer,
        QrDecodePool? pool,
        IFrameSource? capture,
        ReceiverSession? session,
        ChunkSpillStore? spill,
        Af2LedgerStore? ledgerToDiscard,
        bool preserveResume,
        Task<RecoveryOutcome>? recoveryTask)
    {
        // Producer owns ReadGray/SnapshotBgr. It must exit before capture.Dispose.
        // A3: bounded join — a wedged DirectShow/采集卡 driver read would
        // otherwise hang this cleanup forever and keep the camera handle
        // locked system-wide. On timeout the release is quarantined to a
        // watcher task that waits for the producer off any UI/lifecycle path
        // and only THEN disposes — disposing a capture whose producer thread
        // may still be inside a driver call would race the driver.
        // P0 A3 (audit round 2): the watcher's Task is RETURNED (and unwrapped
        // into the caller's cleanup task) instead of being fire-and-forget —
        // `_deferredCleanupTask` must stay incomplete while the old producer /
        // recovery is still running, or StartScan would admit an overlapping
        // pipeline and `_recoveryCoreTask` would be cleared too early.
        if (producer?.IsAlive == true && !producer.Join(3_000))
        {
            System.Diagnostics.Debug.WriteLine(
                "[teardown] producer join exceeded 3s; capture/session release " +
                "quarantined to a watcher task until the driver read returns");
            return Task.Run(() =>
            {
                try
                {
                    producer.Join();
                }
                catch (InvalidOperationException ex)
                {
                    System.Diagnostics.Debug.WriteLine(
                        $"[teardown] watcher join failed: {ex.Message}");
                }
                ReleasePipelineResources(
                    pool, capture, session, spill, ledgerToDiscard,
                    preserveResume, recoveryTask);
            });
        }
        ReleasePipelineResources(
            pool, capture, session, spill, ledgerToDiscard,
            preserveResume, recoveryTask);
        return Task.CompletedTask;
    }

    /// <summary>
    /// The ordered resource release after the producer has exited: recovery
    /// task result, then pool → spill/ledger → session → capture. Shared by
    /// the normal path and the A3 quarantine watcher.
    /// </summary>
    private static void ReleasePipelineResources(
        QrDecodePool? pool,
        IFrameSource? capture,
        ReceiverSession? session,
        ChunkSpillStore? spill,
        Af2LedgerStore? ledgerToDiscard,
        bool preserveResume,
        Task<RecoveryOutcome>? recoveryTask)
    {
        if (recoveryTask is not null)
        {
            try
            {
                recoveryTask.GetAwaiter().GetResult();
            }
            catch (Exception ex)
            {
                // The UI continuation reports recovery errors. Teardown still
                // owns and must release all native/managed resources.
                System.Diagnostics.Debug.WriteLine(
                    $"[teardown] recovery task faulted: {ex.Message}");
            }
        }

        try
        {
            if (pool is not null)
            {
                pool.RunExclusive(() =>
                {
                    pool.IngestStopped = true;
                    return true;
                });
                pool.Dispose();
            }
        }
        finally
        {
            try
            {
                var pair = new ResumeBacking.DetachedPair(
                    spill, ledgerToDiscard, null, preserveResume);
                pair.Release();
            }
            catch (Exception ex)
            {
                System.Diagnostics.Debug.WriteLine(
                    $"[teardown] durable backing release failed: {ex.Message}");
            }
            finally
            {
                try
                {
                    if (!preserveResume) session?.DiscardEquations();
                    session?.Dispose();
                }
                catch (Exception ex)
                {
                    System.Diagnostics.Debug.WriteLine(
                        $"[teardown] session dispose failed: {ex.Message}");
                }
                finally
                {
                    try
                    {
                        capture?.Dispose();
                    }
                    catch (Exception ex)
                    {
                        System.Diagnostics.Debug.WriteLine(
                            $"[teardown] capture dispose failed: {ex.Message}");
                    }
                }
            }
        }
    }

    private void ResetStoppedUi()
    {
        IsRecovering = false;
        if (!IsComplete)
        {
            Progress = 0;
            ReceivedSymbolsText = "0";
            StatusText = "已停止";
        }
    }

    /// <summary>
    /// Reset for a fresh scan: clear completion + progress so a new transfer can
    /// start from zero.
    /// </summary>
    [RelayCommand]
    public void ResetSession()
    {
        StopScanCore(expectedEpoch: null, preserveResume: false);
        IsComplete = false;
        Progress = 0;
        ReceivedSymbolsText = "0";
        TotalSymbolsText = "0";
        LossRatioText = "0.0%";
        ResetLiveMetrics();
        RecoveryStageText = string.Empty;
        StatusText = "等待扫码…";
    }

    /// <summary>
    /// Producer: perform the only camera read, feed grayscale pixels to the
    /// decode pool, and publish a throttled BGR snapshot for preview.
    /// </summary>
    private void ProducerLoop()
    {
        if (OperatingSystem.IsWindows())
        {
            _ = ScreenNative.SetThreadExecutionState(
                ScreenNative.ES_CONTINUOUS | ScreenNative.ES_SYSTEM_REQUIRED | ScreenNative.ES_DISPLAY_REQUIRED);
        }
        try
        {
            ProducerLoopCore();
        }
        finally
        {
            if (OperatingSystem.IsWindows())
            {
                _ = ScreenNative.SetThreadExecutionState(ScreenNative.ES_CONTINUOUS);
            }
        }
    }

    private void ProducerLoopCore()
    {
        long previewInterval = Math.Max(1, Stopwatch.Frequency / PreviewFps);
        long nextPreviewAt = 0;
        int consecutiveFailures = 0;
        while (_producerRunning)
        {
            // Snapshot references once per iteration. StopScan may detach the
            // fields while a driver call is blocked, but keeps these objects
            // alive until this producer exits.
            IFrameSource? capture = _capture;
            QrDecodePool? pool = _pool;
            if (capture is null || pool is null) break;
            Mat? gray;
            try
            {
                gray = capture.ReadGray();
            }
            catch (Exception ex)
            {
                // A driver hiccup (OpenCvException from a wedged DirectShow
                // read, etc.) must not escape this thread — an unhandled
                // exception on a raw Thread kills the process. Back off and
                // treat persistent failure as a lost source.
                System.Diagnostics.Debug.WriteLine($"[producer] ReadGray failed: {ex}");
                if (++consecutiveFailures >= 10)
                {
                    HandleFrameSourceLost();
                    break;
                }
                Thread.Sleep(50);
                continue;
            }
            if (gray is null)
            {
                if (!capture.IsOpen)
                {
                    // Source is gone for good (captured window closed, region
                    // invalid, device died). StopScan joins this producer —
                    // dispatching it synchronously here would self-deadlock.
                    HandleFrameSourceLost();
                    break;
                }
                // Transient miss — a few nulls in a row is normal.
                Thread.Sleep(10);
                continue;
            }
            try
            {
                // Submit clones the pixels; the Mat itself is reused by VideoCapture.
                pool.Submit(gray);
                consecutiveFailures = 0;
            }
            catch (Exception ex)
            {
                System.Diagnostics.Debug.WriteLine($"[producer] Submit failed: {ex}");
                if (++consecutiveFailures >= 10)
                {
                    HandleFrameSourceLost();
                    break;
                }
                Thread.Sleep(50);
            }

            long now = Stopwatch.GetTimestamp();
            if (now >= nextPreviewAt)
            {
                PreviewFrame? preview = null;
                try
                {
                    preview = capture.SnapshotBgr();
                }
                catch (Exception ex)
                {
                    // Preview is cosmetic — never let it kill the producer.
                    System.Diagnostics.Debug.WriteLine($"[producer] SnapshotBgr failed: {ex}");
                }
                if (preview is not null)
                {
                    Action<PreviewFrame>? handler = PreviewFrameReady;
                    if (handler is null)
                    {
                        preview.Dispose();
                        nextPreviewAt = now + previewInterval;
                        continue;
                    }
                    try
                    {
                        // Ownership transfers to the single UI subscriber.
                        handler(preview);
                    }
                    catch
                    {
                        preview.Dispose();
                        // Preview is cosmetic. A subscriber must never kill the
                        // capture/decode producer thread.
                    }
                }
                nextPreviewAt = now + previewInterval;
            }
        }
    }

    /// <summary>
    /// The frame source died mid-scan (captured window closed, screen region
    /// invalid, device unplugged). Runs on the producer thread, so the stop
    /// itself is dispatched — <see cref="StopScan"/> joins the producer and
    /// would otherwise wait on itself. The status message is written after the
    /// stop so <c>ResetStoppedUi</c> cannot overwrite it.
    /// </summary>
    private void HandleFrameSourceLost()
    {
        long epochAtLoss = Volatile.Read(ref _sessionEpoch);
        _ = Task.Run(() =>
        {
            bool ran = false;
            try
            {
                ran = StopScanCore(epochAtLoss, preserveResume: true);
            }
            catch (Exception ex)
            {
                // The cleanup path reports its own failures; the message below
                // is the actionable one either way.
                System.Diagnostics.Debug.WriteLine(
                    $"[producer] frame-source-lost stop failed: {ex}");
            }
            if (ran)
            {
                // Only claim the source died if the stop actually targeted the
                // session that lost it — a newer session must keep its status.
                StatusText = "视频源已关闭，扫描已停止";
            }
        });
    }

    /// <summary>
    /// §12 crash recovery: rebuild the session from the most recent ledger
    /// journal before any frame is ingested (Resume requires an unlocked
    /// receiver). A journal without its spill file is worthless — the chunk
    /// bytes live there — and both are dropped by the caller.
    /// </summary>
    private bool TryResumeFromLedger()
    {
        Af2LedgerStore.SweepOrphanPartials(DurableDir);
        ReceiverSession? session = _session;
        if (session is null)
        {
            return false;
        }
        // Progress by excluding rejected ids, never by deleting a merely
        // incompatible candidate: old durable work must not be destroyed just
        // because the newest ledger is for a different/incompatible transfer.
        var attempted = new HashSet<string>(StringComparer.Ordinal);
        while (true)
        {
            Af2LedgerStore? ledger = Af2LedgerStore.LoadMostRecent(DurableDir, attempted);
            if (ledger is null) return false;
            attempted.Add(ledger.TransferIdHex);
            string spillPath = Path.Combine(
                DurableDir, $"af2-{ledger.TransferIdHex}.partial");
            // A5: pre-filter illegal journal indices BEFORE handing them to
            // the native Resume — a negative int would wrap into a huge uint
            // and an index beyond the wire-legal chunk ceiling can never be
            // valid. (Reload() already rejects such records; this is the
            // defensive second gate at the native boundary.)
            uint[] completed = ledger.CompletedIndices
                .Where(i => i >= 0 && i < Af2LedgerStore.MaxChunkCount)
                .Select(i => (uint)i)
                .ToArray();
            if (!File.Exists(spillPath) || !session.Resume(ledger.RootFrameBytes, completed))
            {
                // Keep the durable pair: the next app start may be able to use
                // it, and deleting here is indistinguishable from abandon.
                continue;
            }
            ReceiverSession.Snapshot resumed = session.GetSnapshot();
            if (!string.Equals(resumed.TransferIdHex, ledger.TransferIdHex, StringComparison.Ordinal) ||
                resumed.ChunkRawSize != (uint)ledger.ChunkRawSize || resumed.ChunkCount == 0)
            {
                // The ROOT is authoritative. Reset the native lock before
                // trying an older candidate whose header/storage pair may be valid.
                session.Dispose();
                session = new ReceiverSession();
                _session = session;
                continue;
            }
            int[] validCompleted = ledger.CompletedIndices
                .Where(index => index >= 0 && index < Af2LedgerStore.MaxChunkCount &&
                    (uint)index < resumed.ChunkCount)
                .ToArray();
            // deleteExisting: false — the spill file holds this transfer's durable
            // chunk bytes; the ctor's orphan-wipe must not destroy it. The ledger
            // bits say which chunks are physically present in it.
            ChunkSpillStore resumedSpill = new(
                DurableDir, ledger.TransferIdHex, deleteExisting: false);
            resumedSpill.MarkResumed(validCompleted);
            _backing.Attach(resumedSpill, ledger, new SortedSet<int>(validCompleted));
            return true;
        }
    }

    /// <summary>
    /// §12 reopen re-verification: once the Manifest is in, every resumed
    /// completed bit is checked against the spill bytes via the core's
    /// manifest-bound VerifyChunk; failures are invalidated (the sender's
    /// next epoch re-supplies them).
    /// </summary>
    private bool ReverifyResumedChunks(ReceiverSession session, bool drain)
    {
        SortedSet<int>? pending = _backing.PendingReverify;
        Af2LedgerStore? ledger = _backing.Ledger;
        ChunkSpillStore? spill = _backing.Spill;
        if (pending is null || pending.Count == 0) return true;
        if (ledger is null || spill is null)
            throw new IOException("缺少断点文件或日志");
        ReceiverSession.Snapshot snap = session.GetSnapshot();
        if (!snap.MetaConfirmed || snap.ChunkRawSize == 0)
        {
            return false;
        }
        long crs = snap.ChunkRawSize;
        // The ingest lock also serializes camera frames. Check one chunk at
        // a time during capture, and drain only before reporting completion.
        bool valid = true;
        while (pending.Count > 0)
        {
            int i = pending.Min;
            long off = i * crs;
            long len = Math.Clamp((long)snap.TotalRawSize - off, 0, crs);
            byte[]? bytes = spill.ReadRange(off, len);
            pending.Remove(i);
            if (bytes is null || !session.VerifyChunk((uint)i, bytes))
            {
                // resume() already marked this index complete in native state;
                // leaving a missing spill range pending would deadlock because
                // replayed META for an already-done chunk is dropped. Clear the
                // bit now so the next sender epoch can really re-supply it.
                session.InvalidateChunk((uint)i);
                spill.Invalidate(i);
                ledger.Invalidate(i);
                System.Diagnostics.Debug.WriteLine(
                    $"[Af2] resumed chunk {i} missing/corrupt; invalidated for re-supply");
                valid = false;
                break;
            }
            if (!drain) break;
        }
        if (pending.Count == 0)
        {
            _backing.ClearPendingReverify();
        }
        return valid && pending.Count == 0;
    }

    /// <summary>
    /// Per-frame ingest callback (runs under <see cref="QrDecodePool.IngestLock"/>).
    /// Returns true when this symbol completes recovery.
    /// </summary>
    private bool OnDecoded(byte[] payload, int[]? unusedBbox)
    {
        QrDecodePool? pool = _pool;
        ReceiverSession? session = _session;
        if (pool is null || pool.IngestStopped || session is null)
        {
            return false;
        }
        IngestStatus? status = session.Ingest(payload);
        if (status is null)
        {
            return false;
        }
        IngestStatus s = status.Value;
        int epoch = Volatile.Read(ref _sessionEpoch);

        // Bounded-memory ledger: spill the chunk this frame completed to disk
        // and evict it from native memory, so peak native usage stays O(chunk)
        // instead of O(whole object). The serialized ingest thread drains it —
        // no extra synchronization.
        if (s.Relocked)
        {
            WaitPendingSpillCommits();
            // A foreign Transfer owns the session now. Only unbind and close the
            // old transfer's durable checkpoint: its ledger + spill stay on disk
            // as an explicit-restart resume candidate. The explicit bit is the
            // only trigger: the historical `Accepted && ReceivedSymbols == 0`
            // heuristic also matched the first accepted META of a §12-resumed
            // session (counter still 0), destroying the resumed spill.
            DetachResumeBacking();
            // A failed continuous-folder save intentionally leaves the
            // completed receiver armed with _recoveryStarted == 1 so the same
            // completed transfer is not retried every frame. A genuine relock
            // is the point where a NEW transfer takes ownership, so re-arm the
            // recovery gate here for that new transfer. The pre-scan dedup
            // marker must reset too: it keys on the session OBJECT, which the
            // relocked transfer still shares — otherwise the new transfer
            // would never get its descriptor-time duplicate check.
            Interlocked.Exchange(ref _recoveryStarted, 0);
            _preScanCheckedSession = null;
            _awaitingChunkResupply = false;
            _manifestDecoded = false;
        }
        if (s.ManifestReady)
        {
            _manifestDecoded = true;
            _nextReverifyMs = 0;
        }
        bool resumeVerified = true;
        if (_manifestDecoded && (s.Complete || Environment.TickCount64 >= _nextReverifyMs))
        {
            _nextReverifyMs = Environment.TickCount64 + 150;
            try
            {
                resumeVerified = ReverifyResumedChunks(session, s.Complete);
            }
            catch (Exception ex)
            {
                // A ledger/read failure must not leave ingestion running with
                // partially reverified resume bits. Preserve them for restart.
                pool.IngestStopped = true;
                System.Windows.Application.Current?.Dispatcher.BeginInvoke(() =>
                {
                    if (epoch != Volatile.Read(ref _sessionEpoch)) return;
                    IsScanning = false;
                    StatusText = $"断点校验失败，接收已暂停: {ex.Message}。请重试。";
                });
                return false;
            }
        }
        // P2 evaluation (documented decision — spill/commit stay under
        // IngestLock): moving ChunkSpillStore.Write + Af2LedgerStore.Commit to
        // an out-of-lock serial queue was evaluated and REJECTED for this
        // release. The crash-safe序 is spill pwrite+fsync → ledger commit
        // (fsync) → native eviction (ForgetChunk); an async queue would
        // either (a) block the ingest thread until durability anyway —
        // IngestLock still held, zero gain — or (b) delay eviction, changing
        // the bounded-memory invariant and requiring new drain barriers at
        // RecoverAndStage / Relock / StopScanCore / Dispose, i.e. fresh race
        // surface in exactly the teardown paths the P0 guard above protects.
        // A chunk write is one 8 MiB pwrite+fsync (single-digit ms) amortized
        // over a 4-symbol batch; the user-visible symptom (7 Hz UI ticks
        // stalling behind chunk fsync) is eliminated by P1 — RefreshProgress
        // no longer takes IngestLock at all. Revisit with the queue +
        // eviction-deferral design (and full ordering/flush-barrier tests)
        // only if profiling shows ingest-side fsync stalls matter.
        if (s.ChunkReady)
        {
            try
            {
                ReceiverSession.Snapshot snap = session.GetSnapshot();
                if (string.IsNullOrEmpty(snap.TransferIdHex) || snap.ChunkRawSize == 0 ||
                    snap.ChunkRawSize > int.MaxValue || snap.RootFrameBytes.Length == 0)
                {
                    throw new IOException("AF2 snapshot unavailable for completed chunk");
                }
                if (!_backing.TryEnsure(DurableDir, snap.TransferIdHex,
                        (int)snap.ChunkRawSize, snap.RootFrameBytes,
                        out ChunkSpillStore spill, out Af2LedgerStore ledger))
                {
                    System.Diagnostics.Debug.WriteLine(
                        "[af2] chunk drain aborted: backing stopped mid-transfer");
                    return false;
                }
                int idx = session.LastChunkIndex();
                byte[]? bytes = idx >= 0 ? session.TakeChunk((uint)idx) : null;
                if (bytes is null)
                {
                    throw new IOException("Completed AF2 chunk could not be drained");
                }
                EnqueueSpillCommit(new SpillCommitItem(
                    session, pool, epoch, spill, ledger,
                    idx, (int)snap.ChunkRawSize, bytes));
            }
            catch (Exception ex)
            {
                // Continuing would retain every later completed chunk in native
                // memory. Pause on storage, snapshot, or drain failures with the
                // current chunk still resident and surface an actionable error.
                pool.IngestStopped = true;
                System.Diagnostics.Debug.WriteLine($"chunk spill failed: {ex.Message}");
                System.Windows.Application.Current?.Dispatcher.BeginInvoke(() =>
                {
                    // Same epoch/session/pool identity guard as the sibling
                    // completion & reverify callbacks: a straggler drain from
                    // a torn-down session must not overwrite the NEW session's
                    // UI state.
                    if (epoch != Volatile.Read(ref _sessionEpoch) ||
                        !ReferenceEquals(session, _session) ||
                        !ReferenceEquals(pool, _pool))
                    {
                        return;
                    }
                    StatusText = "临时存储写入失败，接收已暂停。请释放磁盘空间后重新开始。";
                    IsScanning = false;
                });
                return false;
            }
        }

        // Completion requires the decoded Manifest: the core may report all
        // chunks done BEFORE the Manifest object is recovered (small transfers
        // racing the manifest interleave; also a §12 resume whose ledger
        // already holds every chunk). Staging without the entry table used to
        // fail the final gate and discard a fully received transfer. Keep
        // ingesting instead — every later frame re-announces Complete=true.
        if (s.Complete && _manifestDecoded && resumeVerified)
        {
            if (Interlocked.Exchange(ref _recoveryStarted, 1) == 0)
            {
                // Only UI state is changed on the dispatcher. Native assembly,
                // hashing and disk I/O run on the thread pool.
                System.Windows.Application.Current?.Dispatcher.BeginInvoke(() =>
                {
                    if (epoch != Volatile.Read(ref _sessionEpoch) ||
                        !ReferenceEquals(session, _session) ||
                        !ReferenceEquals(pool, _pool))
                    {
                        return;
                    }
                    IsComplete = true;
                    // Snapshot BOTH the mode and the saver instance at
                    // completion-detection time: an in-flight transfer keeps
                    // the folder that was active when it completed — changing
                    // the folder mid-recovery only affects the next transfer.
                    AirFerry.Windows.Bundle.ContinuousSaver? saver =
                        ContinuousMode ? _continuousSaver : null;
                    _ = RecoverAndStageAsync(session, pool, epoch, saver);
                });
            }
            return true;
        }
        return false;
    }

    /// <summary>
    /// Assemble + verify + stage the recovered bytes. Mirrors Android's
    /// <c>recoverAndStage</c> step by step.
    /// </summary>
    private async Task RecoverAndStageAsync(
        ReceiverSession session, QrDecodePool pool, int epoch,
        AirFerry.Windows.Bundle.ContinuousSaver? saver)
    {
        Task<RecoveryOutcome> coreTask;
        lock (_lifecycleGate)
        {
            if (epoch != Volatile.Read(ref _sessionEpoch) ||
                !ReferenceEquals(session, _session) ||
                !ReferenceEquals(pool, _pool) ||
                // a recovery may already own the pipeline
                _recoveryCoreTask is not null)
            {
                return;
            }
            coreTask = Task.Run(() => RecoverAndStageCore(session, pool, saver));
            _recoveryCoreTask = coreTask;
        }
        IsRecovering = true;
        RecoveryStageText = "正在组装数据…";

        RecoveryOutcome outcome;
        try
        {
            outcome = await coreTask;
        }
        catch (Exception ex)
        {
            // Includes ordinary StageEntry/CopyRangeToFile IOExceptions,
            // failed retry-manifest writes, final verification and publication.
            // A durable stage is not successful publication. Never consume the
            // only resume pair, nor retry a disk failure on every decoded frame.
            PauseAfterRecoveryFailure(session, pool, epoch, ex.Message);
            return;
        }
        finally
        {
            lock (_lifecycleGate)
            {
                if (ReferenceEquals(_recoveryCoreTask, coreTask))
                {
                    _recoveryCoreTask = null;
                }
            }
        }

        HandleRecoveryOutcome(session, pool, epoch, saver, outcome);
    }

    /// <summary>
    /// Whole canonical stream for recovery: prefer the on-disk chunk spill
    /// (chunks were pwritten + evicted as they completed, so native memory
    /// stayed bounded during reception); fall back to the native in-memory
    /// assemble. Callers hold the ingest lock.
    /// </summary>
    private byte[]? ReadRecoveredStream(ReceiverSession session)
    {
        ChunkSpillStore? spill = _backing.Spill;
        ulong total = session.GetSnapshot().TotalRawSize;
        if (spill is not null && total > 0)
        {
            byte[]? fromFile = spill.ReadAll(total);
            if (fromFile is not null)
            {
                // §13 ⑧⑨ final gate BEFORE staging: entry hashes, UTF-8 text
                // and Content ID recompute over the full stream (Windows
                // holds the whole stream here by design).
                if (!session.VerifyFinalStream(fromFile))
                {
                    throw new InvalidOperationException(
                        "最终校验失败，请对准二维码重新接收");
                }
                // Verification is not publication. Keep the only resumable
                // spill/ledger pair until ContentStore (or the continuous
                // destination) has committed successfully below.
                return fromFile;
            }
        }
        byte[]? assembled = session.Assemble();
        if (assembled is not null && assembled.Length > 0 &&
            !session.VerifyFinalStream(assembled))
        {
            throw new InvalidOperationException("最终校验失败，请对准二维码重新接收");
        }
        return assembled;
    }

    private RecoveryOutcome RecoverAndStageCore(
        ReceiverSession session, QrDecodePool pool,
        AirFerry.Windows.Bundle.ContinuousSaver? saver)
    {
        pool.IngestStopped = true;
        // Quiesce barrier: acquiring the ingest lock once waits out any flush
        // that passed the IngestStopped check before the flag was set; every
        // later flush sees the flag under the lock and no-ops. After this
        // point no ingest can race the native calls below, so the verify loop
        // does NOT need to hold IngestLock across its whole disk walk — the UI
        // thread takes that lock at ~7 Hz for progress refreshes and would
        // otherwise freeze for the entire spill read+hash pass (seconds to
        // tens of seconds on GB transfers). Per-call native safety is provided
        // by ReceiverSession's own gate.
        pool.RunExclusive(() => true);

        // Fast path for the normal bounded-memory receiver: completed chunks
        // already live in the sparse spill file, so verify and stage directly
        // from disk instead of ReadAll(total) + per-entry byte[] slicing.
        // The old extra `spill.Length() >= TotalRawSize` gate was dropped:
        // length only proves the HIGHEST chunk was written (holes read as
        // zeros); per-chunk completeness is decided inside the verify loop,
        // which repairs holes from the still-native chunks.
        WaitPendingSpillCommits();
        ReceiverSession.Snapshot spillSnapshot = pool.RunExclusive(() => session.GetSnapshot());
        ChunkSpillStore? spill = _backing.Spill;
        if (spill is not null && spillSnapshot.TotalRawSize > 0 &&
            spillSnapshot.ChunkCount > 0)
        {
            return RecoverAndStageFromSpill(session, pool, saver, spill, spillSnapshot);
        }

        // Take one coherent native snapshot under the ingest lock. No metadata
        // getter is allowed to outlive or race disposal of the native handle.
        AssembledPayload? payload = pool.RunExclusive<AssembledPayload?>(() =>
        {
            byte[]? bytes = ReadRecoveredStream(session);
            return bytes is null || bytes.Length == 0
                ? null
                : new AssembledPayload(
                    bytes,
                    session.Crc32(),
                    session.Crc32Known(),
                    session.FileName(),
                    session.FileSize());
        });
        if (payload is null)
        {
            return RecoveryOutcome.None();
        }

        // AF2: classify from the Manifest entry table (kind 2 = UTF8_TEXT,
        // multiple non-directory entries = bundle, else single file).
        IReadOnlyList<ReceiverSession.ManifestEntryDto> entries = Array.Empty<ReceiverSession.ManifestEntryDto>();
        try
        {
            entries = pool.RunExclusive(() => session.GetSnapshot().Entries)
                .Where(e => e.Kind != 3).ToList();
        }
        catch (ObjectDisposedException)
        {
            // Session torn down mid-recovery; nothing to stage.
            return RecoveryOutcome.None();
        }

        ulong receivedCrc = Crc32.Compute(payload.Bytes);
        ClassifiedPayload classified = ClassifyAf2Recovered(
            payload.Bytes, entries, payload.DisplayName);
        string recoveryKey = StableRecoveryKey(spillSnapshot, _backing.Ledger);
        RecoveryOutcome outcome = saver is not null
            ? RecoveryOutcome.Continuous(TrySaveContinuous(saver, classified))
            : RecoveryOutcome.Single(StageClassified(
                classified, payload.ExpectedCrc, payload.CrcKnown, receivedCrc,
                recoveryKey));
        if (outcome.ContinuousReport is not { Status: ContinuousSaveStatus.Failed })
        {
            session.DiscardEquations();
            _backing.ConsumeDurablePair();
        }
        return outcome;
    }

    /// <summary>
    /// Bounded-memory completion path. The spill is walked one chunk at a time
    /// through the shared incremental §13 verifier, then each Manifest entry is
    /// copied to a task-owned file and either moved into ContentStore or streamed
    /// to the continuous destination. Peak managed memory is O(chunk size).
    /// </summary>
    private RecoveryOutcome RecoverAndStageFromSpill(
        ReceiverSession session,
        QrDecodePool pool,
        AirFerry.Windows.Bundle.ContinuousSaver? saver,
        ChunkSpillStore spill,
        ReceiverSession.Snapshot snapshot)
    {
        string recoveryKey = StableRecoveryKey(snapshot, _backing.Ledger);
        string StableEntryId(int ordinal) => $"af2-{recoveryKey}-{ordinal}";
        var badChunks = new List<uint>();
        // No RunExclusive around the loop: the quiesce barrier in
        // RecoverAndStageCore guarantees no further ingest, and every native
        // call below takes ReceiverSession's internal gate per call. Holding
        // IngestLock across the chunk-by-chunk spill reads froze the UI
        // progress refresh for the whole pass.
        bool verified;
        {
            if (!session.FinalVerifyBegin()) { verified = false; }
            else
            {
                long chunkRawSize = Math.Max(1L, snapshot.ChunkRawSize);
                bool finalVerifyUsable = true;
                for (uint i = 0; i < snapshot.ChunkCount; i++)
                {
                    long offset = checked((long)i * chunkRawSize);
                    long length = Math.Min(
                        chunkRawSize,
                        Math.Max(0L, checked((long)snapshot.TotalRawSize - offset)));
                    // Only trust ranges the spill is KNOWN to hold: the sparse file
                    // would happily hand back zeros for a hole. A chunk whose spill
                    // write once failed is still native-resident (eviction only
                    // happens after a successful write) — repair it into the spill
                    // so the staging pass below never slices holes.
                    byte[]? bytes = spill.HasChunk((int)i)
                        ? spill.ReadRange(offset, length)
                        : null;
                    if (bytes is null)
                    {
                        bytes = session.AssembleChunk(i);
                        if (bytes is null)
                        {
                            // Unjournaled pre-crash spill data (written durably,
                            // never committed to the ledger): last-resort read.
                            // The §11 hash gate below still validates the bytes.
                            bytes = spill.ReadRange(offset, length);
                        }
                        else
                        {
                            spill.Write((int)i, (int)chunkRawSize, bytes);
                        }
                    }
                    if (bytes is null)
                    {
                        // Missing spill bytes are the same repairable condition
                        // as a chunk-hash mismatch.  Throwing here used to run
                        // ResetReceiverAfterRecoveryFailure(), discarding every
                        // other verified chunk and forcing a full re-receive.
                        // Clear this one completion bit in both ledgers so the
                        // sender's next epoch can supply it again.
                        session.InvalidateChunk(i);
                        spill.Invalidate((int)i);
                        _backing.Ledger?.Invalidate((int)i);
                        badChunks.Add(i);
                        finalVerifyUsable = false;
                        continue;
                    }
                    if (!session.VerifyChunk(i, bytes))
                    {
                        // Local corruption in ONE chunk must not cost the whole
                        // transfer: invalidate just this chunk and keep every other
                        // verified chunk plus the spill/ledger. The sender's next
                        // epoch re-supplies exactly this chunk; failing here would
                        // reset the receiver and force a complete re-receive.
                        session.InvalidateChunk(i);
                        spill.Invalidate((int)i);
                        // Keep the crash-resume journal in lockstep with native
                        // completion state. Otherwise an app exit before re-supply
                        // would resurrect this corrupt spill chunk as completed.
                        _backing.Ledger?.Invalidate((int)i);
                        badChunks.Add(i);
                        // FinalVerifyFeed consumes a contiguous canonical stream.
                        // After skipping one corrupt chunk, feeding later chunks
                        // would advance the verifier with the wrong logical bytes
                        // and can transform a local spill fault into a false final
                        // verification failure that resets the whole transfer.
                        finalVerifyUsable = false;
                        continue;
                    }
                    if (finalVerifyUsable && !session.FinalVerifyFeed(bytes))
                    {
                        verified = false;
                        goto done;
                    }
                }
                verified = badChunks.Count == 0 && session.FinalVerifyFinish();
            }
        }
    done:;
        if (badChunks.Count > 0)
        {
            // Re-arm the decode pipeline: the transfer re-completes once the
            // re-supplied chunks arrive and staging retries from the spill.
            pool.IngestStopped = false;
            Interlocked.Exchange(ref _recoveryStarted, 0);
            _awaitingChunkResupply = true;
            return RecoveryOutcome.None();
        }
        if (!verified)
        {
            throw new InvalidOperationException("最终校验失败，请对准二维码重新接收");
        }

        IReadOnlyList<ReceiverSession.ManifestEntryDto> entries = snapshot.Entries
            .Where(e => e.Kind != 3)
            .ToList();
        string stageDir = PendingRecoveryStore.CreateStageDirectory();
        bool preserveCompletedStage = false;

        BundleFile StageEntry(ReceiverSession.ManifestEntryDto e, int ordinal)
        {
            if (e.Offset > snapshot.TotalRawSize ||
                e.Size > snapshot.TotalRawSize - e.Offset ||
                e.Offset > long.MaxValue || e.Size > long.MaxValue)
            {
                throw new InvalidDataException("Manifest entry range out of bounds");
            }
            string temp = Path.Combine(stageDir, $"{ordinal:D6}.partial");
            if (!spill.CopyRangeToFile((long)e.Offset, (long)e.Size, temp, out string? shaHex))
            {
                throw new IOException($"无法从恢复缓存写出文件: {e.SavePath}");
            }
            string name = string.IsNullOrEmpty(e.SavePath) ? e.Path : e.SavePath;
            return new BundleFile(name, temp, (long)e.Size, sha256Hex: shaHex ?? string.Empty);
        }

        try
        {
            if (entries.Count == 0)
            {
                // Defensive parity with the whole-stream path: a directory-only
                // manifest carries no bytes; degrade to one empty file entry
                // instead of failing recovery and resetting the receiver.
                // (Unreachable via the TotalRawSize > 0 gate — kept for safety.)
                string fallbackName = string.IsNullOrWhiteSpace(session.FileName())
                    ? "接收内容" : session.FileName();
                entries = new List<ReceiverSession.ManifestEntryDto>
                {
                    new(1, fallbackName, fallbackName, 0, 0),
                };
            }

            // Keep the text preview feature bounded: only the UI-sized entry
            // is materialized. Oversized UTF8_TEXT is stored as an ordinary file.
            if (entries.Count == 1 && entries[0].Kind == 2 &&
                entries[0].Size <= int.MaxValue &&
                FileNameUtil.FitsTextUi((long)entries[0].Size))
            {
                byte[]? bytes = spill.ReadRange((long)entries[0].Offset, (long)entries[0].Size);
                if (bytes is not null && FileNameUtil.DecodeUtf8Strict(bytes) is { } text)
                {
                    string name = string.IsNullOrEmpty(entries[0].SavePath)
                        ? entries[0].Path
                        : entries[0].SavePath;
                    RecoveryOutcome outcome;
                    if (saver is not null)
                    {
                        outcome = RecoveryOutcome.Continuous(GuardedContinuousSave(
                            saver, name, () => saver.SaveText(name, text)));
                    }
                    else
                    {
                        string finalName = string.IsNullOrEmpty(name)
                            ? "文字消息.txt"
                            : (name.Contains('.') ? name : name + ".txt");
                        BundleFile stagedText = StageEntry(entries[0], 0);
                        var request = new ContentStore.PutFileRequest(
                            finalName, stagedText.StoredPath!,
                            CrcHex: Crc32.Compute(bytes).ToString("x"),
                            CrcUnknown: false, Kind: "text",
                            ExpectedSize: stagedText.Size,
                            StableEntryId: StableEntryId(0));
                        try
                        {
                            PendingRecoveryStore.Persist(stageDir, [request]);
                            preserveCompletedStage = true;
                        }
                        catch (Exception ex)
                        {
                            throw new RecoveryPublicationException(
                                $"无法持久化接收文件的待提交标记: {stageDir}",
                                durableStage: false, innerException: ex);
                        }
                        ContentStore.PutResult put;
                        try
                        {
                            put = ContentStore.PutFileBatch([request]).Single();
                        }
                        catch (Exception ex)
                        {
                            throw new RecoveryPublicationException(
                                $"接收历史提交失败；文字已保留在 {stageDir}: {ex.Message}",
                                durableStage: true, innerException: ex);
                        }
                        preserveCompletedStage = false;
                        outcome = RecoveryOutcome.Single(new RecoveryResult(
                            SingleFilePath: put.Path,
                            SingleFileSize: (ulong)stagedText.Size,
                            ExpectedCrc32: 0,
                            Crc32Known: false,
                            ReceivedCrc32: 0,
                            Bundle: null,
                            BundleDir: null,
                            Text: text,
                            DisplayName: finalName));
                    }
                    ConsumeSpillAfterSuccessfulStage(outcome.ContinuousReport);
                    return outcome;
                }
            }

            if (entries.Count == 1)
            {
                BundleFile file = StageEntry(entries[0], 0);
                RecoveryOutcome outcome;
                if (saver is not null)
                {
                    outcome = RecoveryOutcome.Continuous(GuardedContinuousSave(
                        saver, file.Name, () => saver.SaveSingle(file)));
                }
                else
                {
                    ContentStore.PutResult put;
                    var request = new ContentStore.PutFileRequest(
                        file.Name, file.StoredPath!,
                        CrcHex: "unknown", CrcUnknown: true, Kind: "file",
                        ExpectedSize: file.Size,
                        StableEntryId: StableEntryId(0),
                        ExpectedSha256Hex: string.IsNullOrEmpty(file.Sha256Hex) ? null : file.Sha256Hex);
                    try
                    {
                        PendingRecoveryStore.Persist(stageDir, [request]);
                        preserveCompletedStage = true;
                    }
                    catch (Exception ex)
                    {
                        throw new RecoveryPublicationException(
                            $"无法持久化接收文件的待提交标记: {stageDir}",
                            durableStage: false, innerException: ex);
                    }
                    try
                    {
                        put = ContentStore.PutFileBatch([request]).Single();
                    }
                    catch (Exception ex)
                    {
                        throw new RecoveryPublicationException(
                            $"接收历史提交失败；文件已保留在 {stageDir}: {ex.Message}",
                            durableStage: true, innerException: ex);
                    }
                    preserveCompletedStage = false;
                    outcome = RecoveryOutcome.Single(new RecoveryResult(
                        SingleFilePath: put.Path,
                        SingleFileSize: (ulong)file.Size,
                        ExpectedCrc32: 0,
                        Crc32Known: false,
                        ReceivedCrc32: 0,
                        Bundle: null,
                        BundleDir: null,
                        DisplayName: file.Name));
                }
                ConsumeSpillAfterSuccessfulStage(outcome.ContinuousReport);
                return outcome;
            }

            var staged = entries.Select(StageEntry).ToList();
            if (saver is not null)
            {
                RecoveryOutcome outcome = RecoveryOutcome.Continuous(GuardedContinuousSave(
                    saver, session.FileName(), () => saver.SaveBundle(staged, null)));
                ConsumeSpillAfterSuccessfulStage(outcome.ContinuousReport);
                return outcome;
            }

            // A crash after the one index commit but before ledger deletion
            // retries this transfer on the next launch. Transfer-derived IDs
            // make that retry return the committed entries instead of adding
            // a duplicate bundle.
            string bundleId = $"af2-{recoveryKey}";
            string bundleTitle = $"发送_{DateTime.Now:MMdd_HHmmss}";
            // One index write for the whole bundle: a mid-bundle disk failure
            // must not leave a truncated bundle committed to history.
            List<BundleFile> stored;
            List<ContentStore.PutFileRequest> requests = staged
                .Select((f, index) => new ContentStore.PutFileRequest(
                    DisplayName: f.Name,
                    FilePath: f.StoredPath!,
                    CrcHex: "unknown",
                    CrcUnknown: true,
                    Kind: "file",
                    BundleId: bundleId,
                    BundleTitle: bundleTitle,
                    ExpectedSize: f.Size,
                    StableEntryId: StableEntryId(index)))
                .ToList();
            try
            {
                PendingRecoveryStore.Persist(stageDir, requests);
                preserveCompletedStage = true;
            }
            catch (Exception ex)
            {
                throw new RecoveryPublicationException(
                    $"无法持久化接收文件的待提交标记: {stageDir}",
                    durableStage: false, innerException: ex);
            }
            try
            {
                stored = ContentStore.PutFileBatch(requests)
                    .Select(put => new BundleFile(
                        put.Entry.Name, put.Path, put.Entry.Size))
                    .ToList();
            }
            catch (Exception ex)
            {
                throw new RecoveryPublicationException(
                    $"接收历史提交失败；完整文件已保留在 {stageDir}: {ex.Message}",
                    durableStage: true, innerException: ex);
            }
            preserveCompletedStage = false;
            ConsumeSpillAfterSuccessfulStage();
            return RecoveryOutcome.Single(new RecoveryResult(
                SingleFilePath: null,
                SingleFileSize: null,
                ExpectedCrc32: 0,
                Crc32Known: false,
                ReceivedCrc32: 0,
                Bundle: stored,
                BundleDir: null,
                DisplayName: session.FileName()));
        }
        finally
        {
            try
            {
                if (!preserveCompletedStage && Directory.Exists(stageDir))
                    Directory.Delete(stageDir, recursive: true);
            }
            catch { /* ContentStore/continuous save already owns successful copies. */ }
        }

        void ConsumeSpillAfterSuccessfulStage(ContinuousSaveReport? report = null)
        {
            if (report is { Status: ContinuousSaveStatus.Failed })
            {
                // A FAILED folder save must not consume the §12 material: the
                // transfer was fully received and the spill/ledger are its only
                // recoverable copy (an app restart resumes from them, and the
                // receiver stays armed until the next transfer relocks).
                return;
            }
            session.DiscardEquations();
            _backing.ConsumeSuccessful(spill);
        }
    }

    /// <summary>
    /// Classify an assembled AF2 Canonical Content Stream using the Manifest
    /// entry table — no wire-magic sniffing. Slicing is bounds-checked; an
    /// out-of-range entry falls back to empty bytes for that member rather
    /// than throwing.
    /// </summary>
    private static ClassifiedPayload ClassifyAf2Recovered(
        byte[] stream,
        IReadOnlyList<ReceiverSession.ManifestEntryDto> entries,
        string displayName)
    {
        static byte[] Slice(byte[] s, ReceiverSession.ManifestEntryDto e)
        {
            long off = (long)e.Offset;
            long len = (long)e.Size;
            if (off < 0 || len < 0 || off + len > s.LongLength)
            {
                return Array.Empty<byte>();
            }
            byte[] outBuf = new byte[len];
            Array.Copy(s, off, outBuf, 0, len);
            return outBuf;
        }

        // Single UTF8_TEXT entry → the text UI (or a .txt file when oversized
        // / invalid UTF-8).
        if (entries.Count == 1 && entries[0].Kind == 2)
        {
            byte[] bytes = Slice(stream, entries[0]);
            string name = string.IsNullOrEmpty(entries[0].Path)
                ? "文字消息.txt"
                : entries[0].Path;
            return FileNameUtil.DecodeUtf8Strict(bytes) is { } text
                ? new ClassifiedPayload(RecoveredKind.EtText, name, (ulong)bytes.LongLength, bytes, text, null)
                : new ClassifiedPayload(RecoveredKind.SingleFile, name, (ulong)bytes.LongLength, bytes, null, null);
        }

        // Multiple entries → bundle, one member per entry.
        if (entries.Count > 1)
        {
            var files = entries
                .Select(e => new BundleFile(
                    string.IsNullOrEmpty(e.SavePath) ? e.Path : e.SavePath,
                    Slice(stream, e)))
                .ToList();
            return new ClassifiedPayload(
                RecoveredKind.Bundle, displayName, (ulong)stream.LongLength, stream, null, files);
        }

        // Single file entry (or an empty-entry defensive fallback).
        if (entries.Count == 1)
        {
            byte[] bytes = Slice(stream, entries[0]);
            string savedName = string.IsNullOrEmpty(entries[0].SavePath)
                ? entries[0].Path
                : entries[0].SavePath;
            string name = string.IsNullOrEmpty(savedName)
                ? (string.IsNullOrEmpty(displayName) ? "received_file" : displayName)
                : savedName;
            if (FileNameUtil.IsTextLikeName(name) && FileNameUtil.FitsTextUi(bytes.LongLength))
            {
                return FileNameUtil.DecodeUtf8Strict(bytes) is { } text
                    ? new ClassifiedPayload(RecoveredKind.TextLikeFile, name, (ulong)bytes.LongLength, bytes, text, null)
                    : new ClassifiedPayload(RecoveredKind.SingleFile, name, (ulong)bytes.LongLength, bytes, null, null);
            }
            return new ClassifiedPayload(RecoveredKind.SingleFile, name, (ulong)bytes.LongLength, bytes, null, null);
        }

        // No manifest entries (defensive): treat the whole stream as one file.
        return new ClassifiedPayload(
            RecoveredKind.SingleFile, displayName, (ulong)stream.LongLength, stream, null, null);
    }

    private enum RecoveredKind { EtText, Bundle, TextLikeFile, SingleFile }

    private sealed record ClassifiedPayload(
        RecoveredKind Kind,
        string DisplayName,
        ulong OriginalSize,
        byte[] Bytes,
        string? Text,
        IReadOnlyList<BundleFile>? BundleFiles);

    /// <summary>Recovery pipeline outcome: a staged store result, or a
    /// continuous-folder save report, or neither (nothing stageable).</summary>
    private sealed record RecoveryOutcome(RecoveryResult? Result, ContinuousSaveReport? ContinuousReport)
    {
        public static RecoveryOutcome None() => new(null, null);
        public static RecoveryOutcome Single(RecoveryResult result) => new(result, null);
        public static RecoveryOutcome Continuous(ContinuousSaveReport report) => new(null, report);
    }

    /// <summary>
    /// Distinguishes a publication failure whose staged files already have a
    /// durable retry owner from one that must keep the native spill/ledger.
    /// </summary>
    private sealed class RecoveryPublicationException : IOException
    {
        public RecoveryPublicationException(
            string message, bool durableStage, Exception innerException)
            : base(message, innerException)
        {
            DurableStage = durableStage;
        }

        public bool DurableStage { get; }
    }

    /// <summary>Stage a classified payload into the ContentStore (single-receive mode).</summary>
    private RecoveryResult StageClassified(
        ClassifiedPayload c, ulong expectedCrc, bool crcKnown, ulong receivedCrc,
        string recoveryKey)
    {
        return c.Kind switch
        {
            RecoveredKind.EtText =>
                StageText(c.Text!, c.DisplayName, expectedCrc, crcKnown, receivedCrc,
                    recoveryKey),
            RecoveredKind.Bundle =>
                StageBundle(c.BundleFiles!, expectedCrc, crcKnown, receivedCrc, recoveryKey)
                ?? StageSingleFile(c.Bytes, c.DisplayName, c.OriginalSize,
                    expectedCrc, crcKnown, receivedCrc, recoveryKey),
            RecoveredKind.TextLikeFile =>
                StageTextLikeFile(c.Bytes, c.DisplayName, c.OriginalSize,
                    expectedCrc, crcKnown, receivedCrc, c.Text!, recoveryKey),
            _ => StageSingleFile(c.Bytes, c.DisplayName, c.OriginalSize,
                expectedCrc, crcKnown, receivedCrc, recoveryKey),
        };
    }

    /// <summary>
    /// Wrap one bounded-memory continuous save so a disk failure becomes a
    /// Failed report (same contract as <see cref="TrySaveContinuous"/>) instead
    /// of an exception that resets the whole receiver.
    /// </summary>
    private ContinuousSaveReport GuardedContinuousSave(
        AirFerry.Windows.Bundle.ContinuousSaver saver,
        string displayName,
        Func<ContinuousSaveReport> save)
    {
        try
        {
            return save();
        }
        catch (Exception ex)
        {
            return ContinuousSaveReport.Failed(displayName, ex.Message);
        }
    }

    /// <summary>
    /// Save a classified payload into the continuous folder snapshot taken at
    /// completion time. Disk failures become Failed reports — the pipeline
    /// keeps scanning either way.
    /// </summary>
    private ContinuousSaveReport TrySaveContinuous(
        AirFerry.Windows.Bundle.ContinuousSaver saver, ClassifiedPayload c)
    {
        try
        {
            return c.Kind switch
            {
                RecoveredKind.EtText => saver.SaveText(c.DisplayName, c.Text!),
                RecoveredKind.Bundle => saver.SaveBundle(c.BundleFiles!, null),
                // Text-like files are real files first: save the original
                // bytes, not a text re-encode.
                _ => saver.SaveSingle(c.DisplayName, c.Bytes),
            };
        }
        catch (Exception ex)
        {
            return ContinuousSaveReport.Failed(c.DisplayName, ex.Message);
        }
    }

    /// <summary>Swap in a fresh receiver (re-arm for the next transfer).</summary>
    private void SwapReceiverForNextSegment(ReceiverSession session, QrDecodePool pool)
    {
        lock (_lifecycleGate)
        {
            if (!ReferenceEquals(session, _session) || !ReferenceEquals(pool, _pool))
                return;
            pool.RunExclusive<bool>(() =>
            {
                session.Destroy();
                DetachResumeBacking();
                _session = new ReceiverSession();
                _manifestDecoded = false;
                Interlocked.Exchange(ref _recoveryStarted, 0);
                pool.IngestStopped = false;
                return true;
            });
        }
    }

    /// <summary>
    /// The stable identity of the session's transfer: Content ID or Transfer ID
    /// from the AF2 Root / Manifest snapshot when confirmed, falling back to
    /// the session id. Callers must hold the ingest lock.
    /// </summary>
    private static string TransferIdentityOf(ReceiverSession session)
    {
        var snap = session.GetSnapshot();
        if (snap.MetaConfirmed)
        {
            if (!string.IsNullOrEmpty(snap.ContentIdHex)) return snap.ContentIdHex;
            if (!string.IsNullOrEmpty(snap.TransferIdHex)) return snap.TransferIdHex;
        }
        return session.SessionIdHex();
    }

    /// <summary>Deterministic namespace for crash-idempotent AF2 history IDs.</summary>
    private static string StableRecoveryKey(
        ReceiverSession.Snapshot snapshot, Af2LedgerStore? ledger)
    {
        if (ledger is not null &&
            string.Equals(ledger.TransferIdHex, snapshot.TransferIdHex,
                StringComparison.Ordinal) &&
            !string.IsNullOrWhiteSpace(ledger.RecoveryId))
        {
            return ledger.RecoveryId;
        }
        string key = !string.IsNullOrWhiteSpace(snapshot.TransferIdHex)
            ? snapshot.TransferIdHex
            : snapshot.ContentIdHex;
        if (string.IsNullOrWhiteSpace(key))
            throw new InvalidDataException("恢复快照缺少 AF2 传输标识");
        return key;
    }

    /// <summary>
    /// Transfer identity facts for the pre-scan duplicate check / identity recording:
    /// identity (session/content/transfer id), name, decompressed size.
    /// ReceiverSession serializes its own native access, so callers do NOT
    /// need the ingest lock.
    /// </summary>
    private static AirFerry.Windows.Bundle.TransferProbe TransferProbeOf(
        ReceiverSession session)
    {
        var snap = session.GetSnapshot();
        return new AirFerry.Windows.Bundle.TransferProbe(
            TransferIdentityOf(session),
            session.FileName(),
            (long)snap.TotalRawSize,
            null,
            null);
    }

    /// <summary>
    /// Continuous mode: the descriptor just confirmed a transfer that was
    /// already saved (and whose folder copy is still intact) — skip receiving
    /// it entirely, record the skip and re-arm for the next file.
    /// Runs on the dispatcher thread (dispatched from the A2 background dedup
    /// check).
    /// </summary>
    private void SkipDuplicatedTransferAtDescriptor(
        ReceiverSession session, QrDecodePool pool, string identity)
    {
        bool segmented = session.IsSegmented();
        string name = session.FileName();
        name = string.IsNullOrEmpty(name) ? "未命名文件" : name;
        // A5: the identity + segmented facts used to be dead variables —
        // record them so a skip can actually be traced after the fact.
        System.Diagnostics.Debug.WriteLine(
            $"[dedup] pre-scan skip: identity={identity} name={name} " +
            $"segmented={segmented}");
        ContinuousSkippedCount++;
        ContinuousItems.Insert(0, new ContinuousReceivedItem(
            DateTime.Now.ToString("HH:mm:ss"),
            name,
            string.Empty,
            ContinuousItemStatus.Skipped));
        while (ContinuousItems.Count > 50)
        {
            ContinuousItems.RemoveAt(ContinuousItems.Count - 1);
        }
        StatusText = $"重复，已跳过: {name}（秒判，无需扫描）";
        FileSummaryText = "等待下一份文件…";
        Progress = 0;
        SwapReceiverForNextSegment(session, pool);
    }

    /// <summary>
    /// Shared tail of the recovery entry point (normal completion): publish
    /// the outcome, remember the transfer identity for pre-scan dedup, then
    /// re-arm for the next transfer
    /// (continuous) or hand the result to the view (single mode). Runs on the
    /// dispatcher thread.
    /// </summary>
    private void HandleRecoveryOutcome(
        ReceiverSession session, QrDecodePool pool, int epoch,
        AirFerry.Windows.Bundle.ContinuousSaver? saver, RecoveryOutcome outcome)
    {
        if (epoch != Volatile.Read(ref _sessionEpoch))
        {
            return;
        }

        IsRecovering = false;
        RecoveryStageText = string.Empty;
        if (outcome.Result is null && outcome.ContinuousReport is null)
        {
            IsComplete = false;
            if (_awaitingChunkResupply)
            {
                _awaitingChunkResupply = false;
                StatusText = "个别数据块校验失败，等待发送端重供…";
                return;
            }
            PauseAfterRecoveryFailure(session, pool, epoch, "组装失败");
            return;
        }
        if (saver is not null && outcome.ContinuousReport is not null)
        {
            if (outcome.ContinuousReport.Status != ContinuousSaveStatus.Failed)
            {
                // Remember the transfer identity so a replay of this transfer
                // is skipped at its descriptor next time (pre-scan dedup).
                // P1: no IngestLock needed — ReceiverSession gates its own
                // native access; the dispatcher must not queue behind a chunk
                // spill.
                saver.MarkTransfer(
                    TransferProbeOf(session),
                    outcome.ContinuousReport);
                // Continuous mode: record the folder save, re-arm a fresh receiver
                // and keep scanning — no navigation, no teardown.
                RecordContinuousOutcome(saver, outcome.ContinuousReport);
                ContinueNextTransfer(session, pool, epoch);
                return;
            }
            RecordContinuousOutcome(saver, outcome.ContinuousReport);
            PauseAfterRecoveryFailure(session, pool, epoch,
                outcome.ContinuousReport.Error ?? "持续接收保存失败");
            return;
        }
        StatusText = "接收完成";
        TransferCompleted?.Invoke(outcome.Result!);
    }

    private void PauseAfterRecoveryFailure(
        ReceiverSession session, QrDecodePool pool, int epoch, string error)
    {
        lock (_lifecycleGate)
        {
            if (epoch != Volatile.Read(ref _sessionEpoch) ||
                !ReferenceEquals(session, _session) ||
                !ReferenceEquals(pool, _pool))
                return;
            pool.IngestStopped = true;
            _recoveryPausedAfterFailure = true;
            IsComplete = false;
            IsRecovering = false;
            IsScanning = false;
            RecoveryStageText = string.Empty;
            StatusText = $"恢复失败: {error}。断点已保留，请排除故障后重试。";
        }
    }

    /// <summary>
    /// Unbind without abandoning durable work (relock / receiver swap /
    /// explicit restart): the spill handle is closed but its bytes and the
    /// journal stay on disk as a §12 resume candidate, and any stop latch
    /// from a previous session is cleared for the fresh one.
    /// </summary>
    private void DetachResumeBacking()
    {
        ResumeBacking.DetachedPair pair = _backing.DetachAll();
        pair.Spill?.ClosePreservingBacking();
        _backing.Rearm();
    }

    /// <summary>
    /// Update the continuous counters/feed/status (dispatcher thread). The
    /// counters and feed describe the **currently selected** folder: when the
    /// folder was switched mid-transfer (the save went to the snapshot saver's
    /// older folder), only the status line reports it.
    /// </summary>
    private void RecordContinuousOutcome(
        AirFerry.Windows.Bundle.ContinuousSaver saver, ContinuousSaveReport report)
    {
        switch (report.Status)
        {
            case ContinuousSaveStatus.SkippedDuplicate:
                StatusText = ReferenceEquals(saver, _continuousSaver)
                    ? $"重复，已跳过: {report.DisplayName}"
                    : $"重复，已跳过: {report.DisplayName}（{saver.TargetDir}）";
                break;
            case ContinuousSaveStatus.Failed:
                StatusText = $"保存失败: {report.Error}（继续接收中）";
                break;
            default:
                StatusText = ReferenceEquals(saver, _continuousSaver)
                    ? $"已保存: {report.DisplayName}"
                    : $"已保存: {report.DisplayName}（{saver.TargetDir}）";
                break;
        }
        if (!ReferenceEquals(saver, _continuousSaver))
        {
            return;
        }
        ContinuousItemStatus status;
        string? error = null;
        switch (report.Status)
        {
            case ContinuousSaveStatus.SkippedDuplicate:
                ContinuousSkippedCount++;
                status = ContinuousItemStatus.Skipped;
                break;
            case ContinuousSaveStatus.Failed:
                status = ContinuousItemStatus.Failed;
                error = report.Error;
                break;
            default:
                ContinuousSavedCount++;
                status = ContinuousItemStatus.Saved;
                break;
        }
        ContinuousItems.Insert(0, new ContinuousReceivedItem(
            DateTime.Now.ToString("HH:mm:ss"),
            report.DisplayName,
            report.SizeBytes > 0 ? FormatBytes((ulong)report.SizeBytes) : string.Empty,
            status,
            error));
        while (ContinuousItems.Count > 50)
        {
            ContinuousItems.RemoveAt(ContinuousItems.Count - 1);
        }
    }

    /// <summary>
    /// Continuous mode's "receive the next file" step: re-arm a fresh receiver
    /// (the producer thread, decode pool and capture device keep running) and
    /// reset the per-transfer UI so the next descriptor starts from zero.
    /// </summary>
    private void ContinueNextTransfer(ReceiverSession session, QrDecodePool pool, int epoch)
    {
        ResetScanProgressUi();
        SwapReceiverForNextSegment(session, pool);
    }

    /// <summary>Reset the scan progress UI without touching the receiver.</summary>
    private void ResetScanProgressUi()
    {
        IsComplete = false;
        Progress = 0;
        ReceivedSymbolsText = "0";
        TotalSymbolsText = "0";
        FileSummaryText = "等待下一份文件…";
        _rateSamples.Clear();
        _transferStartTimestamp = 0;
        _decodePerSecond = 0;
        _recentWireBytesPerSecond = 0;
    }

    /// <summary>
    /// Publish in-memory recovery bytes through task-owned files. If the one
    /// ContentStore index commit fails, PutFileBatch retains those sources and
    /// this method deliberately leaves the unique directory in place instead
    /// of letting the only recovered copy die with the managed byte arrays.
    /// </summary>
    private static IReadOnlyList<ContentStore.PutResult> PublishRecoveredBytes(
        IReadOnlyList<ContentStore.PutBytesRequest> requests)
    {
        if (requests.Count == 0) return [];
        string stageDir = PendingRecoveryStore.CreateStageDirectory();
        var sources = new List<string>(requests.Count);
        bool preserveCompletedStage = false;
        try
        {
            for (int i = 0; i < requests.Count; i++)
            {
                string source = Path.Combine(stageDir, $"{i:D6}.partial");
                using (var stream = new FileStream(
                           source, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                           1024 * 1024, FileOptions.WriteThrough))
                {
                    stream.Write(requests[i].Bytes);
                    stream.Flush(flushToDisk: true);
                }
                sources.Add(source);
            }

            List<ContentStore.PutFileRequest> fileRequests = requests
                .Select((request, i) => new ContentStore.PutFileRequest(
                    request.DisplayName,
                    sources[i],
                    request.CrcHex,
                    request.CrcUnknown,
                    request.Kind,
                    request.BundleId,
                    request.BundleTitle,
                    request.Bytes.LongLength,
                    request.StableEntryId))
                .ToList();
            try
            {
                PendingRecoveryStore.Persist(stageDir, fileRequests);
                preserveCompletedStage = true;
            }
            catch (Exception ex)
            {
                throw new RecoveryPublicationException(
                    $"无法持久化接收文件的待提交标记: {stageDir}",
                    durableStage: false, innerException: ex);
            }
            try
            {
                IReadOnlyList<ContentStore.PutResult> published =
                    ContentStore.PutFileBatch(fileRequests);
                preserveCompletedStage = false;
                return published;
            }
            catch (Exception ex)
            {
                throw new RecoveryPublicationException(
                    $"接收历史提交失败；完整数据已保留在 {stageDir}: {ex.Message}",
                    durableStage: true, innerException: ex);
            }
        }
        finally
        {
            if (!preserveCompletedStage)
            {
                try
                {
                    if (Directory.Exists(stageDir)) Directory.Delete(stageDir, recursive: true);
                }
                catch { /* Published blobs own successful copies. */ }
            }
        }
    }

    private RecoveryResult StageSingleFile(byte[] bytes, string displayName,
        ulong originalSize, ulong expectedCrc, bool crcKnown, ulong receivedCrc,
        string recoveryKey)
    {
        string finalName = string.IsNullOrEmpty(displayName) ? "received_file" : displayName;
        string crcHex = crcKnown ? expectedCrc.ToString("x") : "unknown";
        ContentStore.PutResult put = PublishRecoveredBytes([
            new ContentStore.PutBytesRequest(
                finalName, bytes, crcHex, CrcUnknown: !crcKnown, Kind: "file",
                StableEntryId: $"af2-{recoveryKey}-0")
        ]).Single();
        return new RecoveryResult(
            SingleFilePath: put.Path,
            SingleFileSize: originalSize > 0 ? originalSize : (ulong)bytes.Length,
            ExpectedCrc32: expectedCrc,
            Crc32Known: crcKnown,
            ReceivedCrc32: receivedCrc,
            Bundle: null,
            BundleDir: null,
            DisplayName: finalName);
    }

    /// <summary>
    /// Stage a pure UTF8_TEXT manifest entry: store UTF-8 body under the
    /// entry name (user-chosen on sender; default "文字消息.txt").
    /// </summary>
    private RecoveryResult StageText(string text, string displayName,
        ulong expectedCrc, bool crcKnown, ulong receivedCrc, string recoveryKey)
    {
        // Store the UTF-8 body, while retaining transport CRC
        // fields so corruption is not hidden by recomputing a different hash.
        string finalName = string.IsNullOrEmpty(displayName)
            ? "文字消息.txt"
            : (displayName.Contains('.') ? displayName : displayName + ".txt");
        byte[] contentBytes = Encoding.UTF8.GetBytes(text);
        ulong contentCrc = Crc32.Compute(contentBytes);
        string crcHex = contentCrc.ToString("x");
        ContentStore.PutResult put = PublishRecoveredBytes([
            new ContentStore.PutBytesRequest(
                finalName, contentBytes, crcHex, CrcUnknown: false, Kind: "text",
                StableEntryId: $"af2-{recoveryKey}-0")
        ]).Single();
        return new RecoveryResult(
            SingleFilePath: put.Path,
            SingleFileSize: (ulong)contentBytes.Length,
            ExpectedCrc32: expectedCrc,
            Crc32Known: crcKnown,
            ReceivedCrc32: receivedCrc,
            Bundle: null,
            BundleDir: null,
            Text: text,
            DisplayName: finalName);
    }

    /// <summary>
    /// Stage a text-like single file into ContentStore and keep text for the copy UI.
    /// </summary>
    private RecoveryResult StageTextLikeFile(byte[] bytes, string displayName,
        ulong originalSize, ulong expectedCrc, bool crcKnown, ulong receivedCrc, string text,
        string recoveryKey)
    {
        string finalName = string.IsNullOrEmpty(displayName) ? "文字消息.txt" : displayName;
        ContentStore.PutResult put = PublishRecoveredBytes([
            new ContentStore.PutBytesRequest(
                finalName, bytes,
                CrcHex: crcKnown ? expectedCrc.ToString("x") : "unknown",
                CrcUnknown: !crcKnown, Kind: "text",
                StableEntryId: $"af2-{recoveryKey}-0")
        ]).Single();
        return new RecoveryResult(
            SingleFilePath: put.Path,
            SingleFileSize: originalSize > 0 ? originalSize : (ulong)bytes.Length,
            ExpectedCrc32: expectedCrc,
            Crc32Known: crcKnown,
            ReceivedCrc32: receivedCrc,
            Bundle: null,
            BundleDir: null,
            Text: text,
            DisplayName: finalName);
    }

    private RecoveryResult? StageBundle(
        IReadOnlyList<BundleFile> files, ulong expectedCrc, bool crcKnown, ulong receivedCrc,
        string recoveryKey)
    {
        if (files.Count == 0)
        {
            return null;
        }
        string bundleId = $"af2-{recoveryKey}";
        string bundleTitle = $"发送_{DateTime.Now:MMdd_HHmmss}";
        PublishRecoveredBytes(files.Select((f, index) =>
            new ContentStore.PutBytesRequest(
                f.Name, f.Data, Kind: "file",
                BundleId: bundleId, BundleTitle: bundleTitle,
                StableEntryId: $"af2-{recoveryKey}-{index}")).ToList());
        return new RecoveryResult(
            SingleFilePath: null,
            SingleFileSize: null,
            ExpectedCrc32: expectedCrc,
            Crc32Known: crcKnown,
            ReceivedCrc32: receivedCrc,
            // Keep in-memory bytes for the bundle UI; disk is content-addressed.
            Bundle: files.Select(f => new BundleFile(f.Name, f.Data)).ToList(),
            BundleDir: null);
    }

    /// <summary>
    /// Periodically poll progress for the live UI (called by a timer at ~7 Hz).
    /// Keeps the hot ingest path allocation-free.
    /// </summary>
    /// <remarks>
    /// P1: the lightweight snapshot is read straight from the
    /// <see cref="ReceiverSession"/> (whose internal gate serializes native
    /// access) — this poll deliberately does NOT take
    /// <see cref="QrDecodePool.IngestLock"/>, where an 8 MiB chunk spill
    /// (pwrite + fsync) used to stall the UI tick for the duration of the
    /// disk write.
    /// </remarks>
    public void RefreshProgress()
    {
        QrDecodePool? pool = _pool;
        ReceiverSession? session = _session;
        long now = Stopwatch.GetTimestamp();
        if (pool is not null)
        {
            ScanMetricsText = $"采集 {pool.CapturedFrames} 帧 · " +
                $"丢弃 {pool.DroppedFrames} 帧 · 解码 {pool.DecodedSymbols} 码";
            _trackedBoxes = pool.SnapshotTrackedBoxes(out _trackedWidth, out _trackedHeight);
        }
        if (pool is null || session is null)
        {
            return;
        }
        if (!session.IsInitialized)
        {
            return;
        }
        LiveSnapshot live = new(
            session.Progress(),
            session.FileName(),
            session.FileSize(),
            session.SymbolSizeBytes,
            session.EstimatedTotalSymbols);
        if (live.Progress is null)
        {
            return;
        }
        ProgressSnapshot p = live.Progress.Value;
        if (p.MissingBytes > 0 && !p.Complete)
        {
            pool.IngestStopped = true;
            StatusText = $"存储不足，至少还需 {Math.Ceiling(p.MissingBytes / 1048576.0):N0} MiB。释放空间后请重新扫码。";
            return;
        }
        if (p.Complete && !_manifestDecoded) p = p with { Complete = false };
        // Pre-scan duplicate check runs exactly once per receiver session,
        // the moment a descriptor is confirmed — before any meaningful data
        // ingest: the continuous-mode whole-transfer identity skip.
        if (p.MetaConfirmed && !p.Complete &&
            !ReferenceEquals(session, _preScanCheckedSession))
        {
            // Continuous mode pre-scan dedup: the moment a descriptor is
            // confirmed the transfer identity is already known (content-derived
            // session id) — if this run already saved it AND the folder copy
            // still verifies intact, skip the whole receive instead of
            // re-scanning.
            if (ContinuousMode && _continuousSaver is { } saver)
            {
                var probe = TransferProbeOf(session);
                int epochAtCheck = Volatile.Read(ref _sessionEpoch);
                // A2: the dedup re-verification hashes WHOLE files
                // (SHA-256) — seconds on GB-sized folders — so it must never
                // run synchronously on the UI thread. Dispatch it behind a
                // re-entry latch; the verdict is applied on the dispatcher
                // under an epoch/identity guard. When the latch is busy the
                // session stays UNMARKED so the next tick retries instead of
                // silently losing this transfer's duplicate check.
                if (Interlocked.Exchange(ref _preScanDedupInFlight, 1) == 0)
                {
                    _preScanCheckedSession = session;
                    _ = Task.Run(() => RunPreScanDedupCheck(
                        saver, session, pool, probe, epochAtCheck));
                }
            }
            else
            {
                _preScanCheckedSession = session;
            }
        }
        UpdateRates(now, pool.DecodedSymbols, p.ReceivedSymbols, live.SymbolSize, p.Complete);
        UpdateFileSummary(live, p);

        if (p.TotalSymbols > 0)
        {
            if (_transferStartTimestamp == 0)
            {
                _transferStartTimestamp = now;
            }
            Progress = p.Complete
                ? 100
                : Math.Clamp(p.UsefulSymbols * 100.0 / p.TotalSymbols, 0, 99);
            TotalSymbolsText = p.TotalSymbols.ToString();
        }
        else if (p.ReceivedSymbols > 0)
        {
            Progress = live.EstimatedTotalSymbols > 0
                ? Math.Clamp(p.ReceivedSymbols * 100.0 / live.EstimatedTotalSymbols, 0, 15)
                : 0;
        }
        ReceivedSymbolsText = p.ReceivedSymbols.ToString();
        LossRatioText = $"{p.LossRatio * 100:F1}%";

        if (!IsRecovering && !_recoveryPausedAfterFailure)
        {
            var legacy = p.MetaConfirmed ? 0u : _session?.GetSnapshot().LegacyPeerFrames ?? 0u;
            var status = p.Complete
                ? "文件恢复完成"
                : legacy > 0
                    ? $"检测到旧版 v1 协议二维码（已拒 {legacy} 帧），请将发送端升级到 AF2 版本"
                    : !p.MetaConfirmed && p.ReceivedSymbols > 0
                        ? $"正在同步…已缓存 {p.ReceivedSymbols} 个符号"
                        : p.TotalSymbols == 0
                            ? "等待二维码…"
                            : p.ReceivedSymbols > 0 && p.DecodedBlocks == 0
                                ? $"接收中… {p.ReceivedSymbols}/{p.TotalSymbols}（等待解码）"
                                : $"恢复中… {Progress:F0}%";
            StatusText = _capture is ScreenCapture { WindowMinimized: true }
                ? "目标窗口已最小化，请恢复窗口显示以继续扫码"
                : legacy == 0 && !p.Complete && p.TotalBlocks > 1 &&
                    p.FirstMissingChunk >= 0 && p.FirstMissingChunk < p.TotalBlocks
                    ? $"{status} · 首个缺块 {p.FirstMissingChunk + 1}"
                    : status;
            if (!p.Complete && p.MetaConfirmed)
            {
                if (p.ObservedSenderChunk >= 0)
                {
                    StatusText += $" · 发送第 {p.ObservedSenderChunk + 1} 块";
                }
                if (p.SenderEpoch > 1)
                {
                    StatusText += p.SenderChunksRemaining >= 0
                        ? $" · 第 {p.SenderEpoch} 轮补发（余 {p.SenderChunksRemaining} 块）"
                        : $" · 第 {p.SenderEpoch} 轮补发";
                }
                StatusText += p.StagingSpaceLow ? " · 保存空间可能不足，请及时清理" :
                    p.StorageFaults > 0 || p.Evictions > 0 ? " · 缓存不足，建议切换强恢复档" :
                    p.RestoredSymbols > 0 ? $" · 已恢复 {p.RestoredSymbols} 个符号" :
                    p.TotalBlocks > 4 && p.ScratchBytes == 0 ? " · 仅内存解码，建议切换强恢复档" : "";
            }
        }
    }

    /// <summary>
    /// A2 background pre-scan duplicate check: re-verifies the folder copy
    /// (whole-file SHA-256) off the UI thread and, on a hit, applies the skip
    /// on the dispatcher under an epoch/identity guard — a stop, restart or
    /// relock during the hash pass invalidates the verdict.
    /// </summary>
    private void RunPreScanDedupCheck(
        AirFerry.Windows.Bundle.ContinuousSaver saver,
        ReceiverSession session, QrDecodePool pool,
        AirFerry.Windows.Bundle.TransferProbe probe, int epochAtCheck)
    {
        try
        {
            if (!saver.ShouldSkipTransfer(probe))
            {
                return;
            }
            System.Windows.Application.Current?.Dispatcher.BeginInvoke(() =>
            {
                if (epochAtCheck != Volatile.Read(ref _sessionEpoch) ||
                    !ReferenceEquals(session, _session) ||
                    !ReferenceEquals(pool, _pool) ||
                    // P2: continuous mode may have been toggled off — or the
                    // folder swapped — while the hash pass ran. Only apply the
                    // skip when the very saver instance the check targeted is
                    // still the bound one.
                    !ContinuousMode ||
                    !ReferenceEquals(_continuousSaver, saver))
                {
                    return;
                }
                SkipDuplicatedTransferAtDescriptor(session, pool, probe.Identity);
            });
        }
        catch (Exception ex)
        {
            // A failed dedup check degrades to receiving the transfer normally
            // (the save-time dedup is the backstop) — never break the scan loop.
            System.Diagnostics.Debug.WriteLine($"[dedup] pre-scan check failed: {ex}");
        }
        finally
        {
            Interlocked.Exchange(ref _preScanDedupInFlight, 0);
        }
    }

    private void UpdateRates(long now, long decoded, long received, uint symbolSize, bool complete)
    {
        if (complete)
        {
            _rateSamples.Clear();
            _decodePerSecond = 0;
            _recentWireBytesPerSecond = 0;
        }
        else if (decoded > 0 || received > 0)
        {
            _rateSamples.Enqueue(new RateSample(now, decoded, received));
            long cutoff = now - Stopwatch.Frequency * RateWindowSeconds;
            while (_rateSamples.Count > 1 && _rateSamples.Peek().Timestamp < cutoff)
            {
                _rateSamples.Dequeue();
            }
            if (_rateSamples.Count >= 2)
            {
                RateSample oldest = _rateSamples.Peek();
                RateSample newest = _rateSamples.Last();
                long elapsedTicks = newest.Timestamp - oldest.Timestamp;
                if (elapsedTicks >= Stopwatch.Frequency * RateMinMilliseconds / 1000)
                {
                    long decodedDelta = Math.Max(0, newest.DecodedSymbols - oldest.DecodedSymbols);
                    long receivedDelta = Math.Max(0, newest.ReceivedSymbols - oldest.ReceivedSymbols);
                    _decodePerSecond = (long)Math.Min(long.MaxValue,
                        decodedDelta * (double)Stopwatch.Frequency / elapsedTicks);
                    _recentWireBytesPerSecond = (long)Math.Min(long.MaxValue,
                        receivedDelta * (double)symbolSize * Stopwatch.Frequency / elapsedTicks);
                }
            }
        }

        TimeSpan elapsed = _transferStartTimestamp == 0
            ? TimeSpan.Zero
            : TimeSpan.FromSeconds((now - _transferStartTimestamp) /
                (double)Stopwatch.Frequency);
        TransferMetricsText = $"解码 {_decodePerSecond} 符号/秒 · " +
            $"有效 {FormatBytes((ulong)Math.Max(0, _recentWireBytesPerSecond))}/s · " +
            $"用时 {FormatDuration(elapsed)}";
    }

    private void UpdateFileSummary(LiveSnapshot live, ProgressSnapshot progress)
    {
        if (string.IsNullOrWhiteSpace(live.FileName))
        {
            FileSummaryText = "等待描述符…";
            return;
        }
        string original = live.FileSize > 0 ? FormatBytes(live.FileSize) : "大小未知";
        ulong wireBytes = progress.TotalSymbols > 0
            ? (ulong)progress.TotalSymbols * live.SymbolSize
            : 0;
        FileSummaryText = wireBytes > 0
            ? $"{live.FileName} · {original} → 传输 {FormatBytes(wireBytes)}"
            : $"{live.FileName} · {original}";
    }

    private void ResetLiveMetrics()
    {
        ScanMetricsText = "采集 0 帧 · 丢弃 0 帧 · 解码 0 码";
        FileSummaryText = "等待描述符…";
        TransferMetricsText = "解码 0 符号/秒 · 有效 0 B/s · 用时 00:00";
        _rateSamples.Clear();
        _transferStartTimestamp = 0;
        _decodePerSecond = 0;
        _recentWireBytesPerSecond = 0;
    }

    private static string FormatBytes(ulong bytes)
    {
        string[] units = ["B", "KB", "MB", "GB", "TB"];
        double value = bytes;
        int unit = 0;
        while (value >= 1024 && unit < units.Length - 1)
        {
            value /= 1024;
            unit++;
        }
        return unit == 0 ? $"{bytes} B" : $"{value:F1} {units[unit]}";
    }

    private static string FormatDuration(TimeSpan elapsed) => elapsed.TotalHours >= 1
        ? $"{(int)elapsed.TotalHours:D2}:{elapsed.Minutes:D2}:{elapsed.Seconds:D2}"
        : $"{elapsed.Minutes:D2}:{elapsed.Seconds:D2}";

    /// <summary>
    /// Ensure <paramref name="sourcePath"/> is in ContentStore (idempotent if already a blob).
    /// Returns the canonical blob path.
    /// </summary>
    public static string ArchiveSingleFile(string sourcePath, string displayName)
    {
        if (!File.Exists(sourcePath))
        {
            throw new FileNotFoundException("待归档文件不存在", sourcePath);
        }
        string fullSource = Path.GetFullPath(sourcePath);
        string blobRoot = Path.GetFullPath(Path.Combine(ContentStore.RootDir, "blobs"));
        string blobPrefix = Path.TrimEndingDirectorySeparator(blobRoot) +
            Path.DirectorySeparatorChar;
        if (fullSource.StartsWith(blobPrefix, StringComparison.OrdinalIgnoreCase))
        {
            return fullSource;
        }
        return ContentStore.PutFile(displayName, fullSource).Path;
    }

    /// <summary>Archive a bundle into ContentStore (content-addressed members).</summary>
    public static string ArchiveBundle(IReadOnlyList<BundleFile> files)
    {
        string bundleId = Guid.NewGuid().ToString("N");
        string bundleTitle = $"发送_{DateTime.Now:MMdd_HHmmss}";
        // One batched index write instead of one full index rewrite per entry
        // (PutBytes rewrites index.json for every call → O(n²) for a bundle).
        IReadOnlyList<ContentStore.PutResult> results = ContentStore.PutBytesBatch(
            files.Select(f => new ContentStore.PutBytesRequest(
                f.Name, f.Data, Kind: "file",
                BundleId: bundleId, BundleTitle: bundleTitle)).ToList());
        return results.Count > 0 ? results[0].Path : ContentStore.RootDir;
    }

    private void EnqueueSpillCommit(SpillCommitItem item)
    {
        lock (_commitGate)
        {
            while (_commitQueue.Count >= 4)
            {
                Monitor.Wait(_commitGate);
            }
            _commitQueue.Enqueue(item);
            _commitsInFlight++;
            if (_commitThread is null)
            {
                _commitThread = new Thread(SpillCommitLoop)
                {
                    IsBackground = true,
                    Name = "af2-spill-commit",
                };
                _commitThread.Start();
            }
            Monitor.PulseAll(_commitGate);
        }
    }

    private void WaitPendingSpillCommits()
    {
        lock (_commitGate)
        {
            while (_commitsInFlight > 0)
            {
                Monitor.Wait(_commitGate);
            }
        }
    }

    private void SpillCommitLoop()
    {
        while (true)
        {
            SpillCommitItem item;
            lock (_commitGate)
            {
                while (_commitQueue.Count == 0)
                {
                    if (_disposed)
                    {
                        _commitThread = null;
                        Monitor.PulseAll(_commitGate);
                        return;
                    }
                    Monitor.Wait(_commitGate, 500);
                }
                item = _commitQueue.Dequeue();
                Monitor.PulseAll(_commitGate);
            }
            try
            {
                item.Spill.Write(item.Index, item.ChunkRawSize, item.Bytes);
                item.Ledger.Commit(item.Index);
            }
            catch (Exception ex)
            {
                try { item.Session.InvalidateChunk((uint)item.Index); } catch { }
                item.Pool.IngestStopped = true;
                System.Diagnostics.Debug.WriteLine($"async chunk spill failed: {ex.Message}");
                System.Windows.Application.Current?.Dispatcher.BeginInvoke(() =>
                {
                    if (item.Epoch != Volatile.Read(ref _sessionEpoch) ||
                        !ReferenceEquals(item.Session, _session) ||
                        !ReferenceEquals(item.Pool, _pool))
                    {
                        return;
                    }
                    StatusText = "临时存储写入失败，接收已暂停。请释放磁盘空间后重新开始。";
                    IsScanning = false;
                });
            }
            finally
            {
                lock (_commitGate)
                {
                    _commitsInFlight = Math.Max(0, _commitsInFlight - 1);
                    Monitor.PulseAll(_commitGate);
                }
            }
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        StopScan();
    }
}
