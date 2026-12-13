# 系统架构 (Architecture)

## 概述

AirFerry 是一个完全离线的光学文件传输系统。浏览器扩展和网页将文件/文字编码为二维码视频流在屏幕上连续播放，Python 发送端将单个文件导出为有限长度 MP4；接收端（网页 / Android App / Windows 桌面）用摄像头、采集卡或（Windows 端）屏幕区域/窗口捕获实时扫描并恢复内容。编解码共享同一套 Rust 核心库，分别编译为 WebAssembly、Android JNI `.so`、Windows C ABI DLL 和 Python PyO3 扩展，确保协议一致。

## 架构图

```
┌─────────────────────────────────────────────────────────────────┐
│              发送端 (Browser Extension / Web)                     │
│  Chrome/Edge/Firefox · MV2 & MV3 · Vite + React + TS             │
│  网页端 Vite 复用同一份 sender 源码                                │
│                                                                  │
│  统一列表（文件 + 文字）→ 显式「发送」→ [三算法选优压缩] → [Rust/WASM] │
│    Raw / Zstd Lv1 / Xz Lv6(extreme)（98% 采样快退）                │
│         分块 → RaptorQ 编码 → 帧封装 → QR 矩阵 → Canvas 渲染     │
│                                      │                            │
│                          transfer_engine.wasm (Rust→WASM)        │
└──────────────────────────────────────┬──────────────────────────┘
                                       │ 屏幕二维码视频流 (默认 60 fps)
                                       │ (单向光学信道, Air-Gap)
                                       ▼
┌─────────────────────────────────────────────────────────────────┐
│       接收端 (Web · Android App · Windows WPF)                    │
│ Web Worker / Kotlin+CameraX / C#+OpenCvSharp + ZXing 解码         │
│                                                                  │
│  视频流 → [并行解码池] → [串行 Rust 摄入]                          │
│  帧解析 → RaptorQ 恢复 → Manifest → 按条目 kind 路由              │
│  （UTF8_TEXT → 文本页；FILE/DIRECTORY → 文件/目录结构）             │
└─────────────────────────────────────────────────────────────────┘
```

## 共享核心（Rust 协议引擎 + C++ 相机解码）

```
core/
├── af2/                 AF2 协议层（帧格式、三层 ID、BLAKE3、Manifest、OTI、状态机、Playlist）
│   ├── frame            26B Header + T 字节 Payload + 4B 单帧 CRC（ROOT/META/SYMBOL）
│   ├── id               三层身份派生（Content / Transfer / Object ID，BLAKE3-256）
│   ├── root / meta      会话 ROOT 与 OBJECT_META 记录（含 OTI、raw/encoded hash）
│   ├── manifest         80B 头 + Entry Records(kind) + Chunk Hash Table + TLV
│   ├── sender/receiver  收发状态机（源符号一遍 → 持续新鲜修复符号；
│   │                    Idle→Locked→Decode→Ready）
│   └── tlv              四作用域 TLV 编解码（Critical 位 fail-closed）
├── raptorq-core/         RFC 6330 RaptorQ 编解码封装（纯逻辑）
│   ├── Encoder          分源块、生成源符号 + 按需生成新鲜修复符号
│   └── Decoder          接收任意顺序符号、容错恢复
├── qr-protocol/          压缩 + CRC + QR 矩阵
│   ├── compress         Zstd + XZ 有界编解码（严格变小才压缩）
│   └── qr_render        按版本缓存模板、布局与纠错表，保留 fast_qr 回退
├── transfer-engine/      编排 + 状态机 + 进度 + 快照 + FFI（re-export `af2`）
│   ├── wasm.rs          wasm-bindgen（浏览器）
│   ├── jni.rs           JNI（Android）
│   └── cffi.rs          C ABI（Windows P/Invoke）
└── zxing-decoder/       Windows 对 Android v1.1.3 模式的 ZXing-C++ 实现
    ├── DecodeMultiFull / DecodeMultiRegions
    └── packed payload + bbox 结果布局
```

### 多端一致性保证

| 端 | 编译目标 | FFI | 产物 |
|----|---------|-----|------|
| 浏览器 / 网页 | `wasm32-unknown-unknown` | `wasm-bindgen` | `transfer_engine_bg.wasm` |
| Android | `aarch64-linux-android` | JNI | `libtransfer_engine.so` |
| Windows | `x86_64-pc-windows-msvc` | C ABI | `transfer_engine.dll` |
| Python 发送端 | 主机 Windows / Linux / macOS | PyO3 `abi3-py310` | `airferry._native` 平台 wheel |

