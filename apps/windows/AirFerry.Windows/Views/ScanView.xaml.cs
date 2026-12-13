using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using AirFerry.Windows.Models;
using AirFerry.Windows.Scan;
using AirFerry.Windows.ViewModels;

namespace AirFerry.Windows.Views;

/// <summary>
/// Scan page code-behind — owns the <see cref="ScanViewModel"/> and renders its
/// state into the WPF surface. The preview is a <see cref="WriteableBitmap"/>
/// fed by managed BGR snapshots from the VM's single camera producer; the WPF
/// dispatcher never opens or reads a video device.
/// A <see cref="DispatcherTimer"/> polls the VM for progress at ~7 Hz (mirrors
/// Android's UI refresh cadence).
/// </summary>
public partial class ScanView : Page
{
    private readonly ScanViewModel _vm;
    private readonly ScanSource _source;
    private readonly DispatcherTimer _progressTimer;
    private readonly object _stopGate = new();
    private Task _stopTask = Task.CompletedTask;
    private PreviewFrame? _latestPreview;
    private int _previewRenderScheduled;
    private int _activationEpoch;
    private volatile bool _pageActive;
    // P6: the progress-ring graphics are created ONCE and only their
    // properties are updated on each 7 Hz tick (the old implementation
    // cleared and rebuilt the whole visual tree — ellipses, brushes, path
    // geometry and label — every 140 ms).
    private const double RingSize = 180;
    private const double RingStroke = 12;
    private System.Windows.Shapes.Ellipse? _ringBackdrop;
    private System.Windows.Shapes.Ellipse? _ringTrack;
    private System.Windows.Shapes.Path? _ringArc;
    private PathFigure? _ringFigure;
    private ArcSegment? _ringArcSegment;
    private TextBlock? _ringLabel;

    /// <param name="continuous">Continuous mode chosen on the device-select page.</param>
    /// <param name="continuousDir">Folder to save into when continuous.</param>
    public ScanView(ScanSource source,
        bool continuous = false, string? continuousDir = null)
    {
        _source = source;
        InitializeComponent();
        _vm = new ScanViewModel();
        if (continuous && !string.IsNullOrWhiteSpace(continuousDir))
        {
            _vm.SetContinuousDir(continuousDir);
        }
        _vm.TransferCompleted += OnTransferCompleted;
        _vm.PreviewFrameReady += OnPreviewFrameReady;
        ContinuousList.ItemsSource = _vm.ContinuousItems;
        UpdateContinuousUi();

        // Progress poll at 7 Hz (same as Android's ~7Hz UI refresh). Also syncs
        // the VM's observable fields into the WPF text controls each tick.
        _progressTimer = new DispatcherTimer(TimeSpan.FromMilliseconds(140),
            DispatcherPriority.Normal, (_, _) =>
            {
                _vm.RefreshProgress();
                SyncUiFromViewModel();
                if (!string.IsNullOrEmpty(_vm.RecoveryStageText))
                {
                    RecoveryStageText.Text = _vm.RecoveryStageText;
                    RecoveryStageText.Visibility = Visibility.Visible;
                }
                else
                {
                    RecoveryStageText.Visibility = Visibility.Collapsed;
                }
                // Continuous-mode counters change outside toggle events —
                // refresh the summary line on the same 7 Hz cadence.
                if (!string.IsNullOrEmpty(_vm.ContinuousSummaryText))
                {
                    ContinuousSummaryText.Text = _vm.ContinuousSummaryText;
                    ContinuousSummaryText.Visibility = Visibility.Visible;
                }
                else
                {
                    ContinuousSummaryText.Visibility = Visibility.Collapsed;
                }
            }, Dispatcher)
        {
            IsEnabled = false,
        };

        // P2: these are async void event handlers — an escaping exception
        // would crash the process. Log and degrade instead.
        Loaded += async (_, _) =>
        {
            try
            {
                await StartAsync(_source);
            }
            catch (Exception ex)
            {
                System.Diagnostics.Debug.WriteLine($"[ScanView] start failed: {ex}");
            }
        };
        Unloaded += async (_, _) =>
        {
            try
            {
                await CleanupAsync();
            }
            catch (Exception ex)
            {
                System.Diagnostics.Debug.WriteLine($"[ScanView] cleanup failed: {ex}");
            }
        };
    }

