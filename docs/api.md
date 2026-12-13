# API 参考 (API Reference)

## Python 发送端 API

```python
from airferry import file_to_video

result = file_to_video("data.zip", "data.mp4")
```

`file_to_video` 直接复用以下 Rust 核心，返回带视频路径、帧数和传输信息的 `VideoResult`。压缩与编码不依赖在线服务或运行期组件下载；输入、输出和临时目录使用普通文件 I/O，可为网络文件系统路径，支持 `file://` URL。完整参数、`VideoProgress` 回调及构建方式见 [Python 使用与构建指南](build-python.md) 和 [包接口说明](../apps/python/README.md)。

## Rust 核心 API

### raptorq-core

```rust
// 配置
pub struct Config { pub symbol_size: u32 }  // 默认 1024；浏览器端按速度预设传入（默认 1432，保留 1400）
pub const DEFAULT_SYMBOL_SIZE: u32 = 1024;

// 编码器
pub struct Encoder { ... }
impl Encoder {
    pub fn new(data: &[u8], config: Config) -> Result<Self>;
    pub fn meta(&self) -> &ObjectMeta;
    pub fn source_symbol(&self, sbn: u32, esi: u32) -> Result<Symbol>;
    // 任意合法 start 偏移 → 按需生成新鲜修复符号（ESI < 2^24）
    pub fn repair_symbols(&self, sbn: u32, start: u32, count: u32) -> Result<Vec<Symbol>>;
}

// 解码器
pub struct Decoder { ... }
impl Decoder {
    pub fn new(meta: ObjectMeta) -> Self;
    pub fn add_symbol(&mut self, symbol: &Symbol) -> Result<bool>;  // 返回是否完成
    pub fn is_complete(&self) -> bool;
    pub fn assemble(&self) -> Option<Vec<u8>>;
}

// 元数据
pub struct ObjectMeta {
    pub transfer_length: u64,
    pub symbol_size: u32,
    pub oti_bytes: [u8; 12],
    pub blocks: Vec<SourceBlockMeta>,
}
```

### qr-protocol

> v1 的 `Frame`/`FrameHeader`/`SessionId` 已随 AF2 迁移移除：线帧格式由 `core/af2` 唯一定义
> （见 [SPEC.md](SPEC.md) 与下方 af2 小节），会话身份由 AF2 三层 ID（Content/Transfer/Object ID）
> 取代。`qr-protocol` 现在只承担两职：压缩与 QR 矩阵渲染。

```rust
// 压缩（core/qr-protocol/src/compress.rs）
// 算法标签：0=None, 1=Zstd, 2=XZ
pub const COMPRESSION_NONE: u8 = 0;
pub const COMPRESSION_ZSTD: u8 = 1;
pub const COMPRESSION_XZ: u8 = 2;
pub const DEFAULT_LEVEL: i32 = 22;   // Zstd 默认等级

pub fn compress(data: &[u8], level: i32) -> Result<Vec<u8>>;            // Zstd
pub fn decompress(data: &[u8]) -> Result<Vec<u8>>;
pub fn compress_with(data: &[u8], compression: u8) -> Result<Vec<u8>>;  // 按 COMPRESSION_* 标签分派
pub fn decompress_with(data: &[u8], compression: u8) -> Result<Vec<u8>>;
// 有界解压（§10.1 解压弹防御）：输出以 max_output 为硬上限
pub fn decompress_with_limit(data: &[u8], compression: u8, max_output: usize) -> Result<Vec<u8>>;

// 以下仅 native（wasm32 不编译）：单 chunk 有界解压 + 流式解压落盘
pub fn decompress_chunk(
    data: &[u8], compression: u8, max_output: usize, chunk_raw_size: u32,
) -> Result<Vec<u8>>;
pub struct DecompressStreamOutcome {
    pub output_size: u64,
    pub crc32: u32,        // 解压字节的增量 CRC32
    pub sha256: [u8; 32],  // 解压字节的增量 SHA-256
}
pub fn decompress_stream_to_file(
    input_path: &str, output_path: &str, compression: u8, max_output: u64,
) -> Result<DecompressStreamOutcome>;

// QR 矩阵渲染（core/qr-protocol/src/qr_render.rs；vendored fast_qr，固定 mask）
// 按帧长选能容纳的最小 EC-L 版本（非固定 V40；超出 V40 容量返回 None）
pub fn min_version_for(len: usize) -> Option<u8>;

pub struct QrMatrix { pub modules: Vec<bool>, pub size: usize }  // 行主序，true=深色
impl QrMatrix { pub fn get(&self, x: usize, y: usize) -> bool; }

pub fn encode(data: &[u8]) -> Result<QrMatrix>;
// 每帧渲染热路径：直接写入 size×size 的 0/1 模块网格（免 Vec<bool> 中间分配），返回 size
pub fn encode_into(data: &[u8], out: &mut [u8]) -> Result<usize>;
// 追加 [size: u32 LE][size² 个 0/1 模块] 到 out 尾部（packed 多 QR 批量 API 用），返回 size
pub fn encode_append_packed(data: &[u8], out: &mut Vec<u8>) -> Result<usize>;
```