Python 绑定位于 `apps/python/src/lib.rs`，直接调用共享发送器与 QR 渲染器；Python 层使用 Pillow 整倍数放大二维码，通过管道交给安装时附带的 FFmpeg 写入 MP4。压缩与编码计算不调用在线服务，也不在运行时补下载组件；文件、输出和临时存储按正常文件 I/O 访问，可位于 UNC、映射盘或 NFS 等文件系统，支持 `file://` URL。网络存储读写可能产生网络流量。FFmpeg 的 `file,pipe` 协议通过系统文件 API 支持这些存储。压缩流先写临时文件，再按规范逐段编码；有限视频的冗余预算、每段最低一秒与离线计算约束见 [Python 构建与使用](build-python.md)。

相机识别使用同一模式、不同平台桥接：Android 的 `QrDecodePool.kt` / `scan_jni.cpp` 调用共享 FAST ZXing-C++ 核心，产出 `libairferry_zxing.so`；Windows 的 `QrDecodePool.cs` 镜像相同 worker、队列、4 符号批摄入及全帧/ROI 状态机，`native/zxing_capi.cpp` 调用 `core/zxing-decoder/` 产出 `airferry_zxing.dll`。两端也共享 Rust 帧协议与 RaptorQ 引擎。

## 数据流

### 发送端

```
        ┌────────────────────────────┐
        │ 统一 pending 列表           │  添加文件（全页拖放/点选/文件夹，追加）
        │ PendingItem[]              │  添加文字（弹窗 → 命名 .txt + content）
        └────┬───────────────────────┘
             │ 用户点「发送」（此前不压缩、不跳页）
             ▼
     ┌───────┴────────┐
     │ 1×text 且无文件 │ 否则（文件和/或 ≥1 文字）
     ▼                ▼
 单一 UTF8_TEXT     文字→File(.txt) + 文件
 条目               ≥2 → 多条目 Manifest（AFM2）
     │                │ 1 项 → 单文件条目
     └───────┬────────┘
             ▼
   ┌────────────────────────────┐
   │ 构建 AF2 Sender（AF2Sender）│  add_entry(kind, path, content)
   │  Manifest + 定长切块        │  chunk_raw_size 默认 8 MiB（1..32 MiB）
   └────┬───────────────────────┘
        │ 逐 chunk 三算法选优压缩   Raw / Zstd Lv1 / Xz Lv9
        │ （严格变小才压缩）        （compress.worker 读取 + 计算哈希）
        ▼
      ┌──────────────┐
      │ RaptorQ 编码  │  OTI-only 分区推导（RFC 6330）
      └────┬─────────┘
           ▼
   ┌──────────────────────────────┐
   │ 发射策略 (af2::sender)        │
   │ ① Bootstrap: ROOT+META+Manifest│
   │ ② 从起始块循环遍历源符号与冗余 │
   │ ③ 持续新鲜修复符号（ESI↑）    │
   └────┬─────────────────────────┘
        ▼
    ┌──────────────────┐     按 61 / 113 个码位轮播 ROOT、META 与清单修复符号
    │ 帧封装           │     （AF2 帧：26B Header + T Payload + 4B CRC）
    └────┬─────────────┘     (26+T+4) 字节帧
         ▼
   ┌──────────────┐
   │ QR 编码       │  min_version_for（1462B → V27 125×125）
   └────┬─────────┘
        ▼
  ┌──────────────┐
  │ Canvas 渲染   │  next_qr_scratch/view + drawMatrix + putImageData
  │ 单码 or 4码   │  默认 multiQr=4；fps 默认 60
  └──────┬───────┘
         ▼
    屏幕二维码视频流 ▶ ▶ ▶
```

> **持续修复与长播退化策略**：源符号发完后优先产生从未见过的 Repair；新鲜 Repair ESI 接近 2²⁴ 时固定该游标，并由独立游标显式循环重放合法 Repair 命名空间，避免回绕、panic、对象停播以及固定四码位捕获只能看到 1/4 Source 的永久不收敛。`redundancy_pct` 同时参与窗口预算。

### 接收端