    private async Task StartAsync(ScanSource source)
    {
        int epoch = Interlocked.Increment(ref _activationEpoch);
        _pageActive = true;
        Task pendingStop;
        lock (_stopGate)
        {
            pendingStop = _stopTask;
        }
        try
        {
            await pendingStop;
        }
        catch (Exception ex)
        {
            _vm.StatusText = $"停止设备失败: {ex.Message}";
            SyncUiFromViewModel();
            return;
        }
        if (!_pageActive || epoch != Volatile.Read(ref _activationEpoch))
        {
            return;
        }

        DrawProgressRing(0);
        _vm.StartScan(source);
        _progressTimer.Start();
        SetStopButton(_vm.IsScanning ? "停止" : "重试",
            _vm.IsScanning ? "\xE71A" : "\xE72C");
    }

    /// <summary>Swaps the stop/retry button's label and Segoe MDL2 glyph
    /// (stop E71A / retry E72C / continue E768).</summary>
    private void SetStopButton(string text, string glyph)
    {
        StopButtonText.Text = text;
        StopButtonIcon.Text = glyph;
    }

    private void OnPreviewFrameReady(PreviewFrame frame)
    {
        if (!_pageActive)
        {
            frame.Dispose();
            return;
        }
        PreviewFrame? replaced = Interlocked.Exchange(ref _latestPreview, frame);
        replaced?.Dispose();
        SchedulePreviewRender();
    }

    private void SchedulePreviewRender()
    {
        if (Interlocked.Exchange(ref _previewRenderScheduled, 1) != 0)
        {
            return;
        }
        if (Dispatcher.HasShutdownStarted || Dispatcher.HasShutdownFinished)
        {
            Interlocked.Exchange(ref _previewRenderScheduled, 0);
            Interlocked.Exchange(ref _latestPreview, null)?.Dispose();
            return;
        }
        try
        {
            _ = Dispatcher.BeginInvoke(DispatcherPriority.Render,
                new Action(RenderLatestPreview));
        }
        catch
        {
            Interlocked.Exchange(ref _previewRenderScheduled, 0);
            Interlocked.Exchange(ref _latestPreview, null)?.Dispose();
        }
    }

    private void RenderLatestPreview()
    {
        PreviewFrame? frame = Interlocked.Exchange(ref _latestPreview, null);
        if (frame is not null)
        {
            try
            {
                if (_pageActive)
                {
                    RenderPreview(frame);
                }
            }
            finally
            {
                frame.Dispose();
            }
        }
        Interlocked.Exchange(ref _previewRenderScheduled, 0);
        if (_pageActive && Volatile.Read(ref _latestPreview) is not null)
        {
            SchedulePreviewRender();
        }
    }

    private void RenderPreview(PreviewFrame frame)
    {
        if (frame.Width <= 0 || frame.Height <= 0 ||
            frame.Stride < frame.Width * 3 ||
            frame.Length < frame.Stride * frame.Height)
        {
            return;
        }
        if (PreviewImage.Source is not WriteableBitmap wb ||
            wb.PixelWidth != frame.Width || wb.PixelHeight != frame.Height)
        {
            wb = new WriteableBitmap(frame.Width, frame.Height, 96, 96,
                PixelFormats.Bgr24, null);
            PreviewImage.Source = wb;
        }
        wb.WritePixels(new Int32Rect(0, 0, frame.Width, frame.Height),
            frame.Pixels, frame.Stride, 0);
    }