> **wasm32 分支**：wasm 目标无 libc，zstd/xz 的 C 库不可构建——压缩模块对
> wasm32 编译纯 Rust 实现分支（签名与 native 一致；解码 `ruzstd`/`lzma-rs`，编码
> `zrip`/`lzma-rust2`）。浏览器侧没有独立压缩 WASM，压缩/解压全部在
> transfer_engine WASM 内完成（见本节末「WASM 端内置纯 Rust 编解码」注记）。

### af2 & transfer-engine (Rust)

```rust
// AF2 发送端（core/af2）
pub struct Af2Sender { ... }
impl Af2Sender {
    pub fn new(
        items: Vec<(u8, String, Vec<u8>)>, // (kind, path, content); kind: 1=File, 2=UTF8Text, 3=Dir
        config: SenderConfig,               // symbol_size (256..=2400, %8==0), chunk_raw_size, redundancy_pct
    ) -> Result<Self, SenderError>;
    // 自动 playlist：ROOT×4 → META×4 → Manifest symbols → 逐 Chunk (ROOT×1 + META×2 + symbols)
    // 跨 epoch 循环；新鲜 Repair ESI 单调递增不回绕，触界后显式循环重放合法 Repair
    pub fn next_frame(&mut self) -> Result<Vec<u8>, SenderError>;
    pub fn transfer_id(&self) -> [u8; 16];
    pub fn content_id(&self) -> [u8; 32];
}

// 传输引擎接收会话（core/transfer-engine）
pub struct ReceiverSession { ... }
impl ReceiverSession {
    pub fn new() -> Self;
    // 摄入单帧字节，返回 packed u64 状态字（bit 0: complete, 1: accepted, 2: manifest_ready,
    // 3: chunk_ready, 4: relocked, 8..23: mismatch_streak, 32..63: received_symbols）
    pub fn ingest(&mut self, frame_bytes: &[u8]) -> u64;
    pub fn is_complete(&self) -> bool;
    pub fn snapshot_json(&self) -> String; // Schema 2 快照
    pub fn progress(&self) -> Progress;
    pub fn assemble_chunk(&mut self, index: u32) -> Option<Vec<u8>>;
    pub fn forget_chunk(&mut self, index: u32) -> bool; // 驱逐已落盘 chunk，内存常数化
    pub fn verify_chunk(&self, index: u32, raw: &[u8]) -> bool; // §11/§12 对 Manifest 哈希表验块
    pub fn verify_final_stream(&self, stream: &[u8]) -> bool;   // §13 ⑧⑨ 终验（条目哈希、UTF-8、Content ID）
    pub fn final_verify_begin(&mut self) -> bool;               // §13 增量终验开始（有界内存，spill 恢复路径）
    pub fn final_verify_feed(&mut self, stream_bytes: &[u8]) -> bool; // 喂入下一段规范流（出错后校验器作废，须终止）
    pub fn final_verify_finish(&mut self) -> bool;              // 结束并执行条目哈希/UTF-8/Content ID 校验
    pub fn resume(&mut self, root_frame_bytes: &[u8], completed: &[u32]) -> bool; // §12 续传
    pub fn invalidate_chunk(&mut self, index: u32) -> bool;     // §12 重核失败作废已恢复块
}
```

## WASM 绑定（浏览器）

> 以下签名以 `apps/web/wasm-pkg/transfer_engine.d.ts` 为准（AF2 快照化接口）。发送端经 `SenderBuilderWasm` 收拢条目后构建会话，接收端经 `ReceiverSessionWasm`+`snapshot_json` 恢复。旧 v1 接口（`SenderSessionWasm` 构造参数压缩负载、`receiverFileName` 等逐字段 getter）已移除。