```
              屏幕二维码视频流 ▶ ▶ ▶
                       │
                       ▼
            ┌───────────────────┐
            │ 摄像头 / 采集卡    │  Android: ImageAnalysis @ ~60fps, 1920×1080
            │                   │  Windows: OpenCvSharp DirectShow
            └────┬──────────────┘
                 ├── Windows: 同一次读取按 15fps 池化快照 → WPF 预览
                 ▼
          ┌────────────────────────┐
          │ 池化 Gray 一次拷贝→队列 │  满则丢最新（喷泉码）
          └────┬───────────────────┘
               ▼
        ┌──────────────────────────────┐
        │ 2–6 解码 worker（并行）        │  Android v1.1.3 JNI / Windows 等价 C#/C ABI 模式
        └────┬─────────────────────────┘
             ▼
        ┌──────────────────────────┐
        │ 串行 ingest（锁）         │  原生句柄非线程安全
        │ magic + 帧 CRC           │
        └────┬─────────────────────┘
             ▼
      ROOT/META 绑定 → RaptorQ 恢复 → Manifest 恢复 → 逐 chunk 解压
      （每 chunk 按 encoded_hash/raw_hash 校验；磁盘/IndexedDB 账本，
        原生端流式解压写盘，bounded RAM）
             ▼
         ┌──────────────────────────────────────┐
         │ 按 Manifest Entry.kind 路由：          │
         │ ① UTF8_TEXT?      → ReceiveText       │
         │ ② FILE + TextLike + 严格 UTF-8?      │
         │      → ReceiveText（可复制）          │
         │ ③ 多条目           → 拆包列表/目录     │
         │ ④ 否则单文件      → 文件详情/分享/存盘 │
         └──────────────────────────────────────┘
```

> **并行解码池 / 解码摄入分离**：采集与解码解耦；QR 识别可并行，但原生 receiver 句柄非线程安全，ingest 必须串行。完成时先停止摄入再 `assemble()`；会话切换和进度快照都在 ingest 锁内完成。Android、Windows、Web 共享“区域热路径 + miss/固定周期全帧发现”策略；全帧保留 TryInvert，已锁定区域跳过反色重试。进度 UI 从一致快照展示去重后的接收进度、3 秒窗口速率和有效吞吐。

Web 发送端在同一个 Worker 内完成分块预读、RaptorQ 编码和标准二维码生成，最多预取 24 屏，每次补充至少 4 屏。主线程归还绘制后的矩阵缓冲，只统计已绘制的二维码。首轮文件进度与包含控制帧和修复符号的线路速率分别计算。

浏览器支持可转移的 I420、NV12 或 I420A 帧时，主线程将 VideoFrame 交给空闲 Worker。Worker 用 visibleRect 限定读取范围，把像素直接复制到 FAST 的 WASM 输入缓冲，按 Y 平面起点和行跨度解码。这样每个 1080p 画面少一次约 1.98 MiB 的 Y 平面复制。格式不支持或复制失败时可回退到画布。

Web 接收端先启动一个解码 Worker，连续遇到忙碌时在设备上限内扩容，空闲 10 秒后逐个回收。解码结果最多有两批等待接收 Worker 确认，另外可缓存 32 屏的已解码字节。缓存满时暂停取帧，避免排队堆积相机图像。每个码位优先尝试纯码和窄区域识别。首个重新定位的码若两角位移一致，后续码位可在原宽搜范围内试读平移后的区域。位移仅在同一图像内使用，预测失败保留窄搜、宽搜和全帧重定位。

### 进度反馈流

```
解码 worker → (ingest 锁) → ReceiverSession.ingest(frame)
        │
        ▼
   Progress { decoded_symbols, total_symbols, received_symbols,
              decoded_fraction, loss_ratio, ... }
        │
        ▼ (JSON / 位域，UI 节流 ~7Hz)
   进度条 + 3 秒窗口解码速率 + 有效吞吐 + 文件大小
```

## 容错设计

| 故障 | 处理方式 |
|------|---------|
| 帧丢失 | RaptorQ 喷泉码 + 持续新鲜修复符号 |
| 帧乱序 | 符号按 (sbn, esi) 索引 |
| 帧重复 | per-block ESI 集合去重 |
| 帧损坏 | 帧级 CRC32-IEEE 丢弃（覆盖 Header + Payload） |
| 大文件接收端重启 | 已验证完成 chunk 持久化；未完成的 chunk 由后续新鲜修复符号重扫 |
| 不同文件修订版混入 | Object ID 解码前绑定（含 encoded_hash）杜绝混流 |
| 存储空间不足 | 逐 chunk 写盘前预检，并保留 64 MiB 安全余量 |
| 成品归档中途崩溃 | 同卷原子移动 + 预期内容摘要恢复；重试不生成重复记录 |
| 晚加入 | 按 61 / 113 个码位分阶段轮转控制帧，单码位和隔帧采集也能锁定 OTI |
| 恶意/越界 META/Manifest | `ObjectMeta::validate` + Manifest 路径/长度校验 |
| 越界符号坐标 | 拒绝 ESI ≥ 2²⁴ 或载荷长度 ≠ symbol_size |
| 解压炸弹 | 原生端流式解压按 `original_size` 封顶；网页端按浏览器接收上限封顶 |