    /// <summary>
    /// Draw the circular progress ring (0..100) on the overlay canvas.
    /// P6: the elements (backdrop, track, arc path + its mutable
    /// PathFigure/ArcSegment, percent label) are built once and reused;
    /// each call only updates the arc geometry and the label text.
    /// </summary>
    private void DrawProgressRing(double percent)
    {
        if (_ringBackdrop is null)
        {
            EnsureProgressRing();
        }
        if (_ringBackdrop is null || _ringArc is null ||
            _ringArcSegment is null || _ringLabel is null)
        {
            return;
        }

        double clamped = Math.Clamp(percent, 0, 100);
        _ringLabel.Text = $"{clamped:F0}%";
        double angle = clamped / 100.0 * 360.0;
        if (angle <= 0)
        {
            _ringArc.Visibility = Visibility.Collapsed;
            return;
        }
        _ringArc.Visibility = Visibility.Visible;
        double radius = (RingSize - RingStroke) / 2;
        double rad = (angle - 90) * Math.PI / 180.0;
        _ringArcSegment.Point = new Point(
            RingSize / 2 + radius * Math.Cos(rad),
            RingSize / 2 + radius * Math.Sin(rad));
        _ringArcSegment.IsLargeArc = angle > 180;
    }

    /// <summary>Build the ring visual tree once (idempotent).</summary>
    private void EnsureProgressRing()
    {
        if (_ringBackdrop is not null)
        {
            return;
        }
        double stroke = RingStroke;
        double radius = (RingSize - stroke) / 2;
        Point center = new(RingSize / 2, RingSize / 2);

        // Semi-opaque backdrop keeps the ring readable over any camera image,
        // in both light and dark themes.
        _ringBackdrop = new System.Windows.Shapes.Ellipse
        {
            Width = RingSize, Height = RingSize,
            Fill = Freeze(new SolidColorBrush(Color.FromArgb(0xB3, 0x00, 0x00, 0x00))),
        };
        Canvas.SetLeft(_ringBackdrop, 0);
        Canvas.SetTop(_ringBackdrop, 0);
        ProgressCanvas.Children.Add(_ringBackdrop);

        // Background ring.
        _ringTrack = new System.Windows.Shapes.Ellipse
        {
            Width = RingSize, Height = RingSize,
            Stroke = Freeze(new SolidColorBrush(Color.FromArgb(0x40, 0xFF, 0xFF, 0xFF))),
            StrokeThickness = stroke,
        };
        Canvas.SetLeft(_ringTrack, 0);
        Canvas.SetTop(_ringTrack, 0);
        ProgressCanvas.Children.Add(_ringTrack);

        // Progress arc (drawn as a Path because WPF has no arc shape). The
        // figure/segment stay mutable so a tick only moves the endpoint.
        _ringArcSegment = new ArcSegment
        {
            Size = new Size(radius, radius),
            SweepDirection = SweepDirection.Clockwise,
            IsSmoothJoin = true,
        };
        _ringFigure = new PathFigure
        {
            StartPoint = new(center.X, center.Y - radius),
        };
        _ringFigure.Segments.Add(_ringArcSegment);
        _ringArc = new System.Windows.Shapes.Path
        {
            Stroke = (Brush)FindResource("AccentFillColorDefaultBrush"),
            StrokeThickness = stroke,
            Visibility = Visibility.Collapsed,
            Data = new PathGeometry { Figures = { _ringFigure } },
        };
        ProgressCanvas.Children.Add(_ringArc);

        // Percent label.
        _ringLabel = new TextBlock
        {
            Text = "0%",
            FontSize = 28,
            FontWeight = FontWeights.Bold,
            Foreground = Brushes.White,
        };
        Canvas.SetLeft(_ringLabel, center.X - 30);
        Canvas.SetTop(_ringLabel, center.Y - 20);
        ProgressCanvas.Children.Add(_ringLabel);
    }

    private static Brush Freeze(Brush brush)
    {
        brush.Freeze();
        return brush;
    }

    /// <summary>
    /// P6: tear the ring visual tree down when the page unloads — the next
    /// activation rebuilds it lazily in <see cref="DrawProgressRing"/>.
    /// </summary>
    private void DisposeProgressRing()
    {
        if (_ringBackdrop is null)
        {
            return;
        }
        if (_ringTrack is not null)
        {
            ProgressCanvas.Children.Remove(_ringTrack);
        }
        if (_ringArc is not null)
        {
            ProgressCanvas.Children.Remove(_ringArc);
        }
        if (_ringLabel is not null)
        {
            ProgressCanvas.Children.Remove(_ringLabel);
        }
        ProgressCanvas.Children.Remove(_ringBackdrop);
        _ringBackdrop = null;
        _ringTrack = null;
        _ringArc = null;
        _ringFigure = null;
        _ringArcSegment = null;
        _ringLabel = null;
    }