```typescript
// SenderBuilderWasm（发送端：收拢条目 → 构建会话）
class SenderBuilderWasm {
  constructor()
  add_entry(kind: number, path: string, content: Uint8Array): void
  // kind: 1=文件, 2=UTF-8 文字, 3=目录
  build(symbol_size: number, chunk_raw_size: number, redundancy_pct: number): SenderSessionWasm

  // 预编码 Chunk（平衡选优策略，SPEC §13 注记）：chunk 布局经 plan_chunks 计算、
  // 逐 chunk 经 encode_chunk_balanced 编码后在此登记；播放循环零压缩。
  // codec_id=0 且 data 为空 = RAW 标记（压缩必输，直接流原始切片，不复制内存）。
  // 核心 build 侧强制 §7.1 严格变小不变量——违规宿主输入直接构建失败。
  add_preencoded_chunk(index: number, codec_id: number, data: Uint8Array): void

  // §9.3 重发免哈希缓存：信任先前算好的编码 Manifest（hex），跳过整个 BLAKE3 哈希趟。
  // 宿主必须以 (path, size, mtime) 指纹为键缓存，miss/出错回退 build()（SPEC §10.2）。
  build_cached(manifest_hex: string, symbol_size: number, chunk_raw_size: number, redundancy_pct: number): SenderSessionWasm
}

// 平衡逐 chunk 编码（发送端预处理期调用；三规则见 SPEC §13 注记）
class EncodedChunkWasm {
  readonly codec_id: number // 0=RAW（宿主应传 RAW 标记而非复制字节回传）, 1=Zstd, 2=Xz
  readonly data: Uint8Array
}
function encode_chunk_balanced(raw: Uint8Array, channel_bps: bigint, force_full: boolean): EncodedChunkWasm
// channel_bps = 播放载荷速率 fps×T×码数（0 = 关闭升级档）；force_full = 单 chunk 传输无条件升级

// 规范流 chunk 布局（不读内容不哈希）：kinds/paths/sizes 为与 add_entry 同序的并行数组。
// 返回 JSON {"chunks":[[item,start,len, …], …]} —— 每 chunk 一组 (条目序号, 条目内偏移, 长度)。
function plan_chunks(kinds: Uint8Array, paths: string[], sizes: Float64Array, chunk_raw_size: number): string

// SenderSessionWasm（发送端帧流）
class SenderSessionWasm {
  current_chunk_index(): number          // 当前块，非分块窗口为 -1
  next_chunk_index(): number             // 下一次需要预取的块，包含只遍历末尾分块的补码轮次
  next_qr_scratch(count: number): number // 预分配 scratch；热路径跨帧复用
  qr_scratch_view(): Uint8Array          // 借用当帧矩阵（下一次 next_qr_scratch 即失效，勿缓存）
  stats_json(): string                   // {bytes, frames, elapsed_ms, fps, throughput_bps}
  content_id_hex(): string
  transfer_id_hex(): string
  manifest_json(): string                // 编码 Manifest hex —— §9.3 重发缓存负载（存 IDB，键为内容指纹）
}

// Sha256Wasm 已移除（v1 遗留，AF2 基础哈希为 BLAKE3-256，见 SPEC §3）

// QR 编码（独立函数）
function encode_qr(frame_bytes: Uint8Array, out_side: Uint32Array): Uint8Array
// 返回扁平模块网格（1=深色, 0=浅色），out_side[0] = 边长

// ReceiverSessionWasm（接收端，网页接收端用，AF2 状态机）
class ReceiverSessionWasm {
  constructor()
  // 可选同步临时文件。完整读写返回 true。失效仅损失临时进度。
  set_symbol_scratch(exchange: (offset: number, data: Uint8Array, write: boolean) => boolean): void

  // 摄入一帧解码后的 QR 原始字节（26B header + payload + 4B CRC）。
  // 返回 packed bigint（64位状态字）：bit 0: complete, 1: accepted, 2: manifestReady,
  // 3: chunkReady, 4: relocked, 8..23: mismatchStreak, 32..63: receivedSymbols
  // relocked 仅在异传输接管会话的那一帧置位——宿主只可据此清理 spill/账本，
  // 不得再用 accepted && received==0 启发式（§12 resume 后首个 META 同样命中该签名）
  ingest(frame_bytes: Uint8Array): bigint

  // 单 JSON 快照（ReceiverSnapshotV2）：schema_version / meta_confirmed /
  // transfer_id_hex / content_id_hex / root_frame_hex / total_raw_size / entry_count /
  // chunk_count / chunk_raw_size / symbol_size / legacy_peer_frames / entries[{kind,path,save_path,offset,size}]
  snapshot_json(): string

  is_complete(): boolean
  last_chunk_index(): number
  assemble_chunk(index: number): Uint8Array
  forget_chunk(index: number): boolean
  verify_chunk(index: number, raw: Uint8Array): boolean
  verify_final_stream(stream: Uint8Array): boolean
  final_verify_begin(): boolean
  final_verify_feed(streamBytes: Uint8Array): boolean
  final_verify_finish(): boolean
  resume(root_frame_bytes: Uint8Array, completed_indices: Uint32Array): boolean
  invalidate_chunk(index: number): boolean
}
```

