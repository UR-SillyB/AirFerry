# AirFerry Python（AF2 2.0）

将文件转换成可由 AirFerry 接收端扫描的 MP4 二维码视频。Python 负责接口与视频输出；AF2 线格式、BLAKE3 三层身份（Content ID / Transfer ID / Object ID）、RaptorQ 编码、§9.2 自动播放列表和每 Chunk 压缩编解码直接复用项目的 Rust 核心（`af2`、`qr-protocol`、`transfer-engine`）。

Python 包版本跟随仓库根 `Cargo.toml [workspace.package].version`（`version.workspace = true` + `pyproject.toml dynamic = ["version"]`），不会与版本事实源漂移。当前提供构建配置，尚未发布到 PyPI。

## 安装与使用

需要 CPython 3.10 或更新版本。当前源码安装需要完整 AirFerry 仓库、Rust（≥ 1.83，pyo3 0.28 要求）和本机 C/C++ 工具链：

```bash
# 在 AirFerry 仓库根目录
python -m pip install ./apps/python
```

```python
from airferry import file_to_video

result = file_to_video("report.pdf", "report.mp4")
print(result.path, result.frame_count, result.transfer_id_hex)
```

```bash
airferry report.pdf report.mp4
airferry report.pdf report-4qr.mp4 --qr-count 4 --fps 30 --compression auto
python -m airferry report.pdf report.mp4 --overwrite
```

安装可以联网；安装完成后，压缩、RaptorQ、二维码和视频编码均在本机完成，不调用在线服务、不发送遥测，也不在运行时补下载模型或编码器。`imageio-ffmpeg` 的平台 wheel 在安装时带入 FFmpeg；运行时使用该 wheel 自带的可执行文件，缺失就报错。

输入、输出和临时目录按普通文件 I/O 处理，不限制存储位置。可使用 UNC、映射盘、符号链接及 NFS 等挂载路径；`file://` URL 会转换为文件系统路径，含 UNC 主机形式。网络存储的正常读写可能产生网络流量。

需要在隔离环境安装时，先在相同系统与 CPU 架构的联网环境准备本包 wheel 和所有依赖的 wheel，再复制到隔离设备：

```bash
python -m pip install --no-index --find-links ./wheelhouse airferry
```

“离线”指编码计算不依赖线上服务或运行期组件下载，不限制用户选择的文件存储。

## 接口

```python
file_to_video(
    input_path,
    output_path,
    *,
    fps=30,
    qr_count=1,
    module_size=4,
    symbol_size=1432,
    redundancy_pct=50,
    repeats=1,
    compression="auto",
    overwrite=False,
    progress=None,
)
```

| 参数 | 含义 |
|------|------|
| `input_path` / `output_path` | 文件系统路径或 `file://` URL；输出必须为 `.mp4`，父目录需已存在 |
| `fps` | 视频帧率，整数 1–120，默认 30 |
| `symbol_size` | AF2 线格式 payload 区 T，默认 1440；**256–2400 且按 8 对齐**（SPEC §5） |
| `qr_count` | 每视频帧 1 个或 4 个（2×2 布局）协议二维码 |
| `module_size` | 每个二维码模块的整数像素边长，1–16，默认 4 |
| `redundancy_pct` | 每 Chunk 源符号之外的修复比例，1–100，默认 50 |
| `repeats` | 视频包含的完整 AF2 epoch 数，整数 1–100，默认 1 |
| `compression` | `auto`、`none`、`zstd` 或 `xz`；按 **每 Chunk** 选择编解码器，压缩结果必须严格小于原始 Chunk，否则回退 RAW（SPEC §10.1） |
| `overwrite` | 默认拒绝覆盖；显式设为 `True` 才替换已有输出 |
| `progress` | 可选回调，接收 `VideoProgress`（已写帧数、总帧数、当前 Chunk 索引、Chunk 总数、当前 epoch） |

