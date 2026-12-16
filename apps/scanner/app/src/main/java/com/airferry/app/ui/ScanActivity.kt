package com.airferry.app.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CaptureResult
import android.hardware.camera2.TotalCaptureResult
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CaptureRequest
import android.os.Bundle
import android.view.WindowManager
import android.widget.Toast
import android.util.Log
import android.util.Range
import android.util.Size
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.camera2.interop.Camera2CameraControl
import androidx.camera.camera2.interop.Camera2CameraInfo
import androidx.camera.camera2.interop.Camera2Interop
import androidx.camera.camera2.interop.CaptureRequestOptions
import androidx.camera.core.Camera
import androidx.camera.core.CameraState
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import com.airferry.app.scan.CameraRateProbe
import com.airferry.app.scan.CameraMode
import com.airferry.app.scan.HeatLevel
import com.airferry.app.scan.RateRange
import com.airferry.app.scan.ScanTuning
import com.airferry.app.scan.SensorCadence
import com.airferry.app.scan.ScreenExposure
import com.airferry.app.scan.ExposureMode
import com.airferry.app.scan.ThermalMonitor
import androidx.camera.core.CameraSelector
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import com.airferry.app.nativelib.NativeBridge
import com.airferry.app.scan.Af2LedgerStore
import com.airferry.app.scan.Af2TransferStorage
import com.airferry.app.scan.ChunkSpillStore
import com.airferry.app.scan.QrDecodePool
import com.airferry.app.scan.QrStreamAnalyzer
import com.airferry.app.scan.ReceiverSessionManager
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

// Design tokens
private val BgDark = Color(0xFF0F172A)
private val CardBg = Color(0xCC1E293B)
private val Accent = Color(0xFF3B82F6)
private val TextPrimary = Color(0xFFF1F5F9)
private val TextSecondary = Color(0xFF94A3B8)
private val Success = Color(0xFF22C55E)

class ScanActivity : ComponentActivity() {

    /** Publication failures need different ownership handling depending on
     * whether the complete staged files already have a durable retry manifest. */
    private class RecoveryPublicationException(
        message: String,
        val durableStage: Boolean,
        cause: Throwable,
    ) : java.io.IOException(message, cause)

