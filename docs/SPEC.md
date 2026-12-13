# AirFerry Protocol 2 (AF2) 跨端位级契约规格 (SPEC)

> **权威位级线格式与跨端不变量清单**。
> Rust 核心（`core/af2/`、`core/transfer-engine/`）、Web/扩展前端（`apps/web/`）、Android 接收端（`apps/scanner/`）、Windows 接收端（`apps/windows/`）共享。
> 
> - **Wire magic / version**：`AF` / `2`
> - **兼容性**：与 v1 协议（`ET / wire version 1`）完全不兼容，按魔数互斥，无误解析窗口。

---

## 0. 核心架构裁决

1. **自举闭合**：晚加入接收端不依赖“先恢复某对象”即可拿到精确 OTI。
2. **编码实例隔离**：同内容换 T / 换压缩器重发时，未完成 Decoder 结构性不混流（以 128 位 `object_id` 为路由键，包含 `encoded_hash` 并在解码前复算比对）。
3. **独立提交**：Raw Chunk 独立分块、压缩、校验、落盘，支持跨重启与跨编码实例复用。
4. **位级严谨**：所有长度、加法、乘法、偏移、`ceil_div` 在切片或分配前必须经 checked arithmetic 防御。
5. **哈希基准**：采用 **BLAKE3-256 单算法**（Rust `blake3` crate 唯一权威，FFI 跨端复用，空输入摘要 `af1349b9...`）。

---

## 1. 目标与非目标

### 1.1 目标
1. 文件、UTF-8 文字、目录、多文件包采用统一的 Entry 模型，废除旧式魔数嗅探；
2. 用户选择内容后自动分块、压缩、编码、循环播放，无需手动换段；
3. 每个 Raw Chunk 独立恢复、解压、校验、落盘、跨重启复用；
4. 同内容换 T / codec / 压缩参数重发：已完成 Chunk 复用，未完成 Decoder 结构性不混流；
5. 一切不可信输入在进入第三方解码器前 fail-closed 验尽；
6. 协议演进通过 Critical/Optional TLV 与注册表扩展，消除固定尾部追加。

### 1.2 非目标
- 不提供双向 ACK/NACK（完全单向光学信道）；
- 不做符号级 Decoder 持久化（仅做 Chunk 级持久化）；
- 不提供对 v1 构件的升级兼容。

---

## 2. 分层模型

```text
内容层   Manifest：Entry、规范路径、Entry Hash、Chunk Hash Table
分块层   Canonical Content Stream → 固定大小 Raw Chunk (默认 8 MiB)
压缩层   每个 Raw Chunk 独立选择 RAW / Zstd / XZ
FEC 层   Manifest 与每个 Encoded Chunk 各为一个 RaptorQ Object（RFC 6330）
帧层     ROOT / OBJECT_META / SYMBOL / CONTROL_BUNDLE / INLINE_SMALL
物理层   每帧一个 QR；多码布局（1 / 4 / 6 码）并行承载多帧
```

- **Entry**：文件、UTF-8 文字或目录。
- **Canonical Content Stream**：按规范路径字节序升序，顺序无缝拼接全部非目录 Entry 内容。
- **Raw Chunk**：该流的固定范围切片。**Encoded Chunk**：Raw Chunk 经 RAW/Zstd/XZ 编码后的字节。
- **Object**：独立 RaptorQ 对象；Manifest 是一个，每个 Encoded Chunk 各是一个。
- **Broadcast Instance**：以固定 T 与一组固定 Object Meta 连续播放一个 Transfer 的一次运行。
- **Epoch**：调度器遍历全部 Chunk 一轮；后续 Epoch 发送各对象未用过的新 Repair ESI。

---

## 3. 基础编码约定

- 多字节整数一律大端序（Big-Endian）；`u24` 为 3 字节大端无符号数。
- 基础哈希：**BLAKE3-256**（记作 `H(...)`，输出 32B，空输入摘要 `af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262`）。
- 帧校验：CRC-32/ISO-HDLC (IEEE)（自检 `CRC32("123456789") = 0xCBF43926`）。
- 字符串：严格 UTF-8；路径分隔符固定 `/`；域标签为精确 ASCII 字节。
- `Trunc128(h)`：取 32B 哈希前 16B。