## 关键参数

| 参数 | 值 | 说明 |
|------|-----|------|
| Symbol Size (T) | 浏览器默认 **1432** / 核心库默认 **1024** | 每帧载荷；收端从帧头自适应 |
| 速度预设 | 512 / 896 / 1008 / 1400 / **1432（默认）** / 1904 / 2400 | 均为 8 字节倍数；见 [SPEC.md](SPEC.md) |
| QR Version | 动态最小 | **1430B 和 1462B 帧均为 V27 (125×125)**；1038B → V23 |
| QR 纠错 | L | 最大化容量 |
| 4 码并行 | 默认 4 | 同帧 tile 4 符号 |
| 默认冗余率 | 5% | 首轮每块至少 1 个修复符号，后续按 [SPEC §7.2](SPEC.md) 分批补发或延长窗口 |
| 控制帧周期 | 启动期 61 码，稳定期 113 码 | 稳定期每周期 2 个 ROOT、2 个 Chunk META、1 个 Manifest META 和 1–15 个 Manifest 修复符号，详见 [SPEC §7.2](SPEC.md) |
| 帧率 | 15 / 20 / 30 / 45 / 60（默认）/ 90 / 120 / 0=无限制 | `types.ts` + Params UI |
| 接收采集（Android） | ~60fps | **ImageAnalysis 1920×1080** |
| 亚像素抖动 | 默认关 | ±1px 打散摩尔纹 |

## 性能基准（实测）

以下为 Apple M4 上的本地测量，分开记录单码生成、解码和协议传输。各项加速比不能相乘。

- 标量 WASM 生成 V27-L 码的单码耗时从约 55 μs 降至 12 μs。测试帧长为 1430 B 和 1462 B。回归测试将三个生成入口与 fast_qr 的模块矩阵逐格比较。
- 在构建 Web 两套 WASM 后，运行 `node scripts/bench-tracked.mjs` 测量当前 FAST 解码器。追加存有基线 `airferry_zxing.js` 和 `airferry_zxing.wasm` 的目录即可交替运行两版，逐帧核对载荷及重复次数。只计解码调用的时间，计时前已经复制 Y 平面。
- 对照使用 1080p 合成画面，T = 1432，共 800 帧，前 40 帧预热。十种场景的新旧解码结果逐帧一致。同帧位移预测使平均耗时从 4.85 ms 降至 3.50 ms，P95 从 7.37 ms 降至 5.35 ms。持续使用旧坐标且画面突移约 16% 时从 7.16 ms 降至 3.89 ms，反向移动从 7.20 ms 降至 3.97 ms，遮挡加平移从 6.29 ms 降至 4.29 ms。静止纯屏约 2.11 → 2.14 ms，轻斜约 5.43 → 5.56 ms。场景分布为等权，实际收益取决于拍摄时的移动频率。
- Chrome 四倍 CPU 限速下，9 MiB 不可压缩文件跨越 8 MiB 分块，统计页显示约 58.8 FPS、235 码/秒。
- 使用离线单文件版，以 15 FPS、40% 冗余播放 512 KiB 文件，接收端四倍 CPU 限速。模拟摄像头从第 4 屏起遮住右上角，每 40 屏跳过一屏，横向和纵向分别偏移 ±30 和 ±25 像素。四码区域宽约 1032 像素，复测时在 1536×1536 画面中约 10.6 秒完成，在 1024×1024 画面中外侧码点被裁掉，约 19.7 秒完成。两次下载结果均逐字节一致。计时从首屏画布就绪开始，采用画布回退路径。限速和模拟视频流无法覆盖真实手机的对焦、快门、热降频和显示器刷新差异。
- 每个符号载荷 1432 B、60 FPS 时，单码和四码的载荷上限分别约为 83.9 和 335.6 KiB/s。实际文件吞吐还受控制帧、冗余、压缩率、漏扫和采集帧率影响。

### 大文件与丢帧复测

运行 `cargo run --release -p af2 --example large_transfer -- 512 15 drop10 1432`。该程序以 8 MiB 分块生成确定性 RAW 数据，走完整 AF2 收发和哈希校验，按每秒 60 屏、每屏四码折算播放时间。没有在摄像头、屏幕或磁盘上持续传输这些文件。下表对比两次相邻的 1432 B 版本。前版在启动后继续采用 61 个位置轮播，当前版转为 113 个位置。8 GiB 和 16 GiB 已重跑完整编解码与校验，128 GiB 本轮只使用网页首轮时长公式估算。