    private void OnTransferCompleted(Models.RecoveryResult result)
    {
        Dispatcher.BeginInvoke(() =>
        {
            if (!_pageActive)
            {
                return;
            }
            DrawProgressRing(100);
            if (result.IsText)
            {
                // Prefer descriptor / staged display name; else path basename;
                // ReceiveTextView falls back to 文字消息.txt when still empty.
                string? suggested = !string.IsNullOrWhiteSpace(result.DisplayName)
                    ? result.DisplayName
                    : result.SingleFilePath is not null
                        ? System.IO.Path.GetFileName(result.SingleFilePath)
                        : null;
                NavigationService?.Navigate(new ReceiveTextView(result, suggested));
            }
            else if (result.IsBundle && result.Bundle is not null)
            {
                NavigationService?.Navigate(new ReceiveBundleView(result));
            }
            else if (result.SingleFilePath is not null)
            {
                NavigationService?.Navigate(new ReceiveDetailView(result));
            }
        });
    }

    // Bind VM properties → UI on each progress tick (simpler than full INotifyPropertyChanged hookup).
    // Called via the VM's RefreshProgress indirectly: we poll VM fields here.

    private async void Back_Click(object sender, RoutedEventArgs e) =>
        await CleanupAndGoBackAsync();

    private async void Stop_Click(object sender, RoutedEventArgs e)
    {
        StopButton.IsEnabled = false;
        try
        {
            if (_vm.IsScanning)
            {
                _progressTimer.Stop();
                StatusText.Text = "正在停止设备…";
                await StopPipelineAsync();
                if (_pageActive)
                {
                    SyncUiFromViewModel();
                    SetStopButton("继续", "\xE768");
                }
            }
            else
            {
                await StartAsync(_vm.SelectedSource ?? _source);
            }
        }
        catch (Exception ex)
        {
            _vm.StatusText = $"设备操作失败: {ex.Message}";
            SyncUiFromViewModel();
        }
        StopButton.IsEnabled = true;
    }

    private void FileList_Click(object sender, RoutedEventArgs e)
    {
        NavigationService?.Navigate(new FileListView());
    }

    private void ContinuousChange_Click(object sender, RoutedEventArgs e)
    {
        string? dir = PickContinuousFolder();
        if (dir is null)
        {
            return;
        }
        Services.AppSettings.SetContinuousSaveDir(dir);
        _vm.SetContinuousDir(dir);
        UpdateContinuousUi();
    }

    private string? PickContinuousFolder()
    {
        var dlg = new Microsoft.Win32.OpenFolderDialog
        {
            Title = "选择持续接收的保存文件夹",
        };
        string? last = Services.AppSettings.ContinuousSaveDir;
        if (!string.IsNullOrEmpty(last) && System.IO.Directory.Exists(last))
        {
            dlg.InitialDirectory = last;
        }
        return dlg.ShowDialog() == true ? dlg.FolderName : null;
    }

    private void ContinuousOpen_Click(object sender, RoutedEventArgs e)
    {
        string dir = _vm.ContinuousSaveDir;
        if (string.IsNullOrEmpty(dir) || !System.IO.Directory.Exists(dir))
        {
            return;
        }
        try
        {
            System.Diagnostics.Process.Start(
                new System.Diagnostics.ProcessStartInfo("explorer.exe")
                {
                    Arguments = dir,
                    UseShellExecute = true,
                });
        }
        catch
        {
            // Opening Explorer is cosmetic; never break the scan loop.
        }
    }