---

## 4. 三层身份体系

| ID | 位宽 | 回答的问题 | 编码参数变化时 |
|---|---:|---|---|
| **Content ID** | 256 | 逻辑内容与路径结构指纹 | 保持不变 |
| **Transfer ID** | 128 | 该内容按指定 `chunk_raw_size` 切分的身份 | 仅块大小变化才变 |
| **Object ID** | 128 | 某 Object（Manifest 或 Encoded Chunk）的一次精确编码 | 任意参数变化即变 |

### 4.1 Content ID
```text
content_id = H(
    ASCII("AF2/content/v1")
    || entry_count:u32
    || repeated { kind:u8 || path_len:u16 || path || size:u64 || entry_hash:[32] }
)
```
*注：目录 `size = 0`、`entry_hash = H(空)`。mtime、MIME、权限不进身份，仅作为 TLV 注解。*

### 4.2 Transfer ID
```text
transfer_id = Trunc128(H(
    ASCII("AF2/transfer/v1") || manifest_hash:[32] || chunk_raw_size:u32
))
```

### 4.3 Object ID
```text
object_id = Trunc128(H(
    ASCII("AF2/object/v1")
    || transfer_id:[16] || role:u8 || object_index:u32
    || codec_id:u8 || fec_id:u8 || oti:[12] || encoded_hash:[32]
))
```

---

## 5. Wire Frame 格式

```text
[Header 26 B][Payload Area T B][Frame CRC32 4 B]     总开销 30 B
```

| 偏移 | 长度 | 字段 | 说明 |
|---:|---:|---|---|
| 0 | 2 | magic | ASCII `AF` (`0x4146`) |
| 2 | 1 | wire_version | 固定 `2` |
| 3 | 1 | frame_type | `1`=ROOT, `2`=OBJECT_META, `3`=SYMBOL, `4`=CONTROL_BUNDLE, `5`=INLINE_SMALL, `6`=COMPACT_SYMBOL, `7`=INLINE_FEC |
| 4 | 16 | object_id | SYMBOL/META = Object ID；ROOT/CONTROL_BUNDLE/INLINE_SMALL = Transfer ID |
| 20 | 2 | body_len | Payload Area 内有效字节数 |
| 22 | 1 | sbn | RaptorQ SBN（控制帧必须 0） |
| 23 | 3 | esi | RaptorQ ESI，u24 BE（控制帧必须 0） |
| 26 | T | payload_area | 有效 body + 零填充至 T 字节 |
| 26+T| 4 | frame_crc32 | 覆盖 0..26+T 字节的 IEEE CRC32 |

- `T`: `256 ≤ T ≤ 2400` 且 `T % 8 == 0`；一个 Broadcast Instance 内恒定。
- SYMBOL 帧 `body_len == T`；控制帧 `body_len ≤ T` 且 `body_len..T` 填充 0。

---

## 6. 控制记录格式

### 6.1 Root Record (`AFR2`, 112 B + TLV)
| 偏移 | 长度 | 字段 |
|---:|---:|---|
| 0 | 4 | magic ASCII `AFR2` |
| 4 | 1 | schema = 1 |
| 5 | 1 | flags = 0 |
| 6 | 2 | fixed_len = 112 |
| 8 | 2 | extensions_len |
| 10 | 2 | reserved = 0 |
| 12 | 32 | content_id |
| 44 | 16 | manifest_object_id |
| 60 | 32 | manifest_hash |
| 92 | 8 | total_raw_size |
| 100 | 4 | entry_count |
| 104 | 4 | chunk_count |
| 108 | 4 | chunk_raw_size (默认 8 MiB) |