返回不可变 `VideoResult`，包含 `path`、`width`、`height`、`frame_count`、`fps`、`transfer_id_hex`（128 位 Transfer ID）、`content_id_hex`（256 位 Content ID）、`chunk_count`、`original_size`、`compression`（策略名）；`duration` 属性返回秒数。进度回调抛出异常可取消转换，已有输出仍会保留。

```python
from airferry import file_to_video

def show_progress(progress):
    print(f"{progress.frames_written}/{progress.total_frames} "
          f"chunk={progress.chunk_index} epoch={progress.epoch}")

result = file_to_video(
    "archive.zip",
    "archive.mp4",
    qr_count=4,
    progress=show_progress,
)
```

视频采用 H.264、CRF 18、`yuv420p`。二维码使用整数倍最近邻放大，每码四模块白边；默认单码画面 532×532、四码画面 1064×1064。AF2 会话内所有帧的 payload 区恒为 T 字节，因此同一视频的二维码版本恒定、画面尺寸稳定。输出在同目录临时文件中完成编码，成功后才提交；出错会清理临时结果。默认不覆盖的发布优先使用原子操作；文件系统不支持硬链接时，改为独占创建目标后复制。

## 协议与有限视频（AF2）

处理流程（全部有界内存，支持任意大文件）：

1. **单趟流式哈希**：BLAKE3 计算条目哈希（`entry_hash`）与每个 8 MiB（`chunk_raw_size`，协议允许 1/2/4/8/16/32 MiB）Chunk 的 `chunk_hash`；只有 32 字节摘要进入内存。
2. **Manifest**：`build_manifest_from_hashes` 构建规范 Manifest（NFC 路径、Chunk 哈希表、Content ID 派生）。空文件被明确拒绝——AF2 wire v2 不能编码零字节规范流。
3. **流式 Sender**：`Af2Sender::from_manifest_streamed`；播放到达某 Chunk 时才从原文件读取该 Chunk、按策略编码并 staging（`ChunkNotStaged` 自动 stage 后重试），窗口移开后释放。
4. **播放**：§9.2 自动播放列表——Bootstrap（ROOT × 4 → MANIFEST META × 4 → Manifest 源符号全量一遍）+ 每个 Chunk 的源符号与冗余修复符号 + epoch 之间的 Manifest 恢复窗口。`next_qr()` 在完整播放 `repeats` 个 epoch 后返回 `None`，视频帧数有界、不死循环。

每 Chunk 压缩策略：

- `auto`：`encode_chunk_balanced` 平衡策略（采样跳过 → zstd-L1/xz-p2 取优 → 按 `channel_bps = fps × T × qr_count` 的 R 门控升级），单 Chunk 传输无条件尝试高比例 preset；
- `none`：强制 RAW；
- `zstd` / `xz`：仅当编码结果**严格小于**原始 Chunk 时使用对应 tag，否则回退 RAW。

`repeats > 1` 会在后续 epoch 中继续发射全新单调递增 ESI 的 RaptorQ 修复符号（循环播放已生成的同一 MP4 则不会增加新符号）。丢失过多不同符号时可提高 `repeats`、`redundancy_pct` 或降低帧率 / 增大模块像素。

Python 发送端无需管理会话 ID：Transfer ID / Content ID 由内容 + 路径 + `chunk_raw_size` 决定（BLAKE3，SPEC §4），改变编码参数或文件内容自然得到不同身份。

## 测试

```bash
# 仓库根目录
cargo test -p airferry-python --lib
python -m pytest apps/python/tests
python -m pytest apps/python/tests -m "not slow"   # 跳过大型文件用例
python -m pytest apps/python/tests -m interop      # 真实 MP4 往返
```

`interop` 测试实际生成 MP4，解码视频画面、通过 ZXing-C++ 提取原始 AF2 线帧字节，交给独立的 Rust `python_video_verify` 工具（`transfer-engine` example）经 `ReceiverSession` 恢复，并要求 `is_complete()`、§13 `verify_final_stream` 通过与原文件逐字节一致。

开发、构建与发布流程见 [`docs/build-python.md`](../../docs/build-python.md)。