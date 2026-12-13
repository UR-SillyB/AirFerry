package com.airferry.app.ui

import android.content.Intent
import android.graphics.Bitmap
import com.airferry.app.BuildConfig
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.InsertDriveFile
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.lifecycleScope
import com.airferry.app.send.formatSendFailure
import com.airferry.app.send.QrBatch
import com.airferry.app.send.QrPull
import com.airferry.app.send.SendItem
import com.airferry.app.send.SenderSessionManager
import com.airferry.app.send.uniqueSendDisplayName
import com.airferry.app.send.validateSendItems
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.android.awaitFrame
import com.airferry.app.scan.HeatLevel
import com.airferry.app.scan.PlaybackClock
import com.airferry.app.scan.ThermalMonitor
import kotlin.math.min
import kotlin.math.roundToInt

// Design tokens (same palette as ScanActivity)
private val BgDark = Color(0xFF0F172A)
private val CardBg = Color(0xCC1E293B)
private val Accent = Color(0xFF3B82F6)
private val TextPrimary = Color(0xFFF1F5F9)
private val TextSecondary = Color(0xFF94A3B8)
private val Success = Color(0xFF22C55E)

/** Speed presets (symbolSize + fps), mirroring the web sender's low/mid tiers —
 *  phone screens are small scan targets, so the dense tiers stay desktop-only. */
private data class SpeedPreset(val label: String, val symbolSize: Int, val fps: Int)
private val PRESETS = listOf(
    SpeedPreset("稳定", BuildConfig.REMOTE_SYMBOL, 30),
    SpeedPreset("均衡", BuildConfig.STABLE_SYMBOL, 30),
    SpeedPreset("高速", BuildConfig.QR_SYMBOL, 45),
    SpeedPreset("满载", BuildConfig.PHONE_SYMBOL, 60)
)

private enum class Page { SELECT, PREPARE, PLAY }

private class SendUiState {
    var page by mutableStateOf(Page.SELECT)
    var items by mutableStateOf<List<SendItem>>(emptyList())
    var carrier by mutableIntStateOf(BuildConfig.PHONE_MODE)
    var presetIndex by mutableStateOf(1) // 均衡
    /** Index into [QR_MODES]: QR tiles played per frame (multi-code send). */
    var qrModeIndex by mutableStateOf(0) // 1 码 — safe default
    var prepDone by mutableStateOf(0L)
    var prepTotal by mutableStateOf(1L)
    var frame by mutableStateOf<QrFrame?>(null)
    var statsText by mutableStateOf("")
    var heatText by mutableStateOf("")
    var errorText by mutableStateOf<String?>(null)
}

/** One rendered frame: module bitmap (quiet zone already baked in) + grid
 *  geometry in modules + monotonically increasing sequence so Compose
 *  recomposes even when two frames share dimensions. */
private class QrFrame(
    val bitmap: ImageBitmap,
    val widthModules: Int,
    val heightModules: Int,
    val seq: Long,
)

class SendActivity : ComponentActivity() {

    /** Swapped on the main thread but identity-checked from render/prefetch
     *  coroutines on other dispatchers — must be volatile. */
    @Volatile
    private lateinit var sender: SenderSessionManager
    private val ui = SendUiState()
    private var frameSeq = 0L
    private var renderPixels = IntArray(0)
    private var prepareJob: Job? = null

    private val pickFiles =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            if (uris.isNullOrEmpty()) return@registerForActivityResult
            val usedNames = ui.items.mapTo(mutableSetOf()) { item ->
                java.text.Normalizer.normalize(item.displayName, java.text.Normalizer.Form.NFC)
            }
            val resolved = uris.mapNotNull { uri ->
                resolveItem(uri)?.let { item ->
                    item.copy(displayName = uniqueSendDisplayName(usedNames, item.displayName))
                }
            }
            if (resolved.size < uris.size) {
                Toast.makeText(this, "部分文件无法读取大小，已跳过", Toast.LENGTH_LONG).show()
            }
            if (resolved.isNotEmpty()) {
                ui.items = ui.items + resolved
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        sender = SenderSessionManager(contentResolver)
        ui.carrier = getSharedPreferences("airferry", MODE_PRIVATE)
            .getInt("sender_carrier", BuildConfig.PHONE_MODE).coerceIn(0, 1)
        handleIncomingShareIntent(intent)
        setContent {
            BackHandler(enabled = ui.page != Page.SELECT) {
                if (ui.page == Page.PREPARE) cancelPrepare() else stopPlay()
            }
            when (ui.page) {
                Page.SELECT -> SelectPage()
                Page.PREPARE -> PreparePage()
                Page.PLAY -> PlayPage()
            }
            ui.errorText?.let { msg ->
                AlertDialog(
                    onDismissRequest = { ui.errorText = null },
                    confirmButton = {
                        TextButton(onClick = { ui.errorText = null }) { Text("知道了") }
                    },
                    title = { Text("发送失败") },
                    text = { Text(msg) }
                )
            }
        }
    }