### 6.2 Object Meta Record (`AFO2`, 112 B + TLV)
| 偏移 | 长度 | 字段 |
|---:|---:|---|
| 0 | 4 | magic ASCII `AFO2` |
| 4 | 1 | schema = 1 |
| 5 | 1 | role: `1`=MANIFEST, `2`=CHUNK |
| 6 | 2 | fixed_len = 112 |
| 8 | 2 | extensions_len |
| 10 | 2 | reserved = 0 |
| 12 | 16 | transfer_id |
| 28 | 4 | object_index |
| 32 | 1 | codec_id (0=RAW, 1=Zstd, 2=XZ) |
| 33 | 1 | fec_id (固定 1 = RaptorQ RFC 6330) |
| 34 | 2 | reserved = 0 |
| 36 | 12 | oti (RFC 6330 12B 线格式) |
| 48 | 32 | raw_hash |
| 80 | 32 | encoded_hash |

### 6.3 Manifest Header (`AFM2`, 80 B)
- Manifest 对象允许使用 `CODEC_RAW (0)` 或 `CODEC_ZSTD (1)`（遵守严格变小不变量，解压后上限 16 MiB，`raw_hash == root.manifest_hash`）。
- 结构：`[Header 80 B][Entry Records][Chunk Hash Table][Manifest TLVs]`。
- **Entry Record (60 B + path + TLV)**：`kind` (1=FILE, 2=UTF8_TEXT, 3=DIRECTORY)、`content_offset`、`content_size`、`content_hash`。
- **路径约束**：Unicode NFC、严格 UTF-8、`/` 分隔、禁止 `..` 与绝对路径、总长 ≤ 1024 B、单段 ≤ 255 B；非目录 Entry 不得同时成为另一 Entry 的祖先路径。
- **Windows 保存名**：逐目录组件替换 `< > : " | ? *`、修复保留设备名与尾随点/空格，并在每个父目录下按大小写不敏感规则确定性去冲突；只改保存名，不改 Manifest 身份与哈希。

### 6.4 Control Bundle (`AFB2`, `frame_type = 4`)
- 在单帧内打包 1..=3 条既有控制记录（`ROOT`、`MANIFEST_META`、`CHUNK_META`），`frame.object_id = transfer_id`，`sbn = 0, esi = 0`。
- 线格式：`magic "AFB2" (4 B) || schema = 1 (1 B) || count (1 B, 1..=3) || reserved = 0 (2 B) || repeated { kind:u8 (1|2) || reserved=0:u8 || len:u16 || record_bytes }`。
- 当 `T >= 360` 时，一条 3 记录 Bundle（约 356 B）即可让晚加入接收端在单帧内同时锁定 `ROOT` 并绑定 `MANIFEST_META` 与当前 `CHUNK_META`，将稳态控制帧开销降至约 2.65%（`k = 1`）。`T < 360` 自动回退为独立 `ROOT` / `OBJECT_META` 帧。

### 6.5 Inline Small (`AFI2`, `frame_type = 5`)
- 单分块微传输 1 帧直出快路径：`frame.object_id = transfer_id`，`sbn = 0, esi = 0`。
- 线格式：`magic "AFI2" (4 B) || schema = 1 (1 B) || manifest_codec:u8 (0|1) || data_codec:u8 (0|1|2) || reserved = 0 (1 B) || chunk_raw_size:u32 || manifest_len:u16 || data_len:u16 || encoded_manifest || encoded_data`。
- 仅当 `chunk_count == 1` 且编码后总长 `≤ T` 时启用。接收端完整执行有界解压、`transfer_id` 复算、Chunk Hash 与 §8 终验链，并沿用 3 帧异源切流防抖规则。

### 6.6 Inline FEC (`AFF2`, `frame_type = 7`)
- 多帧微传输快路径：`frame.object_id = transfer_id`，`sbn = 0`，`esi` 为源/修复符号序号。启用 `enable_inline_fec()` 后可将单块文件 + Manifest 拼接为 `[encoded_manifest || encoded_data]` 的单一 RaptorQ 对象免 `ROOT`/`META` 首帧直出并抗丢帧。
- 线格式：`magic "AFF2" (4 B) || schema = 1 (1 B) || manifest_codec:u8 (0|1) || data_codec:u8 (0|1|2) || reserved = 0 (1 B) || chunk_raw_size:u32 BE || manifest_len:u16 BE || data_len:u16 BE || symbol_data (T - 16 B)`。
- 接收端按与 `INLINE_SMALL` 相同的 §8 完整性链与 3 帧异源切流防抖规则恢复并校验。