    private fun newReceiver() = ReceiverSessionManager(storageDir = {
        Af2TransferStorage.root(filesDir)
    })
    private var session = newReceiver()
    /**
     * On-disk staging for completed chunks (bounded-memory ledger): chunks are
     * spilled + evicted as they complete on the ingest thread; recovery slices
     * manifest entries straight from the file. Null until the first ChunkReady
     * (most sessions are small and never need it) — and on text transfers the
     * single chunk still goes through the same path, keeping one code shape.
     */
    private var chunkSpill: ChunkSpillStore? = null
    /** §12 resume ledger journal bound to the current transfer (null until
     *  the first chunk commits, or after a resume with no further activity). */
    private var ledger: Af2LedgerStore? = null
    /** Resumed chunk indices awaiting post-manifest re-verification (§12:
     *  reopen must re-verify completed bits against the manifest table). */
    private var pendingReverify: MutableSet<Int>? = null
    private var nextReverifyMs = 0L
    /**
     * Latch for "the Manifest object has been decoded" (status bit
     * ManifestReady is an EDGE event). Probing `session.snapshot().entries`
     * instead used to rebuild + parse the full JNI snapshot JSON on EVERY
     * ingested symbol during the "all chunks done but Manifest pending"
     * window — exactly when symbol throughput matters most.
     */
    @Volatile
    private var manifestDecodedLatch = false
    private val cameraExecutor = Executors.newSingleThreadExecutor()
    /** Dedicated single-thread executor for the post-recovery heavy work
     *  (JNI assemble, CRC, disk writes, bundle unpacking) so it never blocks
     *  the main thread. The work runs under the decode pool's ingest lock. */
    private val ioExecutor = Executors.newSingleThreadExecutor()
    /** Dedicated single-thread spill/ledger writer outside `ingestLock` so 8 MiB flash
     *  fsync never stalls parallel QR decode workers (bounded at 4 chunks in flight). */
    private val commitExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "af2-spill-commit").apply { isDaemon = true }
    }
    private val commitSem = java.util.concurrent.Semaphore(4)
    private val closing = AtomicBoolean(false)
    private val receiverReady = AtomicBoolean(false)
    private val ownership = com.airferry.app.scan.ScannerOwnership()
    @Volatile private var ownershipToken = 0L
    @Volatile private var cameraStarted = false
    @Volatile private var previewView: PreviewView? = null
    /** Held so onDestroy can unbind BEFORE the analyzer executor shuts down. */
    @Volatile private var cameraProvider: ProcessCameraProvider? = null
    @Volatile private var boundCamera: Camera? = null
    private var cameraGeneration = 0L
    private var boundMode: CameraMode? = null
    private var removeCameraObserver: (() -> Unit)? = null
    private var availableRates = emptyList<RateRange>()
    private var streamMinDurations: Map<Pair<Int, Int>, Long> = emptyMap()
    private var targetFps = 0
    @Volatile private var heat = HeatLevel.NORMAL
    private var exposureMode by mutableStateOf(ScanTuning.DEFAULT_EXPOSURE)
    private var shortActive by mutableStateOf(false)
    private var manualAvailable = false
    private var screenExposure = ScreenExposure()
    private var manualSensor = false
    private var sensorCadence: SensorCadence? = null
    private var rateProbe = CameraRateProbe()
    private var canTryHd = false
    private val zoomRatio = mutableStateOf(1.0f)

    /** Parallel QR decode pool (capture → queue → N workers → serialized ingest). */
    private var decodePool: QrDecodePool? = null

    /**
     * Sliding-window rate samples for the UI.
     * Prefer the last [RATE_WINDOW_MS] over whole-session averages so the user
     * sees near-instant throughput when the stream speeds up or stalls.
     *
     * Store symbol *counts* (not wire bytes) so a late-arriving real
     * [symbolSize] does not create a fake throughput spike from a discontinuous
     * byte counter.
     */
    private data class RateSample(val tMs: Long, val decoded: Long, val receivedSymbols: Long)
    private val rateSamples = ArrayDeque<RateSample>()
    private var decodePerSec = 0
    /** Recent wire throughput (bytes/s) over the sliding window. */
    private var recentWireBps = 0L

    // Reactive state observed by Compose
    private val uiState = mutableStateOf(UiState())

    data class UiState(
        val statusText: String = "正在初始化…",
        val progressPct: Int = 0,
        val receivedSymbols: Int = 0,
        val totalSymbols: Int = 0,
        val decodedBlocks: Int = 0,
        val totalBlocks: Int = 0,
        val lossPct: Int = 0,
        val framesSeen: Long = 0,
        val captureInfo: String = "",
        val decodeInfo: String = "",
        val advice: String = "",
        val recoveryInfo: String = "",
        val decodePerSec: Int = 0,
        val framesDropped: Long = 0,
        val fileName: String = "",
        val fileSize: Long = 0,
        /** Real compressed payload size (descriptor `compressed_size`); for
         *  segmented transfers this is the whole compressed-stream size. */
        val compressedSize: Long = 0,
        /** Zero-based current segment index when the transfer is segmented (0 otherwise). */
        val segmentIndex: Int = 0,
        /** Total segment count when the transfer is segmented (1 otherwise). */
        val segmentCount: Int = 1,
        val complete: Boolean = false,
        val jniReady: Boolean = false,
        /** Elapsed transfer time in ms (0 = not started yet). */
        val transferElapsedMs: Long = 0,
        /** RaptorQ symbol size in bytes (from the sender's config). */
        val symbolSize: Int = 0,
        /**
         * Recent wire throughput (bytes/s) over ~[RATE_WINDOW_MS], not the
         * whole-session average. 0 when the window is still empty.
         */
        val recentWireBps: Long = 0,
    )

    private val recoveryStage = mutableStateOf<String?>(null)
    /** Wall-clock ms when the transfer first started (totalSymbols > 0). */
    private var transferStartMs = 0L

    private val requestCameraPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) {
                cameraStarted = false
                startCamera()
            } else {
                updateUi { it.copy(statusText = "需要相机权限") }
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Keep the screen on for the whole scan session. Transfers can run for
        // many minutes; without this the system timeout dims/locks the screen,
        // stops the camera preview, and aborts an in-progress receive.
        // FLAG_KEEP_SCREEN_ON only applies while this window is visible — no
        // WAKE_LOCK permission needed, and leaving the activity restores normal
        // timeout automatically.
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        // JNI self-test + native ABI version handshake.
        // The version check must come first: a stale `.so` from an older APK
        // lacks the v5 segmented-receive symbol, so `nativeAbiVersion()` throws
        // `UnsatisfiedLinkError` while the (older) `receiverCreate` still works —
        // the old library would otherwise pass the create/destroy self-test and
        // then stall forever at "正在同步" on >32 MiB segmented transfers.
        var abiVersion = -1
        val abiOk = try {
            abiVersion = NativeBridge.nativeAbiVersion()
            abiVersion >= NativeBridge.NATIVE_ABI_VERSION
        } catch (e: UnsatisfiedLinkError) {
            Log.e(TAG, "JNI ABI version symbol missing (stale native lib)", e)
            false
        } catch (e: Exception) {
            Log.e(TAG, "JNI ABI version query FAILED", e)
            false
        }

        val jniOk = if (!abiOk) {
            false
        } else {
            try {
                val h = NativeBridge.receiverCreate(0L, 1L)
                NativeBridge.receiverDestroy(h)
                true
            } catch (e: Exception) {
                Log.e(TAG, "JNI self-test FAILED", e); false
            }
        }
        updateUi {
            it.copy(
                jniReady = jniOk,
                statusText = if (!jniOk) "JNI 加载失败" else idleStatus(),
            )
        }
        // Ownership starts in onStart: creating this Activity behind the file
        // list during process death must not keep background cleanup blocked.
        if (!jniOk) {
            setContent {
                ErrorScreen(
                    if (abiOk) {
                        "原生库加载失败，请重新安装应用。"
                    } else {
                        "原生库版本过旧（ABI v$abiVersion，需要 v${NativeBridge.NATIVE_ABI_VERSION}），" +
                            "请卸载后重新安装最新版应用。"
                    }
                )
            }
            return
        }

        setContent { ScanScreen() }

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            startCamera()
        } else {
            requestCameraPermission.launch(Manifest.permission.CAMERA)
        }
    }

    @Composable
    private fun ScanScreen() {
        val state by uiState
        val recovery by recoveryStage

        BoxWithConstraints(modifier = Modifier.fillMaxSize().background(BgDark)) {
            // 折叠屏内屏 / 平板（宽 ≥600dp）改双栏：进度环居左半、信息卡居
            // 右半，内容避开屏幕中线（书折铰链）；外屏与手机保持原单列。
            // 方向解锁（fullUser）后横屏矮视口（maxHeight < 520dp）也切双栏：
            // 单列的环+信息卡+按钮排固定高约 540dp，矮屏会溢出并把底部按钮
            // 推出屏幕，双栏 + 右栏滚动 + 小环（120dp）保证全部可达。
            val twoPane = maxWidth >= 600.dp || maxHeight < 520.dp
            val compactRing = maxHeight < 520.dp

            // Camera preview (full screen) — CameraX PreviewView + ImageAnalysis.
            AndroidView(
                factory = { ctx ->
                    PreviewView(ctx).also { pv ->
                        pv.scaleType = PreviewView.ScaleType.FILL_CENTER
                    }
                },
                modifier = Modifier.fillMaxSize(),
                update = { pv -> bindCameraIfNeeded(pv) }
            )

            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .windowInsetsPadding(WindowInsets.safeDrawing)
                    .padding(16.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                if (twoPane) {
                    Row(
                        modifier = Modifier.weight(1f).fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.Center) {
                            ScanProgress(state, ringSize = if (compactRing) 120.dp else 160.dp)
                        }
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .widthIn(max = 420.dp)
                                .verticalScroll(rememberScrollState()),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            ScanInfoCard(state)
                            ScanStatusText(state, recovery)
                        }
                    }
                } else {
                    ScanProgress(state)
                    Spacer(modifier = Modifier.weight(1f))
                    ScanInfoCard(state)
                    ScanStatusText(state, recovery)
                }

                Spacer(modifier = Modifier.height(16.dp))

                // Action buttons row
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceEvenly
                ) {
                    ActionButton(Icons.AutoMirrored.Filled.Send, "发送") {
                        startActivity(Intent(this@ScanActivity, SendActivity::class.java))
                    }
                    ActionButton(Icons.Default.Folder, "文件") {
                        startActivity(Intent(this@ScanActivity, FileListActivity::class.java))
                    }
                    ActionButton(Icons.Default.Settings, "设置") {
                        startActivity(Intent(this@ScanActivity, SettingsActivity::class.java))
                    }
                    ActionButton(
                        if (shortActive) Icons.Default.ShutterSpeed else Icons.Default.AutoMode,
                        when (exposureMode) {
                            ExposureMode.ADAPTIVE -> if (shortActive) "智能·短" else "智能·自动"
                            ExposureMode.SHORT -> "短曝光"
                            ExposureMode.AUTO -> "自动曝光"
                        }
                    ) {
                        cycleExposure()
                    }
                    ActionButton(
                        Icons.Default.ZoomIn,
                        "%.1f×".format(zoomRatio.value)
                    ) {
                        cycleZoom()
                    }
                    if (state.totalSymbols > 0 || state.complete) {
                        ActionButton(Icons.Default.Refresh, "重扫") { resetSession() }
                    }
                }
                Spacer(modifier = Modifier.height(24.dp))
            }
        }
    }

    @Composable
    private fun ScanProgress(state: UiState, ringSize: Dp = 160.dp) {
        CircularProgress(
            progress = state.progressPct / 100f,
            label = "${state.progressPct}%",
            sublabel = if (state.fileName.isNotEmpty()) state.fileName else "等待扫描…",
            ringSize = ringSize
        )
    }

    @Composable
    private fun ScanInfoCard(state: UiState) {
        if (state.totalSymbols == 0 && !state.complete && state.captureInfo.isNotEmpty()) {
            Text(state.captureInfo, color = TextSecondary, fontSize = 13.sp,
                textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth())
        }
        if (state.totalSymbols > 0) {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(containerColor = CardBg)
            ) {
                Column(modifier = Modifier.padding(20.dp)) {
                    // 文件标题行（大号字体，仅文件名）
                    if (state.fileName.isNotEmpty()) {
                        Text(
                            state.fileName,
                            color = TextPrimary,
                            fontSize = 17.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            modifier = Modifier.padding(bottom = 4.dp)
                        )
                    }
                    if (state.fileSize > 0) InfoRow("文件大小", formatSize(state.fileSize))
                    if (state.totalBlocks > 1) InfoRow("已收分块", "${state.decodedBlocks} / ${state.totalBlocks}")
                    InfoRow("有效进度估算", "${state.receivedSymbols} / ${state.totalSymbols} 符号")
                    if (state.captureInfo.isNotEmpty()) InfoRow("采集", state.captureInfo)
                    if (state.decodeInfo.isNotEmpty()) InfoRow("解码", state.decodeInfo)
                    if (state.recoveryInfo.isNotEmpty()) InfoRow("断点", state.recoveryInfo)
                    InfoRow("解码速率", "${state.decodePerSec} 符号/秒")
                    // 传输用时 + 近几秒滑动窗口速度（非全程平均）
                    if (state.transferElapsedMs > 0) {
                        val elapsedStr = formatDuration(state.transferElapsedMs)
                        // 线上吞吐 = 最近 RATE_WINDOW_MS 内 Δ(符号×symbolSize)/Δt
                        val speedStr = if (state.recentWireBps > 0)
                            formatSize(state.recentWireBps) + "/s" else ""
                        InfoRow("用时", if (speedStr.isNotEmpty()) "$elapsedStr @ $speedStr" else elapsedStr)
                    }
                    LinearProgressIndicator(
                        progress = { state.progressPct / 100f },
                        modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                        color = Accent,
                        trackColor = Color(0xFF334155)
                    )
                }
            }
            Spacer(modifier = Modifier.height(12.dp))
        }
    }

    @Composable
    private fun ScanStatusText(state: UiState, recovery: String?) {
        // Status text. A live recovery stage (assemble/CRC/save) takes
        // precedence over the "文件恢复完成" snapshot, so the user sees the
        // post-scan pipeline advancing instead of a frozen 100%.
        Text(
            text = recovery ?: (state.statusText + if (state.complete || state.advice.isBlank()) "" else "\n" + state.advice),
            color = if (recovery != null) Accent
                    else if (state.complete) Success else TextPrimary,
            fontSize = 16.sp,
            fontWeight = FontWeight.Bold,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth()
        )
    }

    @Composable
    private fun CircularProgress(progress: Float, label: String, sublabel: String, ringSize: Dp = 160.dp) {
        Box(contentAlignment = Alignment.Center) {
            Surface(
                shape = CircleShape,
                color = CardBg,
                modifier = Modifier.size(ringSize)
            ) {}
            // Progress ring
            androidx.compose.foundation.Canvas(modifier = Modifier.size(ringSize)) {
                val stroke = 8.dp.toPx()
                val diameter = size.minDimension - stroke
                val topLeft = androidx.compose.ui.geometry.Offset(
                    (size.width - diameter) / 2f,
                    (size.height - diameter) / 2f
                )
                val arc = androidx.compose.ui.geometry.Size(diameter, diameter)
                drawArc(
                    color = Color(0xFF334155),
                    startAngle = -90f, sweepAngle = 360f, useCenter = false,
                    topLeft = topLeft, size = arc,
                    style = androidx.compose.ui.graphics.drawscope.Stroke(width = stroke)
                )
                drawArc(
                    color = Accent,
                    startAngle = -90f, sweepAngle = 360f * progress, useCenter = false,
                    topLeft = topLeft, size = arc,
                    style = androidx.compose.ui.graphics.drawscope.Stroke(width = stroke)
                )
            }
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(label, color = TextPrimary, fontSize = 32.sp, fontWeight = FontWeight.Bold)
                Text(
                    sublabel.take(20),
                    color = TextSecondary, fontSize = 12.sp,
                    maxLines = 1
                )
            }
        }
    }

    @Composable
    private fun InfoRow(label: String, value: String) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(vertical = 3.dp)
        ) {
            Text(label, color = TextSecondary, fontSize = 13.sp)
            Text(
                value, color = TextPrimary, fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                softWrap = false,
                textAlign = TextAlign.End,
                modifier = Modifier.weight(1f)
            )
        }
    }

    @Composable
    private fun ActionButton(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String, onClick: () -> Unit) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            FilledTonalIconButton(onClick = onClick, modifier = Modifier.size(52.dp)) {
                Icon(icon, contentDescription = label, tint = Accent)
            }
            Text(label, color = TextSecondary, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
        }
    }

    @Composable
    private fun ErrorScreen(msg: String) {
        Box(
            modifier = Modifier.fillMaxSize().background(BgDark),
            contentAlignment = Alignment.Center
        ) {
            Text(msg, color = TextPrimary, textAlign = TextAlign.Center, modifier = Modifier.padding(32.dp))
        }
    }

    // ===== Camera + session logic =====

    private fun bindCameraIfNeeded(previewView: PreviewView) {
        // P3-3: assign BEFORE the ownership guard. A composition that lands
        // before onStart (stale ownership token) must still hand the
        // PreviewView to the activity — otherwise startCamera()'s
        // `previewView ?: return` would find it null forever.
        this.previewView = previewView
        if (closing.get() || !ownership.isCurrent(ownershipToken)) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) !=
            PackageManager.PERMISSION_GRANTED
        ) return
        if (cameraStarted || heat == HeatLevel.CRITICAL) return
        cameraStarted = true
        startCameraWithView(previewView)
    }

    private fun startCamera() {
        val view = previewView ?: return
        bindCameraIfNeeded(view)
    }

    /** Lazily create + start the shared parallel decode pool. */
    private fun ensurePool(): QrDecodePool {
        var p = decodePool
        if (p == null) {
            // Multi-QR mode is always on: the pool decodes every code on screen per
            // frame (not just the first), so a sender tiling N codes yields ~N×
            // throughput. Single-code senders decode just as well (the multi path
            // returns one result), so there's no need for a user-facing toggle — it
            // worked regardless of the switch position, and only added confusion.
            val token = ownershipToken
            p = QrDecodePool(
                onDecoded = { payload, _ ->
                    if (ownership.isCurrent(token)) handleFrameAsync(payload, token)
                },
                multiMode = true,
            ).also { it.start() }
            decodePool = p
        }
        return p
    }

    @androidx.annotation.OptIn(androidx.camera.camera2.interop.ExperimentalCamera2Interop::class)
    private fun startCameraWithView(previewView: PreviewView) {
        val generation = ++cameraGeneration
        val cameraToken = ownershipToken
        val cameraProviderFuture = ProcessCameraProvider.getInstance(this)
        cameraProviderFuture.addListener({
            if (generation != cameraGeneration || closing.get() || !ownership.isCurrent(cameraToken)) return@addListener
            try {
                val cameraProvider = cameraProviderFuture.get()
                this.cameraProvider = cameraProvider

                val pool = ensurePool()
                val selector = CameraSelector.DEFAULT_BACK_CAMERA
                val cameraInfo = selector.filter(cameraProvider.availableCameraInfos).first()
                val c2 = runCatching {
                    Camera2CameraInfo.from(cameraInfo)
                }.getOrNull()
                availableRates = runCatching {
                    c2?.getCameraCharacteristic(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
                        ?.map { RateRange(it.lower, it.upper) }.orEmpty()
                }.getOrDefault(emptyList())
                if (availableRates.isEmpty()) {
                    availableRates = runCatching {
                        cameraInfo.supportedFrameRateRanges.map { RateRange(it.lower, it.upper) }
                    }.getOrDefault(emptyList())
                }
                val yuv = android.graphics.ImageFormat.YUV_420_888
                val durations = runCatching {
                    val config = c2?.getCameraCharacteristic(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
                    config?.getOutputSizes(yuv)?.associate { size ->
                        (size.width to size.height) to runCatching {
                            config.getOutputMinFrameDuration(yuv, size)
                        }.getOrDefault(0L)
                    }.orEmpty()
                }.getOrDefault(emptyMap())
                streamMinDurations = durations
                manualAvailable = runCatching {
                    c2?.getCameraCharacteristic(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES)
                        ?.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR) == true &&
                        c2.getCameraCharacteristic(CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE)
                            ?.contains(ScanTuning.SHORT_EXPOSURE_NS) == true &&
                        c2.getCameraCharacteristic(CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE) != null
                }.getOrDefault(false)
                val manualShort = exposureMode == ExposureMode.SHORT && heat < HeatLevel.HOT && manualAvailable
                val preferHighRes = getSharedPreferences("airferry", MODE_PRIVATE)
                    .getBoolean("prefer_high_res_scan", false)
                val normalPlans = ScanTuning.cameraModes(availableRates, durations, manualShort, preferHighRes)
                canTryHd = false
                // Match v1.2.9 (1.0) 60fps binding: try fixed [60, 60] at 1080p first,
                // then [30, 60], before falling back to HAL-advertised modes.
                val legacy60 = listOf(
                    CameraMode(1920, 1080, RateRange(60, 60)),
                    CameraMode(1920, 1080, RateRange(30, 60)),
                )
                val plans = if (!preferHighRes && heat < HeatLevel.HOT) {
                    legacy60 + normalPlans.filterNot { it in legacy60 }
                } else normalPlans
                fun bind(index: Int) {
                    if (generation != cameraGeneration || !ownership.isCurrent(cameraToken) ||
                        closing.get() || heat == HeatLevel.CRITICAL) return
                    if (index >= plans.size) {
                        updateUi { it.copy(statusText = "相机启动失败，请关闭其他相机应用后重试") }
                        return
                    }
                    val mode = plans[index]
                    try {
                        clearCameraBinding()
                        // Negotiate the preview and analysis streams together. Setting
                        // only the repeating Camera2 request can leave Preview at 30 Hz.
                        val cadence = SensorCadence()
                        val exposure = ScreenExposure().apply {
                            isoLimit = runCatching {
                                c2?.getCameraCharacteristic(CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE)
                                    ?.upper?.coerceIn(100, 1600)
                            }.getOrNull() ?: 1600
                        }
                        val useLegacy1080 = !preferHighRes && mode.width == 1920
                        val preview = Preview.Builder().apply {
                            // Keep v1.2.9's plain Preview on standard 1080p so CameraX negotiates
                            // 60fps cleanly without forcing an incompatible preview size/rate.
                            if (!useLegacy1080 && mode.width > 0) {
                                setResolutionSelector(ResolutionSelector.Builder()
                                    .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
                                    .setResolutionStrategy(ResolutionStrategy(
                                        Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER
                                    )).build())
                                mode.range?.takeIf { it.high > 30 && it in availableRates }?.let { setTargetFrameRate(Range(it.low, it.high)) }
                            }
                        }.build().also {
                            it.setSurfaceProvider(previewView.surfaceProvider)
                        }
                        val builder = ImageAnalysis.Builder()
                            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                        if (useLegacy1080) {
                            builder.setResolutionSelector(ResolutionSelector.Builder()
                                .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
                                .setResolutionStrategy(ResolutionStrategy(
                                    Size(1920, 1080),
                                    ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
                                )).build())
                        } else {
                            builder.setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
                            if (mode.width > 0) {
                                builder.setResolutionSelector(ResolutionSelector.Builder()
                                    .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
                                    .setResolutionStrategy(ResolutionStrategy(
                                        Size(mode.width, mode.height),
                                        if (mode.width > 1920) ResolutionStrategy.FALLBACK_RULE_NONE
                                        else ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER
                                    )).build())
                            }
                        }
                        // Pin the sensor frame-rate via Camera2Interop (matching v1.2.9).
                        mode.range?.takeIf { it.high > 30 && heat < HeatLevel.HOT }?.let {
                            Camera2Interop.Extender(builder).setCaptureRequestOption(
                                CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, Range(it.low, it.high))
                        }
                        Camera2Interop.Extender(builder)
                            .setSessionCaptureCallback(object : CameraCaptureSession.CaptureCallback() {
                                override fun onCaptureCompleted(
                                    session: CameraCaptureSession,
                                    request: CaptureRequest,
                                    result: TotalCaptureResult
                                ) {
                                    exposure.sensorIso = result.get(CaptureResult.SENSOR_SENSITIVITY) ?: 0
                                    exposure.shutterNs = result.get(CaptureResult.SENSOR_EXPOSURE_TIME) ?: 0L
                                    result.get(CaptureResult.SENSOR_TIMESTAMP)?.let(cadence::record)
                                }
                            })
                        val analysis = builder.build().also {
                            it.setAnalyzer(cameraExecutor, QrStreamAnalyzer(pool, exposure))
                        }
                        val cam = cameraProvider.bindToLifecycle(this, selector, preview, analysis)
                        boundCamera = cam
                        boundMode = mode
                        sensorCadence = cadence
                        screenExposure = exposure
                        shortActive = exposureMode == ExposureMode.SHORT
                        runCatching { cam.cameraControl.setZoomRatio(zoomRatio.value) }
                        previewView.setOnTouchListener { v, ev ->
                            if (ev.action == android.view.MotionEvent.ACTION_UP) {
                                val pt = previewView.meteringPointFactory.createPoint(ev.x, ev.y)
                                val action = FocusMeteringAction.Builder(pt).build()
                                runCatching { cam.cameraControl.startFocusAndMetering(action) }
                                v.performClick()
                            }
                            true
                        }
                        val states = cam.cameraInfo.cameraState
                        val observer = androidx.lifecycle.Observer<CameraState> { state ->
                            // CameraX can accept bindToLifecycle and fail later
                            // when the HAL configures the combined streams.
                            if (state.error?.code == CameraState.ERROR_STREAM_CONFIG) {
                                previewView.post {
                                    if (boundCamera === cam && boundMode === mode &&
                                        generation == cameraGeneration) {
                                        clearCameraBinding()
                                        bind(index + 1)
                                    }
                                }
                            }
                        }
                        removeCameraObserver = { states.removeObserver(observer) }
                        states.observe(this, observer)
                        applyExposureMode(cam, shortActive)
                    } catch (e: Exception) {
                        Log.w(TAG, "Camera mode $mode rejected", e)
                        bind(index + 1)
                    }
                }
                bind(0)
            } catch (e: Exception) {
                Log.e(TAG, "Camera bind failed", e)
                updateUi { it.copy(statusText = "相机启动失败，请返回重试") }
            }
        }, ContextCompat.getMainExecutor(this))
    }

    @androidx.annotation.OptIn(androidx.camera.camera2.interop.ExperimentalCamera2Interop::class)
    private fun cycleExposure() {
        exposureMode = when (exposureMode) {
            ExposureMode.ADAPTIVE -> if (manualAvailable) ExposureMode.SHORT else ExposureMode.AUTO
            ExposureMode.SHORT -> ExposureMode.AUTO
            ExposureMode.AUTO -> ExposureMode.ADAPTIVE
        }
        screenExposure.reset()
        shortActive = exposureMode == ExposureMode.SHORT
        boundCamera?.let { applyExposureMode(it, shortActive) }
        val message = when (exposureMode) {
            ExposureMode.ADAPTIVE -> "智能曝光，按码型和识别率自动调整"
            ExposureMode.SHORT -> "短曝光，自动调节 ISO"
            ExposureMode.AUTO -> "自动曝光，不切换快门模式"
        }
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    }

    private fun cycleZoom() {
        val cam = boundCamera
        val maxZ = cam?.cameraInfo?.zoomState?.value?.maxZoomRatio ?: 2.0f
        val next = when {
            zoomRatio.value < 1.3f && maxZ >= 1.5f -> 1.5f
            zoomRatio.value < 1.8f && maxZ >= 2.0f -> 2.0f
            else -> 1.0f
        }
        zoomRatio.value = next
        runCatching { cam?.cameraControl?.setZoomRatio(next) }
    }

    @androidx.annotation.OptIn(androidx.camera.camera2.interop.ExperimentalCamera2Interop::class)
    private fun applyExposureMode(camera: Camera, shortExp: Boolean) {
        try {
            val c2Control = Camera2CameraControl.from(camera.cameraControl)
            val c2Info = Camera2CameraInfo.from(camera.cameraInfo)
            val builder = CaptureRequestOptions.Builder()
            val normal = boundMode?.range
            val cap = if (heat >= HeatLevel.HOT && normal != null && normal.high > 30) {
                ScanTuning.bestRange(availableRates, 45)
                    ?: ScanTuning.bestRange(availableRates, 30)
            } else null
            val rate = cap ?: normal
            targetFps = rate?.high ?: 0
            manualSensor = false
            if (!shortExp) {
                // Keep AE active. Try -1 EV only after a bright, long-exposure stall.
                if (screenExposure.reduceAe) {
                    val state = camera.cameraInfo.exposureState
                    val step = state.exposureCompensationStep.toFloat()
                    if (state.isExposureCompensationSupported && step > 0f) {
                        val index = -kotlin.math.round(1f / step).toInt().coerceAtLeast(1)
                        builder.setCaptureRequestOption(CaptureRequest.CONTROL_AE_EXPOSURE_COMPENSATION,
                            state.exposureCompensationRange.clamp(index))
                    }
                }
                if (cap != null) {
                    builder.setCaptureRequestOption(
                        CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, Range(cap.low, cap.high)
                    )
                }
                c2Control.captureRequestOptions = builder.build()
                return
            }
            // Leave unadvertised ISP modes and fallback configuration alone.
            if (normal != null) {
                if (c2Info.getCameraCharacteristic(CameraCharacteristics.CONTROL_AE_AVAILABLE_ANTIBANDING_MODES)
                    ?.contains(CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_AUTO) == true)
                    builder.setCaptureRequestOption(CaptureRequest.CONTROL_AE_ANTIBANDING_MODE,
                        CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_AUTO)
                if (c2Info.getCameraCharacteristic(CameraCharacteristics.EDGE_AVAILABLE_EDGE_MODES)
                    ?.contains(CaptureRequest.EDGE_MODE_FAST) == true)
                    builder.setCaptureRequestOption(CaptureRequest.EDGE_MODE, CaptureRequest.EDGE_MODE_FAST)
                if (c2Info.getCameraCharacteristic(CameraCharacteristics.NOISE_REDUCTION_AVAILABLE_NOISE_REDUCTION_MODES)
                    ?.contains(CaptureRequest.NOISE_REDUCTION_MODE_FAST) == true)
                    builder.setCaptureRequestOption(CaptureRequest.NOISE_REDUCTION_MODE, CaptureRequest.NOISE_REDUCTION_MODE_FAST)
            }
            run {
                val expRange = c2Info.getCameraCharacteristic(
                    CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE
                )
                val isoRange = c2Info.getCameraCharacteristic(
                    CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE
                )
                val caps = c2Info.getCameraCharacteristic(
                    CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES
                )
                val manualOk = caps?.contains(
                    CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR
                ) == true
                if (manualOk && expRange != null && isoRange != null) {
                    // 1/400 s (2.5 ms) at ISO 400 reduces rolling-shutter cross-frame smear on 60 Hz displays.
                    // Explicitly set SENSOR_FRAME_DURATION because AE_TARGET_FPS_RANGE is ignored when AE is OFF.
                    val targetNs = ScanTuning.SHORT_EXPOSURE_NS.coerceIn(expRange.lower, expRange.upper)
                    val targetIso = screenExposure.iso.coerceIn(isoRange.lower, isoRange.upper)
                    val minDur = boundMode?.let { streamMinDurations[it.width to it.height] } ?: 0L
                    manualSensor = true
                    targetFps = ScanTuning.manualFps(heat, targetNs, minDur)
                    if (rate != null && (boundMode?.width ?: 0) > 1920) targetFps = minOf(targetFps, rate.high)
                    builder
                        .setCaptureRequestOption(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_OFF)
                        .setCaptureRequestOption(CaptureRequest.SENSOR_EXPOSURE_TIME, targetNs)
                        .setCaptureRequestOption(CaptureRequest.SENSOR_FRAME_DURATION, (1_000_000_000L / targetFps).coerceAtLeast(targetNs))
                        .setCaptureRequestOption(CaptureRequest.SENSOR_SENSITIVITY, targetIso)
                } else {
                    val aeRange = c2Info.getCameraCharacteristic(
                        CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE
                    )
                    val comp = aeRange?.let { (-2).coerceIn(it.lower, it.upper) } ?: 0
                    builder
                        .setCaptureRequestOption(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                        .setCaptureRequestOption(CaptureRequest.CONTROL_AE_EXPOSURE_COMPENSATION, comp)
                }
            }
            if (rate != null && (!manualSensor || rate.high >= 60 || heat >= HeatLevel.HOT)) builder.setCaptureRequestOption(
                CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, Range(rate.low, rate.high)
            )
            c2Control.captureRequestOptions = builder.build()
        } catch (e: Exception) {
            Log.w(TAG, "applyExposureMode($shortExp) failed", e)
        }
    }

    /** Written by the ingest thread (throttle), reset by the main thread
     *  (resetUi). Volatile so neither side ever reads a stale timestamp. */
    @Volatile
    private var lastUiUpdate = 0L

    /** Main-thread flag; volatile for the camera-restart paths. */
    @Volatile
    private var foreground = false
    /** Once recovery completes, stop feeding the native receiver so the
     *  main-thread assemble() (a `&` borrow) can't race a worker ingest (`&mut`). */
    private val ingestStopped = AtomicBoolean(false)

    /**
     * Pure-data snapshot produced on a decode-worker thread and handed to the
     * main thread. Keeping every JNI / JSON / RaptorQ step off the main thread is
     * what lets the receiver keep up with the camera — the heavy ingest chain
     * runs on the [QrDecodePool]'s serialized ingest path, and only the throttled
     * UI snapshot is posted to the main thread.
     */
    private data class FrameSnapshot(
        val progress: ReceiverSessionManager.Progress,
        val fileName: String,
        val fileSize: Long,
        /** Real compressed size (whole compressed stream for segmented). */
        val compressedSize: Long,
        /** Zero-based current segment index (0 when not segmented). */
        val segmentIndex: Int,
        /** Total segment count (1 when not segmented). */
        val segmentCount: Int,
        /** v1-magic frames rejected; > 0 ⇒ peer runs protocol 1 (F2 hint). */
        val legacyPeerFrames: Int = 0,
        /** Pre-meta total estimate, computed on the worker under the ingest
         * lock — calling into JNI from the main thread would race worker
         * ingests (`&` vs `&mut` on the same native session). */
        val estimatedTotalSymbols: Int = 0,
        /** Wire symbol size T as last seen on the worker (display only). */
        val symbolSize: Int = 1024
    )

    /**
     * Restore the newest usable journal under the scanner lease and ingest
     * lock. Unavailable candidates remain on disk and do not hide older work.
     */
    private fun tryResumeFromLedger() {
        val root = Af2TransferStorage.root(filesDir)
        try {
            Af2LedgerStore.sweepOrphanPartials(root)
        } catch (e: Exception) {
            Log.w(TAG, "resume orphan sweep failed", e)
        }
        val attempted = mutableSetOf<String>()
        while (true) {
            val led = try {
                Af2LedgerStore.loadMostRecent(root, attempted)
            } catch (e: Exception) {
                Log.w(TAG, "ledger scan failed", e); null
            } ?: return
            if (!attempted.add(led.transferIdHex)) return
            val spillFile = java.io.File(root, "af2-${led.transferIdHex}.partial")
            // Pre-filter before the native resume: a committed bit always has
            // its spill bytes on disk (the journal commit follows
            // pwrite+fsync), so an index whose canonical range starts beyond
            // the spill file is obviously bogus (truncated/spill-loss) and
            // must not poison the native chunk ledger. Anything borderline
            // survives and is re-verified against the Manifest once it is in.
            val crs = led.chunkRawSize.toLong().coerceAtLeast(1)
            val spillLen = if (spillFile.isFile) spillFile.length() else 0L
            val maxIndex = if (spillLen > 0) {
                ((spillLen - 1) / crs).coerceAtMost(131_071L).toInt()
            } else {
                -1
            }
            val resumeIndices = led.completedIndices.filter { it in 0..maxIndex }.toIntArray()
            if (!spillFile.isFile || !session.resume(led.rootFrameBytes, resumeIndices)) {
                // A failed resume is not proof that the persisted bytes are
                // disposable (the bridge or storage may be temporarily unavailable).
                continue
            }
            val resumed = session.snapshot()
            if (
                resumed.transferIdHex != led.transferIdHex ||
                resumed.chunkRawSize != led.chunkRawSize ||
                resumed.chunkCount <= 0
            ) {
                // The ROOT, not the JSON header, owns identity and geometry.
                // Reset the now-locked native receiver before trying an older
                // candidate; otherwise every later resume would be rejected.
                session.destroy()
                session = newReceiver()
                continue
            }
            val completed = resumeIndices.filter { it < resumed.chunkCount }.toIntArray()
            ledger = led
            chunkSpill = ChunkSpillStore(root, led.transferIdHex)
            chunkSpill?.markResumed(completed)
            pendingReverify = completed.toMutableSet()
            Log.i(TAG, "resumed transfer ${led.transferIdHex} with ${completed.size} chunks")
            return
        }
    }

    /**
     * §12 reopen re-verification: once the Manifest is in, every resumed
     * completed bit is checked against the spill bytes via the core's
     * manifest-bound verify_chunk; failures are invalidated (the sender's
     * next epoch re-supplies them) instead of being discovered at publish.
     */
    private fun reverifyResumedChunks(drain: Boolean) {
        val pend = pendingReverify ?: return
        // A full spill scan under the ingest lock would drop the first several
        // windows after a large resume. Interleave a single chunk per UI tick.
        val now = android.os.SystemClock.elapsedRealtime()
        if (!drain && now < nextReverifyMs) return
        nextReverifyMs = now + 150
        val led = ledger ?: return
        val spill = chunkSpill ?: return
        val snap = session.snapshot()
        if (!snap.metaConfirmed || snap.chunkRawSize <= 0) return
        val crs = snap.chunkRawSize.toLong()
        val iter = pend.iterator()
        while (iter.hasNext()) {
            val i = iter.next()
            val off = i.toLong() * crs
            val len = (snap.totalRawSize - off).coerceIn(0, crs)
            val bytes = spill.readRange(off, len)
            iter.remove()
            if (bytes == null || !session.verifyChunk(i, bytes)) {
                // resume() already marked this index complete in the native
                // chunk ledger. A missing/short spill range cannot repair
                // itself while that bit remains set: replayed chunk META is
                // dropped as already done. Invalidate immediately so the next
                // sender epoch can actually re-supply it.
                session.invalidateChunk(i)
                spill.invalidate(i)
                led.invalidate(i)
                Log.w(TAG, "resumed chunk $i missing/corrupt; invalidated for re-supply")
                break
            }
            if (!drain) break
        }
        if (pend.isEmpty()) pendingReverify = null
    }

    /** Ingest-thread entry (serialized by the pool): heavy work here, post a snapshot. */
    private fun handleFrameAsync(payload: ByteArray, token: Long) {
        // After completion, drop further frames: the main thread is (or will be)
        // calling assemble() on the receiver, which must not run concurrently
        // with another ingest. This runs under the pool's ingest lock, so the
        // check+ingest+stop sequence is atomic w.r.t. other workers.
        if (closing.get() || !receiverReady.get() || ingestStopped.get()) return
        // ingest() returns a lightweight status (no JSON) so the per-frame path
        // stays cheap; the full progress is fetched only on the throttled UI tick.
        val status = session.ingest(payload) ?: return
        novelSymbols = status.receivedSymbols.toLong()

        // Bounded-memory ledger: spill + evict the chunk this frame completed so
        // native memory stays O(chunk) instead of O(whole object). The same
        // serialized ingest thread drains it, so no extra synchronization.
        if (status.relocked) {
            waitPendingSpillCommits()
            chunkSpill?.close()
            chunkSpill = null
            ledger?.close()
            ledger = null
            pendingReverify = null
            manifestDecodedLatch = false
        }
        if (status.manifestReady) {
            manifestDecodedLatch = true
            nextReverifyMs = 0
        }
        try {
            if (manifestDecodedLatch && pendingReverify != null) {
                reverifyResumedChunks(status.complete)
            }
            if (status.chunkReady) {
                val snap = session.snapshot()
                if (
                    snap.transferIdHex.isEmpty() ||
                    snap.chunkRawSize <= 0 ||
                    snap.rootFrameBytes.isEmpty()
                ) {
                    throw java.io.IOException("AF2 snapshot unavailable for completed chunk")
                }
                val chunkIdx = session.lastChunkIndex()
                val chunkBytes = if (chunkIdx >= 0) session.takeChunk(chunkIdx) else null
                if (chunkBytes == null) {
                    throw java.io.IOException("completed AF2 chunk could not be drained")
                }
                val led = ledger ?: Af2LedgerStore.create(
                    Af2TransferStorage.root(filesDir), snap.transferIdHex, snap.chunkRawSize, snap.rootFrameBytes
                ).also { ledger = it }
                val spill = chunkSpill ?: ChunkSpillStore(
                    Af2TransferStorage.root(filesDir), snap.transferIdHex, fresh = true
                ).also { chunkSpill = it }
                val crs = snap.chunkRawSize
                commitSem.acquire()
                try {
                    commitExecutor.execute {
                        try {
                            spill.write(chunkIdx, crs, chunkBytes)
                            led.commit(chunkIdx)
                        } catch (e: Exception) {
                            runCatching { decodePool?.runExclusive { if (ownership.isCurrent(token)) session.invalidateChunk(chunkIdx) } }
                            ingestStopped.set(true)
                            Log.e(TAG, "async chunk spill failed; reception paused", e)
                            runOnUiThread {
                                Toast.makeText(
                                    this,
                                    "临时存储写入失败，接收已暂停。请释放存储空间后重新接收。",
                                    Toast.LENGTH_LONG,
                                ).show()
                            }
                        } finally {
                            commitSem.release()
                        }
                    }
                } catch (e: Throwable) {
                    commitSem.release()
                    throw e
                }
            }
        } catch (e: Exception) {
            // Do not continue decoding into an ever-growing native fallback
            // when durable storage or the snapshot/drain bridge fails. The
            // just-completed chunk remains resident for diagnosis/restart.
            ingestStopped.set(true)
            Log.e(TAG, "chunk spill failed; reception paused", e)
            runOnUiThread {
                Toast.makeText(
                    this,
                    "临时存储写入失败，接收已暂停。请释放存储空间后重新接收。",
                    Toast.LENGTH_LONG,
                ).show()
            }
            return
        }

        // UI refresh throttle: ~7 Hz is plenty for a progress bar, and keeps the
        // main thread free. Only the completion-eligible frame (complete AND
        // Manifest decoded) bypasses the throttle — in the "all chunks done but
        // Manifest pending" window every frame re-announces complete=true, and
        // letting those through would run the full progress+snapshot JNI/JSON
        // chain at camera fps and starve symbol ingest.
        val now = android.os.SystemClock.elapsedRealtime()
        val uiInterval = if (heat == HeatLevel.NORMAL) 150L else 350L
        if (status.complete) {
            if (!manifestDecodedLatch && now - lastUiUpdate < uiInterval) return
        } else if (now - lastUiUpdate < uiInterval) {
            return
        }
        lastUiUpdate = now

        // On the UI tick (or completion), pull the full progress snapshot. This
        // is the only place the JSON is parsed — not every frame.
        val progress = session.progress() ?: return
        if (progress.missingBytes > 0 && !progress.complete) {
            ingestStopped.set(true)
            val message = "存储不足，至少还需 " + formatSize(progress.missingBytes) + "。请释放空间后返回扫码。"
            runOnUiThread {
                if (!closing.get() && ownership.isCurrent(token)) {
                    updateUi { it.copy(statusText = message) }
                    Toast.makeText(this, message, Toast.LENGTH_LONG).show()
                }
            }
            return
        }

        // Read file metadata from session (JNI) — keep on this background thread.
        val fn = if (session.isInitialized) session.fileName() else ""
        val fs = if (session.isInitialized) session.fileSize() else 0L
        // Size display: in AF2 the snapshot reports ONE total raw size for the
        // whole content regardless of chunk count; the segment* shims below map
        // to chunk count / total raw size (no per-segment child sessions).
        val segmented = session.isInitialized && session.isSegmented()
        val cs = if (session.isInitialized) {
            if (segmented) session.rootOriginalSize() else session.compressedSize()
        } else {
            0L
        }
        val segIdx = if (segmented) session.segmentIndex() else 0
        val segCount = if (segmented) session.segmentCount() else 1
        val legacy = if (!progress.metaConfirmed && session.isInitialized) session.snapshot().legacyPeerFrames else 0

        // Completion requires the decoded Manifest: the core may report all
        // chunks done BEFORE the Manifest object is recovered (single small
        // chunk racing the manifest interleave; also every §12 resume whose
        // ledger already holds every chunk). Staging then has no entry table
        // (and verify_chunk fails without the Manifest), which used to abort
        // with "块校验失败" and discard a fully received transfer. Keep
        // ingesting instead — the recurring MANIFEST META + interleave symbols
        // decode it, and every later frame re-announces complete=true.
        val manifestDecoded = manifestDecodedLatch
        // Reverification above may have invalidated the final completion bit.
        val completionEligible = status.complete && progress.complete && manifestDecoded &&
            pendingReverify.isNullOrEmpty()
        val displayProgress =
            if (progress.complete && !completionEligible) progress.copy(complete = false) else progress
        val snapshot = FrameSnapshot(
            displayProgress, fn, fs, cs, segIdx, segCount, legacy,
            estimatedTotalSymbols = session.getEstimatedTotalSymbols(),
            symbolSize = session.symbolSizeBytes()
        )
        if (completionEligible) {
            // Block any further ingest before the completion path (assemble +
            // file I/O + Activity start) runs on the main thread.
            ingestStopped.set(true)
            runOnUiThread {
                if (ownership.isCurrent(token)) applySnapshot(snapshot, handleCompletion = true)
            }
        } else {
            runOnUiThread {
                if (ownership.isCurrent(token)) applySnapshot(snapshot, handleCompletion = false)
            }
        }
    }

    /** Main-thread only: apply the precomputed snapshot to Compose state. */
    private fun applySnapshot(s: FrameSnapshot, handleCompletion: Boolean) {
        if (closing.get()) return
        val progress = s.progress
        // Discarded equations and control symbols must not inflate progress.
        val pct = when {
            progress.complete -> 100
            progress.metaConfirmed || progress.totalSymbols > 0 -> {
                if (progress.totalSymbols > 0) {
                    // Widen before scaling: receivedSymbols is an Int and
                    // `× 100` wraps negative past ~21.5M symbols, which the
                    // clamp then pins to 0% for the rest of a large transfer.
                    (progress.usefulSymbols.toLong() * 100 / progress.totalSymbols)
                        .coerceIn(0L, 99L).toInt()
                } else {
                    0
                }
            }
            // Cache mode: no confirmed total yet. Estimate from the first frame's
            // total_symbols (advisory only) and cap at 15% — the descriptor may
            // later reveal a larger total, so don't over-promise early.
            progress.receivedSymbols > 0 -> {
                val estimated = s.estimatedTotalSymbols
                if (estimated > 0) {
                    (progress.receivedSymbols.toLong() * 100 / estimated)
                        .coerceIn(0L, 15L).toInt()
                } else {
                    0
                }
            }
            else -> 0
        }
        val statusMsg = when {
            progress.complete -> "文件恢复完成"
            s.legacyPeerFrames > 0 ->
                "检测到旧版 v1 协议二维码（已拒 ${s.legacyPeerFrames} 帧），请将发送端升级到 AF2 版本"
            !progress.metaConfirmed && progress.receivedSymbols > 0 ->
                "正在同步… 已缓存 ${progress.receivedSymbols} 符号 (~$pct%)"
            progress.totalSymbols == 0 -> "等待传输码…"
            progress.receivedSymbols > 0 && progress.decodedBlocks == 0 ->
                "接收中… ${progress.receivedSymbols}/${progress.totalSymbols} 符号 (等待解码)"
            else -> "恢复中… $pct%"
        } + (if (s.legacyPeerFrames == 0 && !progress.complete && progress.totalBlocks > 1 &&
            progress.firstMissingChunk in 0 until progress.totalBlocks
        ) " · 首个缺块 ${progress.firstMissingChunk + 1}" else "") +
            (if (!progress.complete && progress.observedSenderChunk >= 0) " · 发送第 ${progress.observedSenderChunk + 1} 块" else "") +
            (if (!progress.complete && progress.senderEpoch > 1) " · 第 ${progress.senderEpoch} 轮补发" else "")
        // Sliding-window rates: decode symbols/s + wire bytes/s over RATE_WINDOW_MS.
        // UI ticks are already throttled (~7 Hz), so each sample is a fresh point;
        // prune anything older than the window and derive Δcount/Δt.
        val pool = decodePool
        val nowMs = android.os.SystemClock.elapsedRealtime()
        // Rate math uses ≥1 so early pre-descriptor ticks don't div0; samples
        // store symbol counts so a late real symbolSize never rewrites history.
        // Read from the snapshot (worker-produced), NOT `session` — the main
        // thread must not call into the native session concurrently with
        // worker ingests.
        val symbolSize = s.symbolSize.coerceAtLeast(1)
        val receivedNow = progress.receivedSymbols.toLong().coerceAtLeast(0)
        val decodedNow = pool?.decodedCount() ?: 0L
        if (progress.complete) {
            // Freeze at 0 once done — final tick would otherwise show the last
            // non-zero window forever on the completed card.
            decodePerSec = 0
            recentWireBps = 0L
            rateSamples.clear()
        } else if (receivedNow > 0L || decodedNow > 0L) {
            rateSamples.addLast(RateSample(nowMs, decodedNow, receivedNow))
            while (rateSamples.size > 1 && nowMs - rateSamples.first().tMs > RATE_WINDOW_MS) {
                rateSamples.removeFirst()
            }
            if (rateSamples.size >= 2) {
                val oldest = rateSamples.first()
                val newest = rateSamples.last()
                val dt = newest.tMs - oldest.tMs
                // Need a short baseline so a single tick doesn't explode the rate.
                if (dt >= RATE_MIN_DT_MS) {
                    decodePerSec = (((newest.decoded - oldest.decoded) * 1000L) / dt)
                        .toInt().coerceAtLeast(0)
                    val dSym = (newest.receivedSymbols - oldest.receivedSymbols).coerceAtLeast(0L)
                    recentWireBps = ((dSym * symbolSize * 1000L) / dt).coerceAtLeast(0L)
                }
            } else {
                // Window collapsed (e.g. long stall then one fresh tick) — don't
                // keep showing a stale non-zero rate from before the gap.
                decodePerSec = 0
                recentWireBps = 0L
            }
        }
        val droppedTotal = pool?.droppedCount() ?: 0L

        // Start the transfer timer on first symbol receipt.
        if (progress.totalSymbols > 0 && transferStartMs == 0L) {
            transferStartMs = nowMs
        }
        val elapsedMs = if (transferStartMs > 0) nowMs - transferStartMs else 0L

        updateUi {
            it.copy(
                progressPct = pct,
                // `receivedSymbols` also counts Manifest symbols and FEC
                // repairs, while `totalSymbols` is the source-symbol estimate
                // — the raw pair routinely reads past 100% ("2100 / 2048"),
                // which users read as "接收超过了源文件". Clamp the DISPLAY
                // at the estimate; the raw count still drives the rate window.
                receivedSymbols = if (progress.totalSymbols > 0)
                    progress.usefulSymbols.coerceAtMost(progress.totalSymbols)
                else progress.receivedSymbols,
                totalSymbols = progress.totalSymbols,
                decodedBlocks = progress.decodedBlocks,
                totalBlocks = progress.totalBlocks,
                lossPct = (progress.lossRatio * 100).toInt(),
                framesSeen = progress.framesSeen,
                decodePerSec = decodePerSec,
                framesDropped = droppedTotal,
                fileName = s.fileName,
                fileSize = s.fileSize,
                compressedSize = s.compressedSize,
                segmentIndex = s.segmentIndex,
                segmentCount = s.segmentCount,
                statusText = statusMsg,
                recoveryInfo = when {
                    progress.stagingSpaceLow -> "保存空间可能不足，请及时清理。"
                    progress.storageFaults > 0 || progress.evictions > 0 -> "缓存不足，请从首个缺块补播。"
                    progress.restoredSymbols > 0 -> "已恢复 ${progress.restoredSymbols} 个符号"
                    progress.totalBlocks > 4 && progress.scratchBytes == 0L -> "临时缓存不足，建议使用强恢复档。"
                    progress.checkpointBytes > 0 -> "支持分块内续收"
                    else -> ""
                },
                complete = progress.complete,
                transferElapsedMs = elapsedMs,
                symbolSize = symbolSize,
                recentWireBps = recentWireBps,
            )
        }

        if (handleCompletion && progress.complete) {
            // Enqueue FIRST: the ticket owns the completion state from this
            // instant. Reading decodePool before enqueueing left a window
            // where a null pool (torn-down screen) silently dropped the
            // completion — publication stayed Idle forever with the transfer
            // fully received. With the ticket in hand, a missing pool fails
            // retryably instead of losing the completion.
            val ticket = publication.enqueue() ?: return
            val poolAtEnqueue = decodePool
            if (poolAtEnqueue == null) {
                publication.fail(ticket, retry = true)
                return
            }
            val token = ownershipToken
            ioExecutor.execute {
                // A stopped generation may leave before dispatch. Its durable
                // journal, not an old UI callback, is the next owner's source.
                if (closing.get() || !ownership.isCurrent(token)) {
                    publication.fail(ticket, retry = true)
                    return@execute
                }
                recoveryActive.set(true)
                // P1-3: the ticket must NEVER be left `Queued` — the static
                // ReceivePublication would then block every later completion
                // (blocksIngest) until the process restarts. Track settlement
                // and force-fail in `finally` for any exit path, including
                // non-OOM Errors that slip past the catches below.
                var ticketSettled = false
                try {
                    var result: Intent? = null
                    poolAtEnqueue.runExclusive { result = recoverAndStage(s.fileName) }
                    if (result != null) {
                        publication.finish(ticket, result!!)
                        ticketSettled = true
                        runOnUiThread { showPublishedResult() }
                    } else {
                        publication.fail(ticket, retry = true)
                        ticketSettled = true
                    }
                } catch (e: Exception) {
                    val retry = e is RecoveryPublicationException && !e.durableStage
                    // P1-1: settle ingest/UI ONLY when this ticket still owned
                    // the publication. A 重扫 (publication.reset) invalidates
                    // the ticket while this recovery is in flight — a stale
                    // task must never pause ingest or toast "恢复失败" over
                    // the fresh session it no longer belongs to.
                    val owned = publication.fail(ticket, retry)
                    ticketSettled = true
                    if (owned) {
                        ingestStopped.set(!retry)
                        clearRecoveryStage()
                    }
                    Log.e(TAG, "recovery failed; breakpoint retained", e)
                    if (owned) {
                        runOnUiThread {
                            if (!closing.get() && ownership.isCurrent(token)) {
                                updateUi { it.copy(statusText = "恢复失败，断点已保留。返回扫码可重试，重扫会放弃当前任务。") }
                                Toast.makeText(this, e.message ?: "保存接收内容失败", Toast.LENGTH_LONG).show()
                            }
                        }
                    }
                } catch (e: OutOfMemoryError) {
                    // P1-1: same stale-ticket gate as the Exception path.
                    val owned = publication.fail(ticket)
                    ticketSettled = true
                    if (owned) {
                        ingestStopped.set(true)
                        clearRecoveryStage()
                    }
                    Log.e(TAG, "recoverAndStage OOM; breakpoint retained", e)
                } catch (t: Throwable) {
                    // P1-3: any other Error (UnsatisfiedLinkError,
                    // StackOverflowError, …) used to escape both catches and
                    // strand the ticket in `Queued` forever. Retryable like
                    // the transient-failure path — the durable journal keeps
                    // the breakpoint.
                    // P1-1: only the owning ticket may pause ingest / toast.
                    val owned = runCatching { publication.fail(ticket, retry = true) }.getOrDefault(false)
                    ticketSettled = true
                    if (owned) {
                        ingestStopped.set(true)
                        clearRecoveryStage()
                    }
                    Log.e(TAG, "recovery failed (fatal); breakpoint retained", t)
                    if (owned) {
                        runOnUiThread {
                            if (!closing.get() && ownership.isCurrent(token)) {
                                updateUi { it.copy(statusText = "恢复失败，断点已保留。返回扫码可重试，重扫会放弃当前任务。") }
                                Toast.makeText(this, t.message ?: "保存接收内容失败", Toast.LENGTH_LONG).show()
                            }
                        }
                    }
                } finally {
                    if (!ticketSettled) {
                        // Hard guarantee: even if a catch handler itself died
                        // (e.g. an Error inside clearRecoveryStage), the
                        // ticket can never stay `Queued`. P1-1: the force-fail
                        // only applies while the ticket is still owned; a
                        // reset-invalidated ticket is left to its successor.
                        if (publication.isOwned(ticket)) {
                            runCatching { publication.fail(ticket, retry = true) }
                            Log.e(TAG, "recovery dispatch exited without settling the publication ticket")
                        }
                    }
                    recoveryActive.set(false)
                }
            }
        }
    }

    /**
     * Assemble the recovered AF2 Canonical Content Stream and stage entries to
     * disk based on the Manifest entry table (kind = text / file / bundle).
     * Runs on a background thread under the decode pool's ingest lock.
     */
    private fun waitPendingSpillCommits() {
        runCatching { commitExecutor.submit {}.get() }
    }

    private fun recoverAndStage(displayName: String): Intent? {
        waitPendingSpillCommits()
        val intent = stageFromLedger(displayName)
        if (intent != null) {
            // Entries are in ContentStore now — the spill AND its ledger
            // journal have been consumed.
            session.discardEquations()
            chunkSpill?.discard()
            chunkSpill = null
            ledger?.discard()
            ledger = null
            pendingReverify = null
        }
        return intent
    }

    private fun stageFromLedger(displayName: String): Intent? {
        updateRecoveryStage("正在组装数据…")
        // Give every recovery pass its own directory. A previous index-commit
        // failure can leave the only complete forensic/retry copy here; wiping
        // one shared directory at the next scan silently destroyed that copy.
        val stageRoot = java.io.File(cacheDir, "af2-entry-stage")
        val stageDir = com.airferry.app.scan.PendingRecoveryStore.createStageDirectory(cacheDir)
        var preserveRecoveryStage = false
        fun markRecoveryStagePreserved(
            requests: List<com.airferry.app.scan.ContentStore.PutFileRequest>,
        ) {
            if (preserveRecoveryStage) return
            try {
                com.airferry.app.scan.PendingRecoveryStore.persist(stageDir, requests)
                preserveRecoveryStage = true
            } catch (e: Exception) {
                throw RecoveryPublicationException(
                    "无法持久化接收文件的待提交标记: ${stageDir.absolutePath}",
                    durableStage = false,
                    cause = e,
                )
            }
        }
        fun releaseRecoveryStage() {
            preserveRecoveryStage = false
            try {
                java.io.File(
                    stageDir,
                    com.airferry.app.scan.PendingRecoveryStore.MANIFEST_NAME,
                ).delete()
            } catch (_: Exception) {}
        }
        try {
        val snapshot = session.snapshot(fresh = true)
        com.airferry.app.scan.ReceiverSnapshotPolicy.requirePublishable(snapshot)

        // Prefer the on-disk chunk spill: every completed chunk was pwrite'd
        // there (and evicted from native memory) as it arrived, so slicing
        // entries from the file keeps peak memory at one entry instead of the
        // whole canonical stream. Fall back to the in-memory assemble for
        // sessions that completed without a spill (defensive).
        val spill = chunkSpill
        val spillUsable =
            spill != null && snapshot.totalRawSize > 0 && snapshot.chunkCount > 0
        val stream: ByteArray? = if (spillUsable) null else {
            // Defensive in-memory fallback (sessions that completed without a
            // spill): refuse sizes that cannot ever fit a ByteArray —
            // attempting the allocation would OOM-crash the process instead
            // of degrading. Guide the user to re-receive instead.
            if (snapshot.totalRawSize > MAX_INMEMORY_ASSEMBLE_BYTES) {
                throw IllegalStateException(
                    "内容过大（${formatSize(snapshot.totalRawSize)}），超出内存组装上限 " +
                        "${formatSize(MAX_INMEMORY_ASSEMBLE_BYTES)}，无法在此设备完成组装；" +
                        "请返回扫码页点「重扫」重新接收"
                )
            }
            session.assemble()
        }
        if (stream == null && !spillUsable) {
            clearRecoveryStage()
            if (session.isComplete()) {
                runOnUiThread {
                    Toast.makeText(this, "恢复失败: 数据组装失败", Toast.LENGTH_LONG).show()
                }
            }
            return null
        }

        // ── §11/§13 integrity gates before any entry is materialized ──
        if (spillUsable) {
            // Every completed chunk is re-checked against the Manifest hash
            // table, while the same bounded chunk buffer is fed into the
            // incremental §13 ⑧⑨ verifier. This preserves entry hashes,
            // strict UTF-8 and Content ID verification for arbitrarily large
            // transfers without ever constructing the whole stream.
            if (!session.finalVerifyBegin()) {
                throw IllegalStateException("最终校验初始化失败，请对准二维码重新接收")
            }
            val crs = snapshot.chunkRawSize.toLong().coerceAtLeast(1)
            val badChunks = ArrayList<Int>()
            var finalVerifyUsable = true
            for (i in 0 until snapshot.chunkCount) {
                val off = i.toLong() * crs
                val len = (snapshot.totalRawSize - off).coerceIn(0, crs)
                var bytes = if (spill!!.hasChunk(i)) spill.readRange(off, len) else null
                if (bytes == null) {
                    // A failed spill write deliberately leaves the native chunk
                    // resident. Repair that one range before staging. This also
                    // handles the final-chunk fsync failure case where the spill
                    // file is shorter than total_raw_size but earlier chunks have
                    // already been evicted from native memory.
                    bytes = session.assembleChunk(i)
                    if (bytes != null) {
                        spill.write(i, snapshot.chunkRawSize, bytes)
                    } else {
                        // Crash gap: bytes may have reached disk before the
                        // journal commit. Read as a last resort; the Manifest
                        // hash gate below decides whether they are trustworthy.
                        bytes = spill.readRange(off, len)
                    }
                }
                if (bytes == null) {
                    session.invalidateChunk(i)
                    spill.invalidate(i)
                    ledger?.invalidate(i)
                    badChunks.add(i)
                    finalVerifyUsable = false
                    continue
                }
                if (!session.verifyChunk(i, bytes)) {
                    // Local corruption in ONE chunk must not cost the whole
                    // transfer: invalidate just this chunk and keep every other
                    // verified chunk plus the spill/ledger. The sender's next
                    // epoch re-supplies exactly this chunk; throwing here would
                    // trigger a full resetReceiverAfterRecoveryFailure and a
                    // complete re-receive.
                    session.invalidateChunk(i)
                    spill.invalidate(i)
                    // Persist the same invalidation. If the app exits before
                    // the sender re-supplies this chunk, §12 resume must not
                    // resurrect the corrupt spill range as completed.
                    ledger?.invalidate(i)
                    badChunks.add(i)
                    // Incremental final verification requires one contiguous
                    // canonical stream. Once a chunk is skipped, feeding any
                    // later chunk would shift the verifier's logical position
                    // and can turn a local spill corruption into a false
                    // entry-hash/UTF-8 failure followed by a full receiver reset.
                    finalVerifyUsable = false
                    continue
                }
                if (finalVerifyUsable && !session.finalVerifyFeed(bytes)) {
                    throw IllegalStateException("最终校验失败，请对准二维码重新接收")
                }
            }
            if (badChunks.isNotEmpty()) {
                // Drop the completion latches so ingest resumes; the transfer
                // re-completes once the re-supplied chunks arrive and staging
                // retries from the still-intact spill.
                ingestStopped.set(false)
                clearRecoveryStage()
                Log.w(TAG, "spill re-verify failed for chunks $badChunks; awaiting re-supply")
                return null
            }
            if (!session.finalVerifyFinish()) {
                throw IllegalStateException("最终校验失败，请对准二维码重新接收")
            }
        } else if (stream != null && !session.verifyFinalStream(stream)) {
            throw IllegalStateException("最终校验失败，请对准二维码重新接收")
        }

        val nonDirEntries = snapshot.entries.filter { it.kind != 3 } // 3 = DIRECTORY
        val store = com.airferry.app.scan.ContentStore
        val recoveryKey = ledger
            ?.takeIf { it.transferIdHex == snapshot.transferIdHex }
            ?.recoveryId
            ?.takeIf { it.isNotBlank() }
            ?: snapshot.transferIdHex.ifBlank { snapshot.contentIdHex }
        require(recoveryKey.isNotBlank()) { "恢复快照缺少 AF2 传输标识" }
        fun stableEntryId(ordinal: Int) = "af2-$recoveryKey-$ordinal"

        // Manifest offsets/sizes are u64 and cannot be trusted: bounds-check in
        // the Long domain before narrowing to Int, so a bogus entry degrades to
        // empty bytes instead of wrapping into a wrong slice. Reads come from
        // the spill file when usable, else from the in-memory stream.
        fun sliceAt(off: Long, sz: Long): ByteArray {
            if (spillUsable) {
                return spill!!.readRange(off, sz) ?: ByteArray(0)
            }
            val st = stream!!
            val streamSize = st.size.toLong()
            return if (off >= 0 && sz >= 0 && off <= streamSize && sz <= streamSize - off &&
                off <= Int.MAX_VALUE && sz <= Int.MAX_VALUE
            ) st.copyOfRange(off.toInt(), (off + sz).toInt()) else ByteArray(0)
        }

        fun stageRangeToTemp(off: Long, sz: Long, name: String): Pair<java.io.File, String?> {
            require(off >= 0 && sz >= 0 && off <= snapshot.totalRawSize &&
                sz <= snapshot.totalRawSize - off) { "Manifest entry range out of bounds" }
            val temp = java.io.File(stageDir, "${java.util.UUID.randomUUID()}.partial")
            var computedSha: String? = null
            if (spillUsable) {
                if (!spill!!.copyRangeToFile(off, sz, temp) { computedSha = it }) {
                    throw java.io.IOException("无法从恢复缓存写出文件: $name")
                }
            } else {
                val bytes = sliceAt(off, sz)
                if (bytes.size.toLong() != sz) {
                    throw java.io.IOException("恢复文件范围不完整: $name")
                }
                val md = java.security.MessageDigest.getInstance("SHA-256")
                md.update(bytes)
                computedSha = md.digest().joinToString("") { "%02x".format(it) }
                java.io.FileOutputStream(temp).use { output ->
                    output.write(bytes)
                    output.fd.sync()
                }
            }
            return temp to computedSha
        }

        // Persist one Manifest entry through a complete staged file. The spill
        // path remains bounded-memory; the defensive in-memory fallback also
        // gains a durable retry/forensic copy if index publication fails.
        fun putRange(
            off: Long,
            sz: Long,
            name: String,
            kind: String,
            bundleId: String? = null,
            bundleTitle: String? = null,
        ): com.airferry.app.scan.ContentStore.PutResult {
            val (temp, shaHex) = stageRangeToTemp(off, sz, name)
            val request = com.airferry.app.scan.ContentStore.PutFileRequest(
                name, temp,
                crcUnknown = true, kind = kind,
                bundleId = bundleId, bundleTitle = bundleTitle,
                expectedSize = sz,
                stableEntryId = stableEntryId(0),
                expectedSha256Hex = shaHex,
            )
            markRecoveryStagePreserved(listOf(request))
            return try {
                val result = store.putFileBatch(this, listOf(request)).single()
                releaseRecoveryStage()
                result
            } catch (e: Exception) {
                // Copy-before-index publication leaves this complete source in
                // place. Keep its durable marker for startup recovery/forensics.
                throw RecoveryPublicationException(
                    "接收历史提交失败；文件已保留在 ${temp.absolutePath}: ${e.message}",
                    durableStage = true,
                    cause = e,
                )
            }
        }

        // ── Single UTF8_TEXT entry → text view (AF2 kind, no magic sniffing) ──
        if (nonDirEntries.size == 1 && nonDirEntries[0].kind == 2) {
            val e0 = nonDirEntries[0]
            val textName = e0.savePath.ifEmpty { e0.path.ifEmpty { TEXT_RECEIVED_NAME } }
            val textBytes = if (com.airferry.app.scan.TextLike.fitsTextUi(e0.size))
                sliceAt(e0.offset, e0.size) else null
            val text = textBytes?.let { com.airferry.app.scan.TextLike.decodeUtf8Strict(it) }

            if (text != null) {
                updateRecoveryStage("正在保存文字…")
                val put = putRange(e0.offset, e0.size, textName, "text")
                clearRecoveryStage()
                return Intent(this, ReceiveTextActivity::class.java).apply {
                    putExtra("FILE_PATH", put.path.absolutePath)
                    putExtra("FILE_NAME", textName)
                    putExtra("ENTRY_ID", put.entry.id)
                    putExtra("CRC32_UNKNOWN", true)
                }
            }
            // Oversized or invalid UTF-8 → ordinary .txt file.
            updateRecoveryStage("正在保存文件…")
            val put = putRange(e0.offset, e0.size, textName, "file")
            clearRecoveryStage()
            return Intent(this, ReceiveDetailActivity::class.java).apply {
                putExtra("FILE_PATH", put.path.absolutePath)
                putExtra("FILE_SIZE", e0.size)
                putExtra("FILE_NAME", textName)
                putExtra("ENTRY_ID", put.entry.id)
                putExtra("CRC32_UNKNOWN", true)
                putExtra("RESAVE", true)
            }
        }

        // ── Multiple entries → bundle, one ContentStore entry per member ──
        if (nonDirEntries.size > 1) {
            val totalFiles = nonDirEntries.size
            val ts = java.text.SimpleDateFormat("MMdd_HHmmss", java.util.Locale.getDefault())
                .format(java.util.Date())
            // Transfer-derived keys make the index commit idempotent. If the
            // process dies after SaveIndex but before the resume ledger is
            // deleted, the next recovery returns these entries instead of
            // appending a duplicate bundle.
            val bundleId = "af2-$recoveryKey"
            val bundleTitle = "发送_$ts"
            updateRecoveryStage("正在保存 $totalFiles 个文件…")
            // Stage-then-commit: every member is materialized first and the
            // whole bundle enters history with a single index write, so a
            // mid-bundle disk failure cannot leave a truncated bundle behind.
            val puts = run {
                val temps = ArrayList<java.io.File>(totalFiles)
                val shaHashes = ArrayList<String?>(totalFiles)
                var preserveCompletedStage = false
                try {
                    for ((index, e) in nonDirEntries.withIndex()) {
                        updateRecoveryStage("正在写出 ${index + 1}/$totalFiles 个文件…")
                        val (file, shaHex) = stageRangeToTemp(e.offset, e.size, e.path)
                        temps.add(file)
                        shaHashes.add(shaHex)
                    }
                    updateRecoveryStage("正在保存 $totalFiles 个文件…")
                    val requests = nonDirEntries.mapIndexed { i, e ->
                        com.airferry.app.scan.ContentStore.PutFileRequest(
                            e.savePath.ifEmpty { e.path }, temps[i],
                            crcUnknown = true, kind = "file",
                            bundleId = bundleId, bundleTitle = bundleTitle,
                            expectedSize = e.size,
                            stableEntryId = stableEntryId(i),
                            expectedSha256Hex = shaHashes[i],
                        )
                    }
                    markRecoveryStagePreserved(requests)
                    preserveCompletedStage = true
                    val stored = try {
                        store.putFileBatch(this, requests)
                    } catch (e: Exception) {
                        throw RecoveryPublicationException(
                            "接收历史提交失败；完整文件已保留在 ${stageDir.absolutePath}: ${e.message}",
                            durableStage = true,
                            cause = e,
                        )
                    }
                    releaseRecoveryStage()
                    preserveCompletedStage = false
                    stored
                } finally {
                    // Staging failures are partial and can be cleaned. Once
                    // every member exists, keep rollback-restored files if the
                    // one index commit fails.
                    if (!preserveCompletedStage) {
                        for (t in temps) if (t.exists()) t.delete()
                    }
                }
            }

            val committedBundleId = puts.firstOrNull()?.entry?.bundleId ?: bundleId
            val committedBundleTitle = puts.firstOrNull()?.entry?.bundleTitle ?: bundleTitle
            clearRecoveryStage()
            // P2: a bundle can carry up to 4096 members; the former parallel
            // FILE_PATHS/FILE_NAMES/FILE_SIZES/ENTRY_IDS string-array extras
            // overflowed the ~1 MiB Binder transaction limit and crashed
            // startActivity with TransactionTooLargeException. Pass only
            // lightweight scalars — ReceiveBundleActivity resolves the members
            // from the ContentStore index by BUNDLE_ID.
            return Intent(this, ReceiveBundleActivity::class.java).apply {
                putExtra("BUNDLE_ID", committedBundleId)
                putExtra("BUNDLE_TITLE", committedBundleTitle)
                putExtra("TOTAL_FILES", totalFiles)
                putExtra("RESAVE", true)
            }
        }

        // ── Single file entry; never publish the whole stream without a Manifest ──
        val entry = nonDirEntries.single()
        val fileName = entry.savePath.takeIf { it.isNotEmpty() }
            ?: entry.path.takeIf { it.isNotEmpty() }
            ?: displayName.ifEmpty { "received_file" }
        val fileOffset = entry.offset
        val fileSize = entry.size

        updateRecoveryStage("正在保存文件…")
        val put = putRange(fileOffset, fileSize, fileName, "file")
        clearRecoveryStage()
        return Intent(this, ReceiveDetailActivity::class.java).apply {
            putExtra("FILE_PATH", put.path.absolutePath)
            putExtra("FILE_SIZE", fileSize)
            putExtra("FILE_NAME", fileName)
            putExtra("ENTRY_ID", put.entry.id)
            putExtra("CRC32_UNKNOWN", true)
            putExtra("RESAVE", true)
        }
        } finally {
            if (!preserveRecoveryStage) {
                try {
                    stageDir.deleteRecursively()
                    if (stageRoot.listFiles()?.isEmpty() == true) stageRoot.delete()
                } catch (e: Exception) {
                    Log.w(TAG, "could not clean recovery stage $stageDir", e)
                }
            }
        }
    }

    private fun idleStatus(): String = "就绪 — 对准二维码…"

    /**
     * Reset the native receiver on a background thread, under the pool's ingest
     * lock. Main-thread callers (重扫 button, onResume) must NEVER block on that
     * lock directly: an in-flight archive (recoverAndStage → asm.finish() 解压 +
     * CRC + SHA → putFile, executed on ioExecutor via runExclusive) can hold it
     * for tens of seconds on large transfers — a lock acquire without timeout
     * on the main thread is a guaranteed ANR (H3). The swap is posted to the
     * single-threaded [ioExecutor] so it also stays ordered behind any queued
     * archive work.
     */
    private fun resetReceiverAsync(discard: Boolean) {
        if (closing.get()) return
        receiverReady.set(false)
        val token = ownershipToken
        val pool = decodePool ?: return
        ioExecutor.execute {
            if (closing.get() || !ownership.isCurrent(token)) return@execute
            pool.runExclusive {
                waitPendingSpillCommits()
                if (discard) session.discardEquations()
                session.destroy()
                session = newReceiver()
                if (discard) {
                    chunkSpill?.discard()
                    ledger?.discard()
                } else {
                    chunkSpill?.close()
                }
                chunkSpill = null
                ledger = null
                pendingReverify = null
                manifestDecodedLatch = false
                publication.reset()
                ingestStopped.set(false)
                receiverReady.set(ownership.isCurrent(token))
            }
        }
    }

    private fun resetSession() {
        // Only this explicit user action may abandon current persisted data.
        resetReceiverAsync(discard = true)
        resetUi()
    }

    private fun resetUi() {
        lastUiUpdate = 0
        rateSamples.clear()
        decodePerSec = 0
        recentWireBps = 0L
        transferStartMs = 0L
        recoveryStage.value = null
        updateUi { UiState(jniReady = true, statusText = idleStatus()) }
    }

    private fun updateUi(block: (UiState) -> UiState) {
        uiState.value = block(uiState.value)
    }

    /** Set the live recovery-stage status text (posted to the main thread).
     *  Called from [ioExecutor] during [recoverAndStage] so the user sees the
     *  post-scan pipeline advancing instead of a frozen "完成". */
    private fun updateRecoveryStage(text: String) {
        runOnUiThread { if (!closing.get()) recoveryStage.value = text }
    }

    /** Clear the recovery-stage status (e.g. right before launching the result
     *  Activity, or on error / reset). */
    private fun clearRecoveryStage() {
        runOnUiThread { if (!closing.get()) recoveryStage.value = null }
    }

    // slotScreenPos 已移除（火花动画已删除）。

    // refreshOverlay / dedupeSparksBySlot 已移除（火花动画已删除）。
    private val resultLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        // Only an actually published result page returning starts a new scan.
        // Never discard here: queued/failed recovery is not a publication.
        if (publication.returnedFromResult()) {
            resetReceiverAsync(discard = false)
            resetUi()
        }
    }

    private fun showPublishedResult() {
        if (!foreground || closing.get()) return
        publication.takeForDisplay()?.let { resultLauncher.launch(it) }
    }

    override fun onStart() {
        super.onStart()
        if (!uiState.value.jniReady || closing.get()) return
        // P1-3: register the thermal listener only while started (aligned
        // with SendActivity's play-mode lifecycle) — a backgrounded scanner
        // must never pop Toasts.
        val token = ownership.start()
        ownershipToken = token
        val pool = ensurePool()
        rateProbe = CameraRateProbe()
        lastCapture = 0
        lastDecoded = 0
        lastNovel = 0
        novelSymbols = 0
        lastDrop = 0
        lastSampleMs = android.os.SystemClock.elapsedRealtime()
        diagnostics.postDelayed(sampleRates, 2000)
        thermalMonitor.start()
        cameraStarted = false
        startCamera()
        ioExecutor.execute {
            if (!ownership.acquire(token)) return@execute
            try {
                pool.runExclusive {
                    if (!ownership.isCurrent(token)) return@runExclusive
                    session = newReceiver()
                    publication.reopen()
                    manifestDecodedLatch = false
                    if (!publication.blocksIngest()) tryResumeFromLedger()
                    ingestStopped.set(publication.blocksIngest())
                    receiverReady.set(ownership.isCurrent(token))
                }
            } catch (e: Exception) {
                Log.e(TAG, "resume initialization failed; breakpoint retained", e)
                releaseReceiver(pool)
                runOnUiThread {
                    if (ownership.isCurrent(token)) updateUi { it.copy(statusText = "恢复断点失败，请返回后重试") }
                }
            }
            runOnUiThread { showPublishedResult() }
        }
    }

    override fun onResume() {
        super.onResume()
        foreground = true
        showPublishedResult()
    }

    override fun onPause() {
        foreground = false
        super.onPause()
    }

    override fun onStop() {
        receiverReady.set(false)
        thermalMonitor.stop()
        diagnostics.removeCallbacks(sampleRates)
        ++cameraGeneration
        runCatching { clearCameraBinding() }
        ownership.stop()
        val pool = decodePool
        decodePool = null
        cameraStarted = false
        // This is ordered behind recovery. It releases the lease only AFTER
        // session and RAF closure. A quick onStart queues acquisition behind it.
        ioExecutor.execute { releaseReceiver(pool) }
        super.onStop()
    }

    private fun releaseReceiver(pool: QrDecodePool?) {
        ownership.release {
            pool?.shutdown()
            val close = {
                waitPendingSpillCommits()
                try {
                    session.destroy()
                } finally {
                    chunkSpill?.close()
                    chunkSpill = null
                    ledger?.close()
                    ledger = null
                    pendingReverify = null
                    manifestDecodedLatch = false
                }
            }
            pool?.runExclusive(close) ?: close()
        }
    }

    override fun onDestroy() {
        closing.set(true)
        receiverReady.set(false)
        ownership.stop()
        super.onDestroy()
        thermalMonitor.stop()
        diagnostics.removeCallbacks(sampleRates)
        ++cameraGeneration
        runCatching { clearCameraBinding() }
        // Unbind BEFORE shutting the analyzer executor down: a still-bound
        // ImageAnalysis keeps posting frames to cameraExecutor, and a
        // shutdown-then-deliver interleaving throws RejectedExecutionException
        // inside the camera pipeline.
        runCatching { cameraProvider?.unbindAll() }
        cameraProvider = null
        cameraExecutor.shutdown()
        val pool = decodePool
        decodePool = null
        ioExecutor.execute { releaseReceiver(pool) }
        ioExecutor.shutdown()
    }

    private fun clearCameraBinding() {
        removeCameraObserver?.invoke()
        removeCameraObserver = null
        boundCamera = null
        boundMode = null
        sensorCadence = null
        targetFps = 0
        cameraProvider?.unbindAll()
    }

    private val thermalMonitor by lazy {
        ThermalMonitor(this) { level ->
            val before = heat
            heat = level
            if (closing.get() || !ownership.isCurrent(ownershipToken)) return@ThermalMonitor
            if (level == HeatLevel.CRITICAL) {
                // Release the camera, keep the receiver alive, and flush the
                // partial page off the UI thread before going idle.
                ++cameraGeneration
                clearCameraBinding()
                cameraStarted = false
                updateUi { it.copy(advice = ScanTuning.advice(level, 0, 0, 0, 0, 0, 0)) }
                val token = ownershipToken
                val pool = decodePool
                ioExecutor.execute {
                    pool?.runExclusive {
                        if (ownership.isCurrent(token)) session.flushEquations()
                    }
                }
            } else if (before == HeatLevel.CRITICAL) {
                updateUi { it.copy(advice = "") }
                startCamera()
            } else if (before != level) {
                if (level >= HeatLevel.HOT && exposureMode == ExposureMode.ADAPTIVE) {
                    screenExposure.reset()
                    shortActive = false
                }
                boundCamera?.let { applyExposureMode(it, shortActive) }
            }
        }
    }

    private val diagnostics = android.os.Handler(android.os.Looper.getMainLooper())
    private var lastCapture = 0L
    private var lastDrop = 0L
    private var lastDecoded = 0L
    private var lastNovel = 0L
    private var lastSampleMs = 0L
    @Volatile private var novelSymbols = 0L

    // Separate clock: when the camera sees zero codes there are no ingest
    // callbacks, precisely when an optical diagnostic is most useful.
    private val sampleRates = object : Runnable {
        override fun run() {
            val pool = decodePool ?: return
            if (!ownership.isCurrent(ownershipToken) || closing.get()) return
            val now = android.os.SystemClock.elapsedRealtime()
            val elapsed = (now - lastSampleMs).coerceAtLeast(1)
            val seen = pool.capturedCount()
            val dropped = pool.droppedCount()
            val decoded = pool.decodedCount()
            val novel = novelSymbols
            val count = (seen - lastCapture).coerceAtLeast(0)
            val fps = ((count * 1000 + elapsed / 2) / elapsed).toInt()
            val dropPct = ((dropped - lastDrop) * 100 / count.coerceAtLeast(1)).toInt().coerceIn(0, 100)
            val (p95, workers) = pool.tune(heat, fps, dropPct)
            val (w, h) = pool.snapshotAnalysisSize()
            val codes = (decoded - lastDecoded).coerceAtLeast(0)
            val codesPerFrame = "%.1f".format(codes.toDouble() / count.coerceAtLeast(1))
            val sensor = sensorCadence?.sample()
            val white = screenExposure.sample()
            val advice = ScanTuning.advice(heat, fps, targetFps, dropPct, decoded - lastDecoded,
                (novel - lastNovel).coerceAtLeast(0), pool.snapshotMultiCount(), white)
            if (!ingestStopped.get() && !uiState.value.complete && foreground) {
                val stalled = decoded == lastDecoded
                val exposureMs = screenExposure.shutterNs / 1_000_000.0
                Log.d(TAG, "mode=$exposureMode grid=${if (stalled) null else pool.lastWasGrid} " +
                    "shutterMs=$exposureMs ISO=${screenExposure.sensorIso} white=$white " +
                    "sensor=$sensor fps=$fps droppedPct=$dropPct codes=$codes p95Ms=$p95 elapsedMs=$elapsed")
                updateUi {
                    it.copy(
                        captureInfo = if (w > 0) "$w×$h · 相机/分析 ${sensor ?: "–"}/$fps fps · 丢帧 $dropPct%" else "",
                        decodeInfo = if (p95 > 0) "$codesPerFrame 码/帧 · P95 $p95 ms · $workers 线程" else "",
                        advice = advice,
                        recentWireBps = if (stalled) 0 else it.recentWireBps,
                        decodePerSec = if (stalled) 0 else it.decodePerSec,
                    )
                }
            }
            if (boundCamera != null && foreground && !ingestStopped.get() &&
                !uiState.value.complete && heat < HeatLevel.CRITICAL) {
                if (white != null && count >= 12 && heat < HeatLevel.HOT) {
                    val changed = when (exposureMode) {
                        ExposureMode.ADAPTIVE -> screenExposure.adapt(
                            white, pool.lastWasGrid, pool.snapshotMultiCount(), codes, count, elapsed,
                            manualAvailable && (!shortActive || manualSensor)
                        ).also { shortActive = screenExposure.adaptiveShort }
                        ExposureMode.SHORT -> manualSensor && screenExposure.adjust(white, true, codes)
                        ExposureMode.AUTO -> screenExposure.adjust(white, false, codes)
                    }
                    if (changed) boundCamera?.let { applyExposureMode(it, shortActive) }
                }
                val change = rateProbe.sample(w, targetFps, fps, dropPct,
                    codes * 1000.0 / elapsed, heat, canTryHd)
                val view = previewView
                if (change != null && view != null) {
                    Log.i(TAG, "Camera mode change $change: $w×$h sensor=$sensor analysis=$fps")
                    // Rebind only CameraX. Pool, receiver and partial equations stay live.
                    startCameraWithView(view)
                }
            }
            lastSampleMs = now
            lastCapture = seen
            lastDrop = dropped
            lastDecoded = decoded
            lastNovel = novel
            diagnostics.postDelayed(this, 2000)
        }
    }

    companion object {
        private const val TAG = "ScanActivity"
        /**
         * True while a §12 recovery/staging pass is reading the spill/ledger
         * (process-wide). FileListActivity's "清理断点" refuses to run while
         * this is set — deleting the spill under a live recovery used to abort
         * it and discard a fully received transfer.
         */
        val recoveryActive = java.util.concurrent.atomic.AtomicBoolean(false)
        private val publication = com.airferry.app.scan.ReceivePublication<Intent>()
        /**
         * Sliding window for decode rate + wire throughput shown in the info card.
         * ~3s is responsive enough to feel "live" without jittering every tick.
         */
        private const val RATE_WINDOW_MS = 3_000L
        /** Minimum Δt before publishing a rate (avoids 1-tick spikes). */
        private const val RATE_MIN_DT_MS = 300L
        /** Defensive fallback store name if a UTF8_TEXT entry ever arrives with an empty path. */
        private const val TEXT_RECEIVED_NAME = "文字消息.txt"

        /** Upper bound for the defensive whole-stream in-memory assemble
         *  fallback: beyond this a ByteArray cannot reasonably be allocated
         *  on a phone, so recovery fails fast with a re-receive hint instead
         *  of OOM-crashing. The bounded spill path has no such limit. */
        private const val MAX_INMEMORY_ASSEMBLE_BYTES = 256L * 1024 * 1024

        fun formatSize(bytes: Long): String {
            if (bytes < 1024) return "$bytes B"
            if (bytes < 1024 * 1024) return "%.1f KB".format(bytes / 1024.0)
            return "%.1f MB".format(bytes / 1024.0 / 1024.0)
        }

        /** Format milliseconds as a human-readable duration (e.g. "23 秒", "1 分 05 秒"). */
        fun formatDuration(ms: Long): String {
            val totalSec = ms / 1000
            if (totalSec < 60) return "${totalSec} 秒"
            val m = totalSec / 60
            val s = totalSec % 60
            return "${m} 分 ${s.toString().padStart(2, '0')} 秒"
        }

        fun crc32OfBytes(data: ByteArray): Long {
            // Compute CRC32 and return as an unsigned 32-bit value in a Long
            // (0..=0xFFFFFFFF) so it compares correctly with the JNI-supplied
            // expected CRC (also a Long). Using Int would sign-flip high-bit
            // values and break equality.
            // java.util.zip.CRC32 is the table-driven JVM implementation — the
            // previous bit-by-bit software loop was ~50× slower and sat on the
            // recovery hot path (multi-MB payloads) and the file-list open path.
            val crc = java.util.zip.CRC32()
            crc.update(data)
            return crc.value
        }

        /**
         * Streaming CRC32 over a file (64 KiB buffer) — O(1) memory regardless
         * of file size. Replaces the old `crc32OfBytes(file.readBytes())`
         * pattern in the file list, which whole-loaded blobs of hundreds of MiB
         * and OOM-crashed (an Error the surrounding `catch (Exception)` could
         * not intercept). Returns the same unsigned 32-bit Long as
         * [crc32OfBytes]; throws on I/O failure (caller decides the fallback).
         */
        fun crc32OfFile(file: java.io.File): Long {
            val crc = java.util.zip.CRC32()
            java.io.FileInputStream(file).use { ins ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = ins.read(buf)
                    if (n <= 0) break
                    crc.update(buf, 0, n)
                }
            }
            return crc.value
        }
    }
}