> **WASM 端内置纯 Rust 编解码**：wasm32-unknown-unknown 无 libc，zstd/xz2 C 库不可构建，
> 因此收发两侧均走纯 Rust 实现——解码用 `ruzstd`（Zstd）与 `lzma-rs`（XZ），编码用
> `zrip`（Zstd）与 `lzma-rust2`（XZ/LZMA2）。发送端逐 Chunk 三 codec 选优，严格遵守
> SPEC §7.1"严格变小才压缩"不变量；Web 与 Native 四端线格式和编解码能力 100% 同构闭合
> （见 SPEC §13 能力矩阵）。

> **构造参数来源**：条目由 `src/workers/compress.worker.ts`（AF2 file-preparation
> worker）离线读取产出 `PreparedItem[]`（`{ kind, path, content }`），主线程点「发送」
> 后 `postMessage`（带 `jobId` = 当前 epoch）：
> - `{ jobId, text, name? }` → 单条文字：`kind=KIND_UTF8_TEXT(2)`，path 用选择页命名（缺省 `文字消息.txt`）
> - `{ jobId, files }` → 文件列表：逐文件读取，重名自动加 ` (N)` 后缀；`kind=KIND_FILE(1)`
> - `{ type: "wasm-init", zstd?: ArrayBuffer | null }`：主线程始终发送，worker 标记 ready
> - 过期 `jobId` 的 progress/`done`/`error` 在 worker 与主线程双侧丢弃（改列表/回选择页 bump epoch）
> 然后 `options.tsx` 用 `SenderBuilderWasm.add_entry` + `build(symbol_size, chunk_raw_size, redundancy_pct)`
> 构建会话。详见 [SPEC.md](SPEC.md) 与 [architecture.md](architecture.md#数据流)。

## JNI 绑定（Android）

```kotlin
object NativeBridge {
    const val NATIVE_ABI_VERSION = 4   // 4: 发送端绑定（sender*/blake3*/encodeChunkBalanced）；3: 增量式 §13 终验；2: 快照化 FFI

    /** 启动期握手：断言 nativeAbiVersion() >= NATIVE_ABI_VERSION，否则进入 ErrorScreen。 */
    external fun nativeAbiVersion(): Int

    /** 创建接收会话；返回不透明指针（Long）。 */
    external fun receiverCreate(sessionIdLo: Long, sessionIdHi: Long): Long

    // 摄入一帧；返回 packed Long：完成/接受/manifestReady/chunkReady/mismatch/已收符号数
    external fun receiverIngest(handle: Long, frameBytes: ByteArray): Long

    // UI 约 7Hz 拉取完整进度；NUL 结尾 JSON，native 失败可返回 null/空数组
    external fun receiverProgressJson(handle: Long): ByteArray?

    external fun receiverIsComplete(handle: Long): Int

    // 单 JSON 接收快照（ReceiverSnapshotV2）：文件名/大小/root_frame_hex/
    // 块大小/符号大小/条目表（含 save_path）/legacy_peer_frames 一次取全
    external fun receiverSnapshotJson(handle: Long): String?

    external fun receiverAssembleBytes(handle: Long): ByteArray?
    external fun receiverAssembleChunk(handle: Long, index: Int): ByteArray?
    external fun receiverLastChunkIndex(handle: Long): Int
    external fun receiverForgetChunk(handle: Long, index: Int): Boolean
    external fun receiverVerifyChunk(handle: Long, index: Int, rawBytes: ByteArray): Boolean
    external fun receiverVerifyFinalStream(handle: Long, streamBytes: ByteArray): Boolean
    external fun receiverFinalVerifyBegin(handle: Long): Boolean
    external fun receiverFinalVerifyFeed(handle: Long, streamBytes: ByteArray): Boolean
    external fun receiverFinalVerifyFinish(handle: Long): Boolean
    external fun receiverResume(handle: Long, rootFrameBytes: ByteArray, completedIndices: IntArray): Boolean
    external fun receiverInvalidateChunk(handle: Long, index: Int): Boolean

    external fun receiverDestroy(handle: Long)

    // ===== 发送端（ABI 4；镜像 SenderSessionWasm，宿主逻辑在 sender_host.rs） =====

    /** 分块规划（不读内容）：并行数组描述条目；返回 {"chunks":[[item,start,len,...],...]} */
    external fun senderPlanChunks(
        kinds: ByteArray, paths: Array<String>, sizes: LongArray, chunkRawSize: Int
    ): String

    /** 流式构建（有界内存）：contentHashes/chunkHashes 为 32×N 拼接的 BLAKE3 表 */
    external fun senderBuildStreamed(
        kinds: ByteArray, paths: Array<String>, sizes: LongArray,
        contentHashes: ByteArray, chunkHashes: ByteArray,
        symbolSize: Int, chunkRawSize: Int, redundancyPct: Int
    ): Long

    /** 拉下一批 QR：packed `u32le count` + 每 tile `u32le side` + side² 0/1 字节；
     *  未暂存时抛 IllegalStateException("AF2_CHUNK_NOT_STAGED:<index>")，暂存后重试（无副作用） */
    external fun senderNextQr(handle: Long, count: Int): ByteArray

    /** 暂存一个已编码 chunk（codec 0=RAW/1=Zstd/2=Xz；rawHash 为 RAW 的 BLAKE3，空数组=核内哈希） */
    external fun senderStageChunk(handle: Long, index: Int, codecId: Int, bytes: ByteArray, rawHash: ByteArray): Boolean

    external fun senderCurrentChunkIndex(handle: Long): Int  // 播放位置提示，bootstrap 期 -1
    external fun senderNextChunkIndex(handle: Long): Int     // 预取后继块，旧绑定可用顺序预取
    external fun senderEpoch(handle: Long): Int              // 1-based 广播轮次
    external fun senderIsStaged(handle: Long, index: Int): Boolean
    external fun senderStatsJson(handle: Long): String?      // frames/fps/throughput_bps/bytes/elapsed_ms
    external fun senderTransferIdHex(handle: Long): String?
    external fun senderDestroy(handle: Long)

    /** 准备期辅助：流式 BLAKE3（digest 即销毁句柄）；均衡压缩（返回 1 字节 codec 前缀 + 数据） */
    external fun blake3Create(): Long
    external fun blake3Update(handle: Long, bytes: ByteArray)
    external fun blake3Digest(handle: Long): ByteArray
    external fun encodeChunkBalanced(raw: ByteArray, channelBps: Long, forceFull: Boolean): ByteArray
}

object ZxingDecoder {
    external fun decodeY(
        yPlane: ByteArray, width: Int, height: Int, rowStride: Int
    ): ByteArray?  // 解码载荷或 null；native 按 rowStride 读取完整 Y 平面
}
```

> **线程模型**：`receiverIngest`/`receiverAssembleBytes` 与发送端 `senderNextQr`/`senderStageChunk` 等操作同一原生句柄，**非线程安全**。Android 侧接收用一把 ingest 锁串行化，发送用 `SenderSessionManager` 的一把锁串行化渲染循环与预取协程；ZXing 解码在多个 worker 上并行（见 [architecture.md](architecture.md#数据流)）。

> **发送端管线**（`apps/scanner/app/src/main/java/com/airferry/app/send/`）：
> `prepare`（plan_chunks → 按 chunk 顺序单遍流式 BLAKE3）→ `senderBuildStreamed` →
> 播放循环 `senderNextQr` + IO 协程 `prefetchNextChunk` 预取下一块（对标 web 的
> `compress.worker.ts` + `chunk-stager.ts`）。发送 QR 的矩阵由 Rust 渲染，Kotlin 只收到
> 0/1 模块位图并最近邻放大上屏——原始 AF2 帧字节不过 JNI 热路径。

> **快照消费模式**：UI 以约 7Hz 拉取 `receiverSnapshotJson`（原子、单 JSON）；恢复期按
> `entries` + `receiverAssembleChunk` 逐 chunk 落盘，不再解析字节级容器。

### 进度 JSON 格式

`receiverProgressJson` 返回的 JSON（`receiverIngest` 只返回 packed `Long`）：

```json
{
  "decoded_symbols": 50,
  "useful_symbols": 58,
  "first_missing_chunk": 1,
  "total_symbols": 100,
  "received_symbols": 60,
  "frames_seen": 75,
  "frames_duplicate": 10,
  "frames_corrupt": 5,
  "decoded_blocks": 2,
  "total_blocks": 4,
  "decoded_fraction": 0.5,
  "loss_ratio": 0.2,
  "complete": false,
  "meta_confirmed": true,
  "session_mismatch_streak": 0
}
```

`first_missing_chunk` 是从 0 开始的第一个缺块索引，未锁定或没有缺块时为 -1。
`useful_symbols` 将已完成的原始字节和当前仍保留的解码进度折算为符号数，用于显示进度，
淘汰未完成的解码器时可能回退。`received_symbols` 仍用于吞吐统计。只有分块全部完成且
Manifest 已恢复才能进入最终校验。两项新增字段仅出现在进度 JSON，快照保持 Schema 2。

## C-ABI 绑定（Windows）

Windows 端经 P/Invoke 直呼 `transfer_engine.dll`（`apps/windows/AirFerry.Windows/Native/NativeBridge.cs`）。
调用约定 `Cdecl`；返回 `0` 表示成功、非零为错误码；`*mut ReceiverSession` 句柄非线程安全，
Windows 侧同样以一把 ingest 锁串行化（与 Android JNI 模型一致）。ABI 版本启动握手：
`NativeAbiVersion() >= NATIVE_ABI_VERSION` 不满足即进入错误页。

| 函数 | 签名要点 |
|---|---|
| `airferry_native_abi_version()` | `u32` ABI 版本（当前 3，增量式 §13 终验） |
| `airferry_receiver_create(sid_lo, sid_hi)` | 建会话，返回不透明句柄 |
| `airferry_receiver_destroy(handle)` | 销毁句柄（幂等） |
| `airferry_receiver_ingest(handle, frame, len)` | 摄入单帧；返回 packed `u64` 状态字（bit 0/1/2/3 + bit 4 relock + mismatch + received，与 JNI/WASM 同布局） |
| `airferry_receiver_is_complete(handle)` | 是否全部 Chunk 已验 |
| `airferry_receiver_progress_json(handle, buf, cap)` | 进度 JSON 写入调用方缓冲（NUL 结尾，返回所需长度） |
| `airferry_receiver_snapshot_json(handle)` | 单一快照 JSON（Schema 2），`airferry_free_string` 释放 |
| `airferry_receiver_assemble(handle, &buf, &len)` | 组装内存中已落的所有 RAW chunk 为规范流 |
| `airferry_receiver_assemble_chunk(handle, index, &buf, &len)` | 取单块 RAW 字节，`airferry_buffer_free` 释放 |
| `airferry_receiver_last_chunk_index(handle)` | 最近完成的 Chunk 下标 |
| `airferry_receiver_forget_chunk(handle, index)` | 驱逐已落盘 chunk（内存常数化） |
| `airferry_receiver_verify_chunk(handle, index, raw, len)` | §11/§12 对 Manifest 哈希表验块 |
| `airferry_receiver_verify_final_stream(handle, stream, len)` | §13 ⑧⑨ 终验（条目哈希、UTF-8、Content ID） |
| `airferry_receiver_final_verify_begin(handle)` | §13 增量终验开始（spill 恢复路径） |
| `airferry_receiver_final_verify_feed(handle, stream, len)` | 喂入下一段规范流；返回 0 后校验器作废须终止 |
| `airferry_receiver_final_verify_finish(handle)` | 结束增量终验并校验条目哈希/UTF-8/Content ID |
| `airferry_receiver_resume(handle, root, len, completed[], n)` | §12 续传（账本恢复） |
| `airferry_receiver_invalidate_chunk(handle, index)` | 重核失败作废已恢复块 |
| `airferry_decompress_bytes(data, len, codec, out, cap)` | 有界解压（单帧/单流 + §10.1 约束） |
| `airferry_decompress_stream_to_file(in, out, codec, cap)` | 流式解压落盘 + CRC32/SHA-256 增量 |
| `airferry_free_string(ptr)` / `airferry_buffer_free(ptr, len)` | 字符串 / 字节缓冲所有权释放 |