---

## 7. 压缩编解码与调度

### 7.1 压缩注册表
| codec_id | 算法 | 约束 |
|---:|---|---|
| 0 | RAW | encoded == raw |
| 1 | Zstd | 单 Frame、windowLog ≤ 23 |
| 2 | XZ/LZMA2 | 单 Stream、解码内存 ≤ 128 MiB |

- **接收端 MUST 可解码全部三种 codec**（三端已实现：Native 走 zstd/xz2，Web 走 ruzstd/lzma-rs）；发送端按 §10.1 逐块自选算法，**RAW 恒合法**。
- 严格变小才压缩：压缩结果严格小于原始大小时方可使用压缩，否则必须为 RAW。

### 7.2 标准 Playlist 调度

下文的一个位置代表一个二维码。四码同屏时，每个显示帧包含四个连续位置。
每个对象的 K 为其源符号总数，R 为 `max(1, floor(K × redundancy_pct / 100))`。
调度只决定既有 AF2 帧的播放顺序和次数，保持线格式、身份绑定、二维码密度与扫码参数不变。

| 阶段 | 播放内容 |
|---|---|
| 启动 | ROOT × 4、MANIFEST META × 4、完整 Manifest 源符号。若 K < 4，用新鲜 Repair 补到 4 个符号 |
| 第 1 轮 | 依次播放各块的 K 个源符号与 R 个新鲜 Repair |
| 第 2 轮 | 每块 K + R 个新鲜 Repair。根据首轮实际 OTI 估算的接收缓存占用，按下述规则分批或延长 |
| 第 3 轮及其后的奇数轮 | 每块 4K + R 个新鲜 Repair。超出缓存预算时，第 5、9、13… 轮延长到 8K + R |
| 第 4 轮及其后的偶数轮 | 每块 K + R 个新鲜 Repair，缩短缺块重访时间 |
| 每次遍历之间 | MANIFEST META × 2 与 Manifest 的 K + R 个新鲜 Repair。长窗口继续轮播 ROOT 与 META |

允许在启动前选择第一个分块，默认从第 1 块开始。完整遍历从所选分块开始，按原顺序播放到
末尾后接回第 1 块，回到起点时才结束遍历。分块索引、清单顺序和三层身份不随播放起点改变。
接收端显示最小的缺失块号（界面从 1 开始），不能从已完成块数推算这个位置。

第 2 轮根据所有分块能否同时保留选择恢复方式，发送端无需反馈，也不推断实际丢帧率。

- 总分块数不超过 32 且预估保留状态不超过 64 MiB 时，至少有两块且预估占用达到 512 KiB 的传输分三次遍历。每块记 N = K + R。第一次发送 A = `ceil(N/10)`，第二次发送 B = `max(1, min(ceil(7N/20) + G, N-A-1))`，第三次发送 `max(1, N-A-B)`。起始块取 G = `min(122, ceil(3N/20))`，其余块取 G = 0。起始块较早补发一部分修复符号，以照顾错过开头的接收端。N ≥ 3 时三次合计仍为 N。单块或小传输保留一次完整窗口。
- 超出任一上限时，设分块总数为 C。用首轮最大的单块保留成本除入 64 MiB，向下取整后取与 C、32 的最小值 L。按播放顺序的最后 L 块可在内存中同时保留。若 `C - L + 1` 超过 128 或按 §12 的槽位大小计算超过 128 MiB，仍逐块连续发送 2K + R 个新鲜 Repair。多算的一个槽位供换入前临时写出。
- 其余超出内存的传输，先完整遍历一遍，每块发 `E = ceil((K+R)/10)` 个新鲜 Repair，优先补小缺口。再完整遍历一遍，前 C − L 块各连续发 `F = 2K + max(R-E, min(R, max(16, ceil(K/100))))`。即使临时文件不可用，仍有至少 2K 个修复符号。
- 若 L 只有 1，最后一块也连续发 F。若 L ≥ 2，末尾 L 块在这次完整遍历中各发 `A = min(ceil(31K/100), F-2)`，然后仅对这 L 块再按原序遍历两次，各发 `B = min(ceil(106K/100), F-A-1)` 和 `F-A-B`。三段合计 F。每段之间照常插入 Manifest 窗口。宿主应按核心报告的后继块预取。
- 以上调度仅改变合法帧的播放顺序与次数。接收端按对象和 ESI 路由，不依赖窗口边界。单个 4K + R 或 8K + R 稳健窗口仍能独立恢复，理论最低捕获率为 K/(4K+R) 或 K/(8K+R)，实际还需预留控制帧漏扫和解码开销。