    private void UpdateContinuousUi()
    {
        bool on = _vm.ContinuousMode;
        string dir = _vm.ContinuousSaveDir;
        bool hasFeed = _vm.ContinuousItems.Count > 0;
        ContinuousCard.Visibility = on || hasFeed ? Visibility.Visible : Visibility.Collapsed;
        ContinuousDirText.Text = on && dir.Length > 0 ? $"持续接收 · 保存至 {dir}" : string.Empty;
        ContinuousChangeButton.Visibility = on ? Visibility.Visible : Visibility.Collapsed;
        ContinuousOpenButton.Visibility = on ? Visibility.Visible : Visibility.Collapsed;
        ContinuousSummaryText.Text = _vm.ContinuousSummaryText;
        ContinuousSummaryText.Visibility = on || hasFeed ? Visibility.Visible : Visibility.Collapsed;
        ContinuousListScroll.Visibility = on || hasFeed ? Visibility.Visible : Visibility.Collapsed;
    }

    private Task StopPipelineAsync()
    {
        lock (_stopGate)
        {
            // A failed recovery is paused (IsScanning=false) but still owns
            // native state and its spill handle for retry. Always stop on leave.
            if (_stopTask.IsCompleted)
            {
                // StopScan waits for producer/workers before disposing native
                // handles. Run that safe wait off the WPF dispatcher.
                _stopTask = Task.Run(_vm.StopScan);
            }
            return _stopTask;
        }
    }

    private async Task CleanupAsync()
    {
        _pageActive = false;
        Interlocked.Increment(ref _activationEpoch);
        _progressTimer.Stop();
        Interlocked.Exchange(ref _latestPreview, null)?.Dispose();
        DisposeProgressRing();
        try
        {
            await StopPipelineAsync();
        }
        catch
        {
            // The page is leaving; the next activation will surface a failed
            // stop before attempting to reopen the device.
        }
    }

    private async Task CleanupAndGoBackAsync()
    {
        await CleanupAsync();
        _vm.PreviewFrameReady -= OnPreviewFrameReady;
        _vm.TransferCompleted -= OnTransferCompleted;
        _vm.Dispose();
        NavigationService?.GoBack();
    }

    private void SyncUiFromViewModel()
    {
        StatusText.Text = _vm.StatusText;
        SetStopButton(_vm.IsScanning ? "停止" : "重试",
            _vm.IsScanning ? "\xE71A" : "\xE72C");
        FileSummaryText.Text = _vm.FileSummaryText;
        ProgressText.Text = $"{_vm.ReceivedSymbolsText} / {_vm.TotalSymbolsText}";
        ScanMetricsText.Text = _vm.ScanMetricsText;
        TransferMetricsText.Text = _vm.TransferMetricsText;
        DrawProgressRing(_vm.Progress);
        DrawTrackedTiles(_vm.TrackedBoxes, _vm.TrackedFrameWidth, _vm.TrackedFrameHeight);
    }

    private void DrawTrackedTiles(int[] boxes, int frameWidth, int frameHeight)
    {
        TileOverlayCanvas.Children.Clear();
        double viewW = PreviewImage.ActualWidth;
        double viewH = PreviewImage.ActualHeight;
        if (boxes.Length < 4 || frameWidth <= 0 || frameHeight <= 0 || viewW <= 0 || viewH <= 0)
        {
            return;
        }
        double scale = Math.Min(viewW / frameWidth, viewH / frameHeight);
        double offX = (TileOverlayCanvas.ActualWidth - frameWidth * scale) * 0.5;
        double offY = (TileOverlayCanvas.ActualHeight - frameHeight * scale) * 0.5;
        Brush stroke = (Brush)FindResource("AccentFillColorDefaultBrush");
        for (int i = 0; i + 3 < boxes.Length; i += 4)
        {
            double x0 = offX + boxes[i] * scale;
            double y0 = offY + boxes[i + 1] * scale;
            double w = Math.Max(4, (boxes[i + 2] - boxes[i]) * scale);
            double h = Math.Max(4, (boxes[i + 3] - boxes[i + 1]) * scale);
            var rect = new System.Windows.Shapes.Rectangle
            {
                Width = w,
                Height = h,
                Stroke = stroke,
                StrokeThickness = 2,
                RadiusX = 3,
                RadiusY = 3,
            };
            Canvas.SetLeft(rect, x0);
            Canvas.SetTop(rect, y0);
            TileOverlayCanvas.Children.Add(rect);
        }
    }
}