    override fun onDestroy() {
        prepareJob?.cancel()
        prepareJob = null
        thermalMonitor.stop()
        destroySenderAsync(sender)
        super.onDestroy()
    }

    // ===== select =====

    private fun handleIncomingShareIntent(incoming: Intent?) {
        if (incoming == null) return
        val usedNames = ui.items.mapTo(mutableSetOf()) { item ->
            java.text.Normalizer.normalize(item.displayName, java.text.Normalizer.Form.NFC)
        }
        val uris: List<Uri> = when (incoming.action) {
            Intent.ACTION_SEND -> {
                val u = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
                    incoming.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    incoming.getParcelableExtra(Intent.EXTRA_STREAM)
                }
                listOfNotNull(u)
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
                    incoming.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    incoming.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
                }.orEmpty()
            }
            else -> emptyList()
        }
        if (uris.isNotEmpty()) {
            val resolved = uris.mapNotNull { uri ->
                resolveItem(uri)?.let { item ->
                    item.copy(displayName = uniqueSendDisplayName(usedNames, item.displayName))
                }
            }
            if (resolved.isNotEmpty()) ui.items = ui.items + resolved
            return
        }
        if (incoming.action == Intent.ACTION_SEND) {
            incoming.getStringExtra(Intent.EXTRA_TEXT)?.let { text -> addTextItem(text) }
        }
    }

    private fun resolveItem(uri: Uri): SendItem? {
        var name: String? = null
        var size = -1L
        contentResolver.query(uri, null, null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val si = c.getColumnIndex(OpenableColumns.SIZE)
                if (ni >= 0) name = c.getString(ni)
                if (si >= 0 && !c.isNull(si)) size = c.getLong(si)
            }
        }
        val wireName = name?.substringAfterLast('/')?.trim().orEmpty()
        if (wireName.isEmpty() || size < 0) return null
        return SendItem(SendItem.KIND_FILE, wireName, size, uri = uri)
    }

    private fun addTextItem(text: String) {
        val bytes = text.toByteArray(Charsets.UTF_8)
        if (bytes.isEmpty()) return
        if (bytes.size > MAX_TEXT_ITEM_BYTES) {
            Toast.makeText(
                this,
                "文字内容超过 ${MAX_TEXT_ITEM_BYTES / (1024 * 1024)} MiB 上限，请改用文件发送",
                Toast.LENGTH_LONG
            ).show()
            return
        }
        val usedNames = ui.items.mapTo(mutableSetOf()) { item ->
            java.text.Normalizer.normalize(item.displayName, java.text.Normalizer.Form.NFC)
        }
        ui.items = ui.items + SendItem(
            SendItem.KIND_UTF8_TEXT,
            uniqueSendDisplayName(usedNames, SendItem.DEFAULT_TEXT_NAME),
            bytes.size.toLong(), text = bytes
        )
    }

    private fun startSend() {
        if (ui.page != Page.SELECT || ui.items.isEmpty()) return
        val total = try {
            validateSendItems(ui.items)
        } catch (e: IllegalArgumentException) {
            ui.errorText = e.message ?: "所选内容不符合 AF2 发送约束"
            return
        }
        val activeSender = sender
        val selectedItems = ui.items.toList()
        val preset = PRESETS[ui.presetIndex]
        val qrPerFrame = QR_MODES[ui.qrModeIndex]
        val carrier = ui.carrier
        // P2-1: apply the Settings 「默认冗余率」 slider (SettingsActivity
        // persists it under `default_redundancy` in the "airferry" prefs)
        // instead of the hardcoded web-sender default.
        val redundancyPct = getSharedPreferences("airferry", MODE_PRIVATE)
            .getInt("default_redundancy", REDUNDANCY_PCT)
            .coerceIn(0, 100)
        ui.page = Page.PREPARE
        ui.errorText = null
        ui.prepDone = 0
        ui.prepTotal = total
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // Keep the owner coroutine on Main: cancellation/error cleanup must not
        // dispatch withContext(Main) from an already-cancelled IO context.
        prepareJob = lifecycleScope.launch {
            val ownerJob = coroutineContext[Job]
            try {
                withContext(Dispatchers.IO) {
                    val workContext = coroutineContext
                    var lastProgress = 0L
                    val prepared = activeSender.prepare(
                        selectedItems, checkCancellation = { workContext.ensureActive() }
                    ) { done, bytes ->
                        if (done == bytes || done - lastProgress > 4 * 1024 * 1024) {
                            lastProgress = done
                            launch(Dispatchers.Main) {
                                if (sender === activeSender && ui.page == Page.PREPARE) {
                                    ui.prepDone = done
                                    ui.prepTotal = bytes.coerceAtLeast(1)
                                }
                            }
                        }
                    }
                    workContext.ensureActive()
                    activeSender.build(
                        prepared, selectedItems, preset.symbolSize, preset.fps,
                        qrPerFrame, redundancyPct, carrier
                    )
                    workContext.ensureActive()
                }
                if (sender !== activeSender || ui.page != Page.PREPARE) return@launch
                if (!lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED)) {
                    cancelPrepare()
                    return@launch
                }
                ui.page = Page.PLAY
                enterPlayMode()
                startRenderLoop(preset, activeSender, qrPerFrame)
                startStatsLoop(activeSender)
                startPrefetchLoop(activeSender)
            } catch (_: CancellationException) {
                // Normal cancellation: finally retires an unfinished current
                // session; never publish an error or touch a replacement's UI.
            } catch (e: Exception) {
                if (isActive && sender === activeSender && ui.page == Page.PREPARE) {
                    ui.errorText = formatSendFailure(e.message ?: e.toString())
                }
            } catch (t: Throwable) {
                // The first NativeBridge touch runs System.loadLibrary inside
                // prepare: an UnsatisfiedLinkError (stale/missing .so) — or any
                // other Error — must surface as the error dialog instead of
                // crashing the activity. The finally below still retires the
                // half-built session.
                if (isActive && sender === activeSender && ui.page == Page.PREPARE) {
                    ui.errorText = formatSendFailure(t.message ?: t.toString())
                }
            } finally {
                if (sender === activeSender && ui.page == Page.PREPARE) {
                    ui.page = Page.SELECT
                    replaceAndDestroySender(activeSender)
                }
                if (prepareJob === ownerJob) prepareJob = null
            }
        }
    }

    private fun cancelPrepare() {
        if (ui.page != Page.PREPARE) return
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val activeSender = sender
        activeSender.requestAbort()
        prepareJob?.cancel()
        prepareJob = null
        ui.page = Page.SELECT
        replaceAndDestroySender(activeSender)
    }

    // ===== play =====

    private fun enterPlayMode() {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setScreenBrightness(1.0f) // receiver cameras need max contrast
        applyPreferredRefreshRate(PRESETS[ui.presetIndex].fps)
        thermalMonitor.start()
    }

    private fun exitPlayMode() {
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setScreenBrightness(WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE)
        applyPreferredRefreshRate(0)
        thermalMonitor.stop()
    }

    private fun applyPreferredRefreshRate(targetFps: Int) {
        if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.M) return
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            val lp = window.attributes
            if (targetFps <= 0) {
                lp.preferredDisplayModeId = 0
            } else {
                val displayModes = display?.supportedModes.orEmpty()
                val match = displayModes.filter {
                    kotlin.math.abs(it.refreshRate - targetFps.toFloat()) <= 2.5f ||
                        (targetFps == 30 && kotlin.math.abs(it.refreshRate - 60f) <= 2.5f)
                }.minByOrNull { kotlin.math.abs(it.refreshRate - targetFps.toFloat()) }
                if (match != null) lp.preferredDisplayModeId = match.modeId
            }
            window.attributes = lp
        }
    }

    @Volatile private var heat = HeatLevel.NORMAL
    private val thermalMonitor by lazy {
        ThermalMonitor(this) { level ->
            if (ui.page != Page.PLAY) return@ThermalMonitor
            heat = level
            setScreenBrightness(when (level) {
                HeatLevel.NORMAL -> 1.0f
                HeatLevel.WARM -> 0.85f
                HeatLevel.HOT -> 0.65f
                HeatLevel.CRITICAL -> 0.4f
            })
            ui.heatText = when (level) {
                HeatLevel.NORMAL -> ""
                HeatLevel.WARM -> "设备升温，已调低屏幕亮度"
                HeatLevel.HOT -> "设备过热，暂时限制在每秒 30 帧以内"
                HeatLevel.CRITICAL -> "设备温度过高，已暂停。降温后会自动续播。"
            }
        }
    }

    private fun setScreenBrightness(value: Float) {
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            val lp = window.attributes
            lp.screenBrightness = value
            window.attributes = lp
        }
    }

    private fun startRenderLoop(preset: SpeedPreset, activeSender: SenderSessionManager, qrPerFrame: Int) {
        val clock = PlaybackClock()
        lifecycleScope.launch(Dispatchers.Default) {
            // P0-2 backstop: total time this playback may sit on
            // PendingStaging without producing a single Ready frame. A stuck
            // staging path (unknown hang) must not spin the poll loop forever.
            var pendingStagingSinceNs = 0L
            while (isActive && ui.page == Page.PLAY && sender === activeSender) {
                if (heat == HeatLevel.CRITICAL) {
                    pendingStagingSinceNs = 0L
                    delay(250)
                    continue
                }
                try {
                    when (val pull = activeSender.nextQr(qrPerFrame)) {
                        is QrPull.Ready -> {
                            pendingStagingSinceNs = 0L
                            val frame = renderFrame(pull.batch, qrPerFrame)
                            withContext(Dispatchers.Main) {
                                // stopPlay swaps the manager before native work already
                                // in flight necessarily returns. Do not let that stale
                                // result repopulate the cleared SELECT-page state.
                                // Never advance twice in one refresh. Even under
                                // thermal pressure keep the pending frame in order.
                                while (isActive && ui.page == Page.PLAY && sender === activeSender) {
                                    if (heat == HeatLevel.CRITICAL) {
                                        delay(250)
                                        continue
                                    }
                                    val fps = if (heat == HeatLevel.HOT) minOf(preset.fps, 30) else preset.fps
                                    if (clock.ready(awaitFrame(), fps)) {
                                        if (ui.page == Page.PLAY && sender === activeSender) ui.frame = frame
                                        break
                                    }
                                }
                            }
                        }
                        is QrPull.Failed -> {
                            // P0-2: async staging hit a real, unrecoverable
                            // failure (deleted file / IO error / hash check /
                            // OOM). Stop immediately and show the user why —
                            // retrying the chunk can never succeed, and the
                            // old behavior spun this loop at the poll
                            // interval forever with no feedback.
                            withContext(Dispatchers.Main) {
                                if (ui.page == Page.PLAY && sender === activeSender) {
                                    stopPlay()
                                    ui.errorText = pull.message
                                }
                            }
                            break
                        }
                        is QrPull.PendingStaging -> {
                            // The chunk is being read+hashed+encoded on the
                            // sender's staging thread (outside the native lock).
                            // Keep the previous frame on screen and re-pull
                            // shortly instead of blocking the loop on 8 MiB of
                            // encode work.
                            val nowNs = System.nanoTime()
                            if (pendingStagingSinceNs == 0L) pendingStagingSinceNs = nowNs
                            if ((nowNs - pendingStagingSinceNs) / 1_000_000L > STAGING_WAIT_LIMIT_MS) {
                                // P0-2 total-wait backstop: staging made no
                                // progress for too long — hard-stop with a
                                // clear error instead of an endless spinner.
                                withContext(Dispatchers.Main) {
                                    if (ui.page == Page.PLAY && sender === activeSender) {
                                        stopPlay()
                                        ui.errorText =
                                            "光码数据准备超时（等待超过 ${STAGING_WAIT_LIMIT_MS / 1000} 秒），发送已停止。请重试。"
                                    }
                                }
                                break
                            }
                            delay(STAGING_POLL_MS)
                            continue
                        }
                    }
                } catch (e: Exception) {
                    withContext(Dispatchers.Main) {
                        // A deliberate stop destroys the session mid-frame —
                        // that's not a failure, so only surface errors while
                        // playback is still meant to be running.
                        if (ui.page == Page.PLAY) {
                            stopPlay()
                            ui.errorText = formatSendFailure(e.message ?: e.toString())
                        }
                    }
                    break
                }
            }
        }
    }

    /** Render one frame as a FRESH immutable Bitmap.
     *
     *  P1-1: never mutate a Bitmap in place. The old ping-pong buffers
     *  overwrote a Bitmap that HWUI/Skia's texture cache may still be
     *  sampling on the RenderThread (`setPixels` is invisible to it), which
     *  tore the on-screen QR and showed stale frames. A single-use Bitmap per
     *  frame (max 362×362 ≈ 500 KB at the densest preset) removes the
     *  aliasing entirely.
     *
     *  P1-2: grid geometry is locked to the configured [qrCount] — 1 → 1×1 @
     *  margin 4, 2 → 2×1 @ margin 2, 4 → 2×2 @ margin 2 — never to the
     *  batch size. A partial batch at a block boundary (tiles.size <
     *  qrCount) therefore keeps the exact same grid size and slot positions;
     *  the empty slots stay pure-white quiet zone, so the picture no longer
     *  flickers or jumps between frames.
     */
    private fun renderFrame(batch: QrBatch, qrCount: Int): QrFrame {
        val tiles = batch.tiles
        val side = tiles.maxOf { it.side }
        val count = maxOf(qrCount, tiles.size)
        val portraitStack = count == 2 && resources.configuration.orientation ==
            android.content.res.Configuration.ORIENTATION_PORTRAIT
        val cols = when {
            count <= 1 -> 1
            portraitStack -> 1
            else -> 2
        }
        val rows = (count + cols - 1) / cols
        // Mirror the web sender's multi-QR layout (QrStream.tsx): tight grid
        // (2 columns for 2/4 codes), each code carrying a 2-module quiet zone
        // so adjacent codes keep 4 modules of white between them; a single
        // code keeps the full 4-module margin.
        val margin = if (count <= 1) QR_SINGLE_MARGIN else QR_MULTI_MARGIN
        val cellModules = side + 2 * margin
        val gridW = cols * cellModules
        val gridH = rows * cellModules
        val needed = gridW * gridH
        if (renderPixels.size != needed) renderPixels = IntArray(needed)
        val pixels = renderPixels
        pixels.fill(-1) // white quiet zone
        for ((idx, tile) in tiles.withIndex()) {
            if (idx >= cols * rows) break
            val inset = margin + (side - tile.side) / 2
            val ox = (idx % cols) * cellModules + inset
            val oy = (idx / cols) * cellModules + inset
            for (y in 0 until tile.side) {
                val base = (oy + y) * gridW + ox
                for (x in 0 until tile.side) {
                    pixels[base + x] = if (tile.isDark(x, y)) 0xFF000000.toInt() else -1
                }
            }
        }
        val bmp = Bitmap.createBitmap(pixels, gridW, gridH, Bitmap.Config.ARGB_8888)
        return QrFrame(bmp.asImageBitmap(), gridW, gridH, ++frameSeq)
    }

    private fun startStatsLoop(activeSender: SenderSessionManager) {
        lifecycleScope.launch(Dispatchers.Main) {
            while (isActive && ui.page == Page.PLAY && sender === activeSender) {
                val s = withContext(Dispatchers.Default) { activeSender.stats() }
                if (s != null && ui.page == Page.PLAY && sender === activeSender) {
                    val mbps = s.throughputBps / (1024.0 * 1024.0)
                    val mb = s.bytes / (1024.0 * 1024.0)
                    ui.statsText = "%.1f fps · %.2f MiB/s · 已发 %.1f MiB · 第 %d 轮".format(
                        s.fps, mbps, mb, s.epoch
                    )
                }
                delay(if (heat == HeatLevel.NORMAL) 250L else 750L)
            }
        }
    }

    private fun startPrefetchLoop(activeSender: SenderSessionManager) {
        lifecycleScope.launch(Dispatchers.IO) {
            while (isActive && ui.page == Page.PLAY && sender === activeSender) {
                try {
                    activeSender.prefetchNextChunk()
                } catch (_: Exception) {
                    // staging failure surfaces on the render loop's next retry
                }
                delay(100)
            }
        }
    }

    private fun stopPlay() {
        val activeSender = sender
        // Stop every loop before waiting for the manager's native-call lock.
        // The old instance is retired on a daemon thread; a fresh one is ready
        // immediately if the user starts another send.
        ui.page = Page.SELECT
        replaceAndDestroySender(activeSender)
        exitPlayMode()
        ui.frame = null
        ui.statsText = ""
    }

    private fun replaceAndDestroySender(retiring: SenderSessionManager) {
        if (sender === retiring) sender = SenderSessionManager(contentResolver)
        destroySenderAsync(retiring)
    }

    private fun destroySenderAsync(retiring: SenderSessionManager) {
        Thread({ retiring.destroy() }, "airferry-sender-destroy").apply {
            isDaemon = true
            start()
        }
    }

    override fun onPause() {
        super.onPause()
        if (ui.page == Page.PLAY) stopPlay()
        // Prepare is pure local CPU/IO whose result is useless off-screen;
        // cancel it instead of burning the battery on a full hash pass.
        if (ui.page == Page.PREPARE) cancelPrepare()
    }

    // ===== composables =====

    @Composable
    private fun SelectPage() {
        var showTextDialog by remember { mutableStateOf(false) }
        // 折叠屏内屏 / 平板上限制内容列宽（640dp）并居中，避免单列被拉满整幅屏。
        Box(
            modifier = Modifier.fillMaxSize().background(BgDark),
            contentAlignment = Alignment.TopCenter
        ) {
        Column(
            modifier = Modifier
                .fillMaxHeight()
                .widthIn(max = 640.dp)
                .windowInsetsPadding(WindowInsets.safeDrawing)
                .padding(20.dp)
        ) {
            Text(
                "发送文件", color = TextPrimary, fontSize = 22.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.fillMaxWidth(), textAlign = TextAlign.Center
            )
            Spacer(Modifier.height(16.dp))

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((mode, label) in listOf(BuildConfig.PHONE_MODE to "AFgrid", BuildConfig.QR_MODE to "标准二维码")) {
                    FilterChip(selected = ui.carrier == mode, label = { Text(label) }, onClick = {
                        ui.carrier = mode
                        getSharedPreferences("airferry", MODE_PRIVATE).edit().putInt("sender_carrier", mode).apply()
                        if (mode == BuildConfig.QR_MODE && ui.presetIndex == PRESETS.lastIndex) ui.presetIndex--
                    })
                }
            }
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PRESETS.forEachIndexed { i, p ->
                    if (i == PRESETS.lastIndex && ui.carrier == BuildConfig.QR_MODE) return@forEachIndexed
                    FilterChip(
                        selected = ui.presetIndex == i,
                        onClick = { ui.presetIndex = i },
                        label = { Text("${p.label} ${p.symbolSize}B·${p.fps}fps", fontSize = 12.sp) }
                    )
                }
            }
            Spacer(Modifier.height(8.dp))
            // Multi-code send: N QR tiles tiled per frame — the receiver's
            // decode pool reads every code on screen, so N codes ≈ N× wire
            // throughput. 1 code stays the safe default: denser clusters need
            // the receiver to frame the whole grid and break first on shake.
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Text("每帧码数", color = TextSecondary, fontSize = 12.sp)
                QR_MODES.forEachIndexed { i, mode ->
                    FilterChip(
                        selected = ui.qrModeIndex == i,
                        onClick = { ui.qrModeIndex = i },
                        label = { Text("$mode 码", fontSize = 12.sp) }
                    )
                }
            }
            Spacer(Modifier.height(16.dp))

            // Pending items
            Surface(
                color = CardBg, shape = RoundedCornerShape(12.dp),
                modifier = Modifier.weight(1f).fillMaxWidth()
            ) {
                if (ui.items.isEmpty()) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text(
                            "尚未选择内容",
                            color = TextSecondary, textAlign = TextAlign.Center
                        )
                    }
                } else {
                    LazyColumn(contentPadding = PaddingValues(12.dp)) {
                        itemsIndexed(ui.items) { idx, item ->
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp)
                            ) {
                                Icon(
                                    if (item.kind == SendItem.KIND_UTF8_TEXT) Icons.Default.Email
                                    else Icons.AutoMirrored.Filled.InsertDriveFile,
                                    contentDescription = null, tint = Accent
                                )
                                Spacer(Modifier.width(10.dp))
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        item.displayName, color = TextPrimary, fontSize = 14.sp,
                                        maxLines = 1, overflow = TextOverflow.Ellipsis
                                    )
                                    Text(
                                        formatSize(item.size), color = TextSecondary, fontSize = 12.sp
                                    )
                                }
                                IconButton(onClick = {
                                    ui.items = ui.items.toMutableList().also { it.removeAt(idx) }
                                }) {
                                    Icon(Icons.Default.Close, contentDescription = "移除", tint = TextSecondary)
                                }
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(16.dp))

            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedButton(
                    onClick = { pickFiles.launch(arrayOf("*/*")) },
                    modifier = Modifier.weight(1f)
                ) { Text("选文件") }
                OutlinedButton(
                    onClick = { showTextDialog = true },
                    modifier = Modifier.weight(1f)
                ) { Text("写文字") }
            }
            Spacer(Modifier.height(12.dp))
            Button(
                onClick = { startSend() },
                enabled = ui.items.isNotEmpty(),
                modifier = Modifier.fillMaxWidth().height(52.dp),
                colors = ButtonDefaults.buttonColors(containerColor = Accent)
            ) { Text("开始发送", fontSize = 16.sp, fontWeight = FontWeight.Bold) }
        }
        }

        if (showTextDialog) {
            var text by remember { mutableStateOf("") }
            AlertDialog(
                onDismissRequest = { showTextDialog = false },
                title = { Text("发送文字") },
                text = {
                    OutlinedTextField(
                        value = text, onValueChange = { text = it },
                        minLines = 3, modifier = Modifier.fillMaxWidth()
                    )
                },
                confirmButton = {
                    TextButton(onClick = {
                        addTextItem(text)
                        showTextDialog = false
                    }) { Text("加入列表") }
                },
                dismissButton = {
                    TextButton(onClick = { showTextDialog = false }) { Text("取消") }
                }
            )
        }
    }

    @Composable
    private fun PreparePage() {
        val pct = (ui.prepDone.toFloat() / ui.prepTotal).coerceIn(0f, 1f)
        Box(
            modifier = Modifier.fillMaxSize().background(BgDark),
            contentAlignment = Alignment.Center
        ) {
            Column(
                modifier = Modifier.widthIn(max = 560.dp).padding(32.dp),
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text("正在准备…", color = TextPrimary, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(8.dp))
                Text(
                    "哈希计算 ${formatSize(ui.prepDone)} / ${formatSize(ui.prepTotal)}",
                    color = TextSecondary, fontSize = 14.sp
                )
                Spacer(Modifier.height(24.dp))
                LinearProgressIndicator(
                    progress = { pct },
                    modifier = Modifier.fillMaxWidth().height(6.dp)
                )
            }
        }
    }

    @Composable
    private fun PlayPage() {
        Column(modifier = Modifier.fillMaxSize().background(Color.White)) {
            // QR area: white background + quiet zone, nearest-neighbor upscale.
            Box(
                modifier = Modifier.weight(1f).fillMaxWidth(),
                contentAlignment = Alignment.Center
            ) {
                val frame = ui.frame
                if (frame != null) {
                    // `seq` is the recomposition key; bitmap alone can miss equal-size frames.
                    key(frame.seq) {
                        Canvas(Modifier.fillMaxSize()) {
                            // Quiet zone is baked into the bitmap (4 modules
                            // single / 2 modules multi, mirroring the web
                            // sender); scale the module grid to fit while
                            // preserving its aspect ratio.
                            val cell = min(
                                size.width / frame.widthModules,
                                size.height / frame.heightModules
                            )
                            val imgW = (cell * frame.widthModules).roundToInt().coerceAtLeast(1)
                            val imgH = (cell * frame.heightModules).roundToInt().coerceAtLeast(1)
                            val off = Offset(
                                (size.width - imgW) / 2f,
                                (size.height - imgH) / 2f
                            )
                            drawImage(
                                frame.bitmap,
                                dstOffset = IntOffset(off.x.roundToInt(), off.y.roundToInt()),
                                dstSize = IntSize(imgW, imgH),
                                filterQuality = FilterQuality.None
                            )
                        }
                    }
                } else {
                    CircularProgressIndicator(color = Accent)
                }
            }
            // Stats bar：宽屏（折叠内屏/平板）下限制列宽并居中；navigationBars
            // padding 避开全面屏手势区，QR 区域本身保持纯白全幅。
            Surface(color = BgDark) {
                Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
                    Column(
                        Modifier
                            .widthIn(max = 560.dp)
                            .navigationBarsPadding()
                            .fillMaxWidth()
                            .padding(16.dp)
                    ) {
                    Text(
                        ui.statsText.ifEmpty { "正在启动…" },
                        color = Success, fontSize = 14.sp,
                        modifier = Modifier.fillMaxWidth(), textAlign = TextAlign.Center
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        ui.heatText.ifEmpty { "请用接收端摄像头对准本屏幕扫码" },
                        color = TextSecondary, fontSize = 12.sp,
                        modifier = Modifier.fillMaxWidth(), textAlign = TextAlign.Center
                    )
                    Spacer(Modifier.height(12.dp))
                    var showJumpDialog by remember { mutableStateOf(false) }
                    val chunkCount = sender.chunkCount()
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        if (chunkCount > 1) {
                            OutlinedButton(
                                onClick = { showJumpDialog = true },
                                modifier = Modifier.weight(1f).height(48.dp)
                            ) { Text("跳分块", color = TextPrimary) }
                        }
                        Button(
                            onClick = { stopPlay() },
                            modifier = Modifier.weight(2f).height(48.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFEF4444))
                        ) { Text("停止发送") }
                    }
                    if (showJumpDialog) {
                        var inputIdx by remember { mutableStateOf("1") }
                        AlertDialog(
                            onDismissRequest = { showJumpDialog = false },
                            title = { Text("从第几块开始补播 (1..$chunkCount)") },
                            text = {
                                OutlinedTextField(
                                    value = inputIdx,
                                    onValueChange = { inputIdx = it.filter(Char::isDigit) },
                                    singleLine = true,
                                    modifier = Modifier.fillMaxWidth()
                                )
                            },
                            confirmButton = {
                                TextButton(onClick = {
                                    val idx = inputIdx.toIntOrNull()?.minus(1)?.coerceIn(0, chunkCount - 1)
                                    if (idx != null) {
                                        lifecycleScope.launch(Dispatchers.Default) {
                                            sender.setStartChunk(idx)
                                        }
                                    }
                                    showJumpDialog = false
                                }) { Text("跳转") }
                            },
                            dismissButton = {
                                TextButton(onClick = { showJumpDialog = false }) { Text("取消") }
                            }
                        )
                    }
                    }
                }
            }
        }
    }

    private fun formatSize(bytes: Long): String = when {
        bytes >= 1L shl 30 -> "%.2f GiB".format(bytes / (1024.0 * 1024.0 * 1024.0))
        bytes >= 1L shl 20 -> "%.2f MiB".format(bytes / (1024.0 * 1024.0))
        bytes >= 1L shl 10 -> "%.1f KiB".format(bytes / 1024.0)
        else -> "$bytes B"
    }

    private companion object {
        const val REDUNDANCY_PCT = BuildConfig.PHONE_PARITY

        /** QR tiles selectable per played frame (multi-code send). The render
         *  loop and the sender build share the chosen value: it feeds the
         *  channel-rate estimate (fps × symbolSize × QR count) that gates p6
         *  escalation, so both sites must always see the same number. The
         *  native batch parser accepts 1..4 tiles (QrBatch/parseQrBatch).
         *  1 code stays the safe compatibility default. */
        val QR_MODES = listOf(1, 2, 4)

        /** Text items live in memory: cap one message far below the 8 GiB
         *  bundle budget so a pasted giant blob cannot OOM the sender. */
        const val MAX_TEXT_ITEM_BYTES = 64 * 1024 * 1024

        /** Multi-QR quiet-zone policy, mirroring the web sender (QrStream.tsx):
         *  2 modules per code inside a cluster (4 modules of white between
         *  adjacent codes), full 4-module margin for a single code. */
        const val QR_SINGLE_MARGIN = 4
        const val QR_MULTI_MARGIN = 2

        /** Render-loop re-poll interval while a chunk stages asynchronously. */
        const val STAGING_POLL_MS = 8L

        /** P0-2 backstop: total PendingStaging wait before the render loop
         *  hard-stops with an error — no unknown hang may spin forever. */
        const val STAGING_WAIT_LIMIT_MS = 20_000L
    }
}