每个分块窗口先发送一个 ROOT 和两个 CHUNK META。窗口包含至少 64 个数据或修复符号时，
开头八个位置依次为 `ROOT、META、META、符号、META、符号、符号、META`。
四个 META 分布在四个码位上，可抵抗整屏漏扫。这里的三个符号计入窗口预算。

分块窗口的前导序列结束后，根据全局二维码序号 n（从 1 开始，包含启动与所有窗口）插入控制帧。
令 K 为清单的源符号数，P = `min(8, ceil(K/8))`，W = `61 × max(32, ceil(3K/P))`。

| 阶段 | 位置 | ROOT | CHUNK META | MANIFEST META | Manifest Repair |
|---|---|---|---|---|---|
| n ≤ W | n mod 61 | 0 | 8、38 | 16 | 依序取前 P 个位置 |
| n > W | (n − W) mod 113 | 0、60 | 8、68 | 16 | 依序取前 Q 个位置 |

- 启动期修复位置依次为 `[24, 46, 4, 20, 42, 12, 30, 54]`。
- 稳定期修复位置依次为 `[24, 84, 46, 104, 36, 96, 12, 72, 54, 6, 28, 88, 42, 102, 50]`。K = 1 时 Q = 1，否则令 S = `min(P, max(ceil(P/2), ceil(K/96)))`，Q = `ceil(113S/61)`。
- 其余位置发送当前块符号。61 和 113 都与 4、8 互质，固定码位隔屏采集也能依次看到位置 0、8、16、24。稳定期内 ROOT 与 CHUNK META 各自的相邻位置间距均不超过 60。MANIFEST META 间距增加至 113，错过启动窗口的接收端可能需要多等一段时间才能获取清单。
- 启动与遍历间的独立清单窗口沿用各自的重复规则。取帧失败不得消耗序号或 Repair ESI。接收端不得依赖周期推断帧类型或对象身份。
- **CONTROL_BUNDLE 紧凑前导与稳态插播**（`T >= 360`）：启动阶段以 `CONTROL_BUNDLE(ROOT + MANIFEST_META) × 4` 替代原先 8 帧独立头；分块前导压缩为槽位 `0、4、7`（跨 4 码与 6 码双屏边界，短尾 `< 64` 仅发 `0、4`）；稳态插播周期仍为素数 61 / 113（与 1/2/4/6/8/12 均互质），在位置 `0、31`（启动期）和 `0、57`（稳定期）播发 3 记录 `CONTROL_BUNDLE`，在位置 `8` 等槽位播发 Manifest Repair，`k = 1` 时稳定期控制开销仅 `3/113 ≈ 2.65%`。
- **多 Source Block 轮询交错**：当单个编码对象包含多个 Source Block（`Z > 1`）时，源符号按 `SBN 0, 1, ..., Z-1` 轮询交错发射，避免突发丢屏集中击穿单一 Source Block。
- **超大文件 Epoch 1 分组恢复调度**：当分块总数 `C` 超出接收端 RAM（64 MiB）与磁盘临时符号缓存（128 MiB）联合容量（默认 8 MiB 分块下 `C > 22`，即 > 176 MiB）时，发送端将第 1 轮自动划分为每组不超过 `joint_cap - 4` 块的均衡分组（末尾组保留最大安全容量）。每个非末尾组播完本组源符号 + 冗余后，立即对该组执行一趟局部修复（累计约 `1.38K` 符号，覆盖 ≥75% 捕获率与单码遮挡），使接收端在切往下一组前即可全部落盘并清空 RAM 与磁盘临时槽；末尾组播完即结束第 1 轮（零丢帧直达完成），第 2 轮先对末尾组做 10% / 补足至 1.38K 两趟快速渐进修复，再对全文件做 `2K + R` 稳健遍历。