| 大小 | 前版折算时长 | 当前折算时长 | 当前有效吞吐 | 原生进程峰值内存 |
| --- | ---: | ---: | ---: | ---: |
| 8 GiB | 8.089 h | 7.925 h | 294.03 KiB/s | 100.5 MiB |
| 16 GiB | 16.479 h | 16.160 h | 288.38 KiB/s | 101.3 MiB |
| 128 GiB | 134.311 h | 约 131.88 h（估算） | — | — |

上表使用 5% 冗余且无丢失。下表固定 512 MiB，使用脚本内的确定性信道。每种模式只代表一次可复现的序列，实际接收结果会随遮挡、失焦和丢帧分布变化。

| 信道 | 冗余 | 完成轮次 | 折算有效吞吐 |
| --- | ---: | ---: | ---: |
| 无丢失 | 5% | 1 | 299.85 KiB/s |
| 随机漏约 10% 整屏 | 5% | 2 | 102.54 KiB/s |
| 随机漏约 10% 整屏 | 15% | 1 | 273.77 KiB/s |
| 每 300 屏连续漏 30 屏 | 15% | 1 | 273.71 KiB/s |
| 四码固定遮住一码 | 5% | 2 | 102.43 KiB/s |
| 四码固定遮住一码 | 40% | 1 | 224.91 KiB/s |

对照 47 组 T = 1400 的固定信道，38 组所需屏数减少，9 组不变。四个 1 MiB 分块固定漏掉第二个码位时，需要的屏数从 1336 降至 1232。两个 8 MiB 分块每 30 屏连续漏掉 6 屏时，从 4838 降至 4433。超出内存和临时文件联合预算后仍用 2K + R 的第二轮窗口。

### 同一次接收中的分块恢复

解码器在凑齐 K 个不同符号前保留原始包。单子块且源符号齐全时直接按 ESI 还原字节。缺源符号或存在子块交织时，仍由 RaptorQ 求解。内存预算保持 64 MiB。原生端使用会话临时文件，Web 使用独占的 OPFS 文件 `af2-symbols.tmp`，容量上限和恢复条件见 [SPEC §12](SPEC.md)。正常关闭或下一次启动时清空 Web 临时文件，独占锁冲突、空间不足或无同步 OPFS 时仍可只用内存接收。

运行 `cargo run --release -p af2 --example large_transfer -- 64 5 drop10 1432 scratch` 可复测。删去末尾的 `scratch` 可禁用临时文件。下表统计到全文件校验通过所需的二维码总数，含控制帧与漏掉的码。固定使用 64 MiB RAW、8 MiB 分块、T = 1432、5% 冗余。

| 信道 | 调整前 | 新调度，仅内存 | 新调度，含临时文件 |
| --- | ---: | ---: | ---: |
| 随机丢约 10% 整屏 | 141293 | 134891 | 57061 |
| 每 300 屏连续丢 30 屏 | 141173 | 134838 | 56950 |
| 固定挡住第二个码位 | 142629 | 136184 | 103428 |

相同设置下，128 MiB 随机丢屏用了 114345 个码，256 MiB 超出联合预算，用了 601709 个码。短窗口也有代价，缺口较大且临时文件不可用时，首块可能比直接发长窗口更晚完成。

### 被画面边缘截断的码

FAST 在一屏有完整码且相邻码被截断时，可以用完整码定位标准四码布局。仅对横平竖直、整数模块尺寸且定位图案吻合的画面尝试补齐缺失的定位图案，最多容忍单侧七个模块的几何缺口。数据纠错仍交给 ZXing，随后照常验证 AF2 帧 CRC 和对象哈希。几何上限不保证解码成功。

## 多文件与混发

- 1–16384 项（文件、文字、目录）统一由 AF2 Manifest 描述与分块，结构化传输。
- 格式与位级契约详见 [SPEC.md](SPEC.md)。

## 4 码并行模式

默认 `multiQr=4`，同屏渲染 4 个并行 QR 码，提升光学吞吐量。

## 速度预设与帧率

Web 提供七档符号大小（T = 512..2400），帧率可单独设置。1400 和 1432 均使用 V27-L，已保存的 1400 配置继续生效。

## 亚像素抖动

`ditherJitter` 默认关（±1px 打散摩尔纹）。