> 新鲜 Repair ESI 接近 24 位上限时 MUST 固定新鲜游标，并用独立游标显式循环重放合法的
> Repair 命名空间，禁止把新鲜游标回绕、panic、停止对象或退化为仅 Source 的流。仅 Source
> 重放会让固定四码位捕获者永久只看到约 1/4 Source；完整 Repair 重放仍维持上述捕获门槛。

---

## 8. 完整性校验链（强制顺序）

```text
① Frame CRC32 
  → ② Header/Meta 边界与预算校验 
  → ③ OTI 校验（先于建 Decoder）
  → ④ object_id + encoded_hash（解码前验证 META，恢复后验证字节）
  → ⑤ 解压窗口/内存/精确长度/尾随校验 
  → ⑥ Chunk Hash（校验 Manifest 表）
  → ⑦ Manifest Hash（校验 ROOT） 
  → ⑧ Entry Hash 
  → ⑨ Content ID 重算
```

---

## 9. 跨端职责分工

- **Rust Core 唯一实现**：帧/ROOT/META/Manifest/TLV 编解码、哈希与三层 ID 派生、路径校验、OTI 验证、状态机、有界解压接口、单一 Receiver Snapshot ABI。
- **宿主层（TS / Kotlin / C#）**：相机与屏幕捕获、QR 灰度解码、文件系统与 IndexedDB 落盘、UI 视图。禁止在宿主语言中镜像线格式协议。

---

## 10. 发送端预处理流水线（SHOULD）

1. **单趟读取**：entry hash、chunk hash、全文 content 派生在同一次读取中完成，禁止为哈希与分块分别通读。
2. **重发免哈希缓存**：发送端本地按 `(规范路径, size, mtime)` 缓存已算好的 entry_hash / chunk 表 / content_id；命中即零预处理直接开播。mtime 仅为本地缓存失效键，不进协议身份。
3. **惰性编码**：Chunk 的压缩与 RaptorQ 编码在播放开始后按 playlist 顺序惰性进行，降低峰值内存。

---

## 11. 断点恢复账本（宿主格式，非 wire）

```text
ledger_version, transfer_id, manifest_hash, content_id(Manifest 后写),
total_raw_size, chunk_raw_size, chunk_count, completed_bitmap, chunk_hash[](Manifest 后写)
```

- **提交顺序**：恢复 Encoded → 验 object_id/encoded_hash → 有界解压 → 验 chunk hash → pwrite → fsync 数据 → 写临时账本 fsync → 原子 rename 账本 → 内存置位。
- **重开复核**：重开任务必须重算已完成位对应范围的 chunk hash，不符位清零（治愈账本虚报）。
- **跨实例复用**：完成位以 `(transfer_id, chunk_index, raw_hash)` 判定，跨 codec、压缩 level、T、修复调度变化均可复用。
- **未完成 Decoder 切换**：同一 Transfer/T 下，同索引且字节完全相同的 META 保留现有 Decoder；若收到 object_id 自洽但编码字段不同的新 META，必须以新 Decoder 替换旧 Decoder。这样仅改变 Chunk codec/压缩参数而 Manifest Object ID 不变时也不会被旧实例永久占槽；不同 object_id 的 SYMBOL 仍严格隔离，绝不混入同一 Decoder。

---

## 12. 强制资源上限

| 项 | 上限 |
|---|---:|
| T | 256..=2400，8 对齐 |
| Manifest | 16 MiB |
| Entry 数 / 单路径 | 16384 / 1024 B |
| chunk_raw_size | 1..32 MiB 2 的幂（默认 8；`recommended_chunk_raw_size` 按总大小自适应 `1/2/4/8 MiB`） |
| chunk_count / 总大小 | 131072 / 4 TiB（`total_raw_size ≥ 1`） |
| 单 Encoded Object | 32 MiB（Manifest 16 MiB） |
| Source Blocks / ESI | 255 / < 2²⁴（新鲜 Repair 触顶后显式循环重放合法 Repair；新鲜游标不回绕） |
| zstd windowLog / XZ 内存 | 23 / 128 MiB |
| 活跃 Decoder（本仓库实现） | Manifest 1 + 未完成 Chunk 最多 32 个，共用 64 MiB 保留状态预算；`Pre-META` 64 槽环形缓存先到符号 |
| 每 Source Block 已接收唯一 ESI | `K + max(K/4, 64)`（超限后丢弃该 Decoder） |
| 未知 Object 符号缓存 | **0** |

接收端在建立 Chunk Decoder 前，按每个 Source Block 的唯一 ESI 上限预估符号、包和去重表的保留成本。
超预算时优先淘汰最久未收到新符号的 Chunk Decoder。重复 META 和重复符号不刷新顺序。该预算覆盖
在播放窗口之间保留的 Chunk Decoder 状态。临时译码、解压、Manifest 与宿主缓冲另行受各自上限约束。

宿主可在当前接收会话中提供至多 512 MiB 的临时文件，保存被逐出且所有 Source Block 的唯一符号数均尚未达到 K 的已绑定对象（单块与多 Source Block 均支持，每条符号头 4 字节打包 `(sbn << 24) | esi`）。每槽上限为 `chunk_raw_size + ceil(chunk_raw_size / 64)`，最多 128 槽，满时保留先写入的对象。索引、完整 META 与 BLAKE3 摘要保留在内存。相同 META 再次通过验证后才可恢复，恢复的数据计入进度估计，不能重复增加摄入计数。读写或摘要校验失败时放弃相应临时记录，继续等待线上符号。切换广播实例或传输时清空临时索引。临时符号不进入完成账本，进程重启后只恢复已提交的分块，仍须复验。

宿主还必须设置可落盘的传输总量上限，且在建立 Decoder 前检查 ROOT：Web/WASM 默认
8 GiB、Android 默认 16 GiB、桌面原生默认 128 GiB。协议的 4 TiB 是线格式上限，不是
单个设备必须承诺的资源额度。单向信道无法协商能力。Web 发送端通用模式限制为 8 GiB，
超出时须为本次传输明确选择 Android 或 Windows 原生接收端，按对应上限检查文件总量。
断点校验可在收码间隙逐块进行，交付前仍须完成所有分块及最终内容校验。写盘失败时宿主必须
停止摄入并显式报错，不得无限内存回退。

### 12.1 安全边界

AF2 v2 的 BLAKE3、Object ID 与 CRC 提供的是**意外损坏和对象混流检测**，不是发送者认证；
二维码画面也不加密。能看见画面的观察者可复制内容，能持续覆盖摄像头视野的攻击者可注入
另一条自洽广播。因此敏感内容必须在进入 AirFerry 前由用户使用受信工具加密，并通过带认证
的外部渠道核对文件摘要/Content ID；公共或对抗环境不得把“完整性校验通过”等同于“来源可信”。
加入发送者签名或分块 AEAD 会改变密钥分发、信任 UI 和线协议语义，必须以新的 Critical
Profile/后续 wire version 完整设计，不能在 AF2 v2 中静默启用而破坏跨端兼容。

---

## 13. 跨端能力矩阵

| 端 | 发送端支持 | 接收端支持 | 备注 |
|---|---|---|---|
| Native (Android / Windows) | RAW, Zstd, XZ | RAW, Zstd, XZ | 全功能（C 库绑定 `zstd` / `xz2`） |
| Web (WASM) | RAW, Zstd, XZ | RAW, Zstd, XZ | 全功能（纯 Rust `zrip` / `lzma-rust2` 编码，`ruzstd` / `lzma-rs` 解码） |

> **Web 发送端压缩实现**：Web/WASM 发送端使用纯 Rust 的 `zrip` 与 `lzma-rust2` 编码（`ruzstd` / `lzma-rs` 解码），严格遵守 §7.1"严格变小才压缩"的双端不变量（产物小于原始数据时才使用压缩标签，否则自动使用 RAW）。四端线格式与编解码能力 100% 闭合。
>
> **发送端选优策略（不进线格式，三规则平衡策略）**：发送端在预处理期（`开始传输` 时）对每个 Chunk 用
> `encode_chunk_balanced` 预编码，播放循环零压缩——
> ① **采样跳过**：每 Chunk 前 256 KiB 用 zstd-L1 与 xz-p2 试压，两者都压不到 98% 以下即判不可压缩（媒体/随机数据），直接 RAW、不做全量尝试；
> ② **best-of(zstd-L1, xz-p2)**：可压缩 Chunk 在两档间取小（p2 拿回 xz 大部分压缩率、编码速度约 7 倍于标准档）；
> ③ **速率门控升级**：仅当高压缩档（native 6|EXTREME / wasm 6）预估节省的传输时间大于其编码耗时（按播放速率 R = fps×T×码数 与实测编码吞吐校准），或单 Chunk 传输（≤1 chunk，等待有界）时，才升级到高压缩档。
> 预编码产物经 `PreencodedChunk` 通道进入发送器，核心侧强制校验严格变小不变量；任何预编码失败回退播放期惰性编码（`encode_chunk`），不影响可用性。

---

## 14. TLV 规则（ROOT / META / Manifest / Entry 四作用域）

```text
type:u16 || length:u16 || value          type & 0x8000 = Critical
```

- 同一作用域内 type **严格升序**、不得重复；length 累加与 body_len 必须 checked 后才切片。
- 未知 Optional → 跳过；未知 Critical → 拒绝所在结构并提示升级（fail-closed）。
- `0x4000–0x7FFF` / `0xC000–0xFFFF` 为实验/厂商段。
- 演进判定：新注解 → Optional TLV；新算法/新语义 → 注册表新码点 + Critical TLV；
  帧头布局变化 → wire_version+1。禁止复用已废弃码点。
- 预留方向：Ed25519 签名、分块 AEAD、SHA-256 注册（外部合规核验）、双向确认 Profile、CDC 分块。
- 已知 Entry 注解 TLV（均 Optional）：`0x0101` mtime_ms(u64)、`0x0102` unix_mode(u32)、
  `0x0103` mime(UTF-8 ≤ 255B)、`0x0104` type_class(u8，纯 UI 提示，非信任来源)。
- 已知 META 遥测 TLV（Optional）：`0x0201` `META_TLV_SWEEP_INFO`（`epoch: u16 BE || remaining_chunks_in_sweep: u16 BE`），发送端用于通告当前遍历轮次与剩余分块数，不改变 `ObjectMetaRecord` 语义去重（`matches_semantic` 忽略 `0x0201`）。
- 已知 ROOT TLV（Critical）：`0x8001` `compact_symbol_t(u16 BE)`——声明紧凑符号帧（`frame_type = 6`，16 B 头含 8 B `object_id[..8]` 短路由前缀 + T B 按 `(short_id, sbn, esi)` 确定性白化载荷 + 完整 4 B IEEE CRC-32，共 20 B 开销）的符号大小 `T = control_t + 8`，使控制帧（`30 + control_t = T + 22`）与紧凑符号帧（`20 + T`）共享同一光学码版本，且旧端遇到未知 Critical TLV 会 fail-closed 拒收并提示升级。

---

## 15. 光学承载层（标准 QR 与高速码 AF-Grid）

- 线协议 AF2 帧与光学承载层解耦：发送端可在**高速码 AF-Grid v2（`AG\x02`，向后兼容 `AG\x01`，新会话默认预设 `core/qr-protocol/profiles.json`；4 角 7×7 定位符 + 周边时序轨 + `N ≥ 105` 中心 `5×5` 弯曲畸变对齐靶 + `hdr_raw[5]` 8 位载荷变化摘要 `tag8` + 双备份 RS(16,10)/CRC-16 帧头 + 可配置交织 RS(255, 255-P) 载荷，默认 P=16 亦支持 24/32 最高 48，同密度 +16.6%～+19.8% 容量）**与**标准二维码（ISO 18004 EC-L，可随时切换，已有用户配置保持兼容）**之间切换，同屏码数支持 `1..=16` 自定义网格。
- 接收端统一解码核（`core/zxing-decoder`）在同一帧灰度图上自动探测并解出标准 QR 与 AF-Grid，无需人工切换开关。
