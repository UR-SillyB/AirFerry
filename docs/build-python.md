# Python 发送端：文件转视频（AF2 2.0）

Python 包位于 `apps/python/`，发行名称为 `airferry`，导入名称为 `airferry`。包版本不是独立事实源：`apps/python/Cargo.toml` 使用 `version.workspace = true`，`pyproject.toml` 通过 `dynamic = ["version"]` 从 crate 读取，因此始终与根 `Cargo.toml [workspace.package].version` 一致。当前提供可安装源码和 wheel/sdist 构建流程，尚未发布 PyPI。

## 从源码安装

需要完整仓库、CPython 3.10+、Rust ≥ 1.89（工作区锁定依赖的最低要求）stable 和本机 C/C++ 构建工具。Windows 使用 MSVC 工具链；Linux/macOS 需要可用的 C 编译器以静态编译内嵌的 Zstd/XZ 依赖（无需系统 Homebrew `xz` 动态库）。

```bash
# 仓库根目录，建议先激活虚拟环境
python -m pip install ./apps/python

# 安装测试依赖
python -m pip install "./apps/python[test]"
```

普通用户安装适配本机的预编译 wheel 时无需 Rust/C 编译器。PyO3 扩展使用 `abi3-py310`，面向启用 GIL 的 CPython 3.10+；不声明 PyPy、free-threaded Python 或未验证平台的支持。

## 转换文件

```python
from airferry import file_to_video

result = file_to_video("data.zip", "data.mp4")
print(result.transfer_id_hex, result.chunk_count, result.frame_count)
```

```bash
airferry data.zip data.mp4 --qr-count 4 --fps 30
python -m airferry data.zip data.mp4 --compression xz --overwrite
```

完整参数与进度回调见 [`apps/python/README.md`](../apps/python/README.md)。接口默认 30 fps、单码、模块 4 像素、50% 修复比例、1 个 epoch 和 `auto` 压缩。

## AF2 协议参数（2.0）

Python 扩展直接调用 `af2`、`transfer-engine` 和 `qr-protocol`，复用 vendored `fast_qr` 的固定 mask 路径，不另外实现线格式。v1 的会话 ID / 描述符 / 分段 / SHA-256 / CRC32 概念在 AF2 中全部不存在：

- **身份**：BLAKE3-256 三层体系（SPEC §4）。`content_id_hex`（256 位，内容 + 路径结构指纹）与 `transfer_id_hex`（128 位，内容按 `chunk_raw_size` 切块的身份）由核心派生并暴露在 `VideoResult`；改变 `chunk_raw_size` 会改变 Transfer ID 而不改变 Content ID。
- **哈希**：全链路 BLAKE3。构造时单趟流式计算条目哈希与每个 Chunk 的 `chunk_hash`（`build_manifest_from_hashes` 有界内存路径），staging 时以预算摘要直接通过核心校验。
- **symbol_size**：AF2 线 payload 区 T，必须 `256..=2400` 且 8 字节对齐，默认 1432（SPEC §5）。每帧总长恒为 `T + 30` 字节，会话内 QR 版本恒定。
- **chunk_raw_size**：规范 Chunk 大小，协议允许 1/2/4/8/16/32 MiB（`af2::root::CHUNK_SIZES`），默认 8 MiB。原生层可配置；`file_to_video` 当前使用默认值。
- **per-chunk 压缩**（SPEC §10.1，严格变小才压缩）：`auto` 调用 `encode_chunk_balanced`（采样跳过 + zstd-L1/xz-p2 取优 + 按 `channel_bps = fps × T × qr_count` 的 R 门控升级；单 Chunk 无条件尝试高比例 preset）；`none` 强制 RAW；`zstd`/`xz` 仅严格小于时采用，否则回退 RAW。zstd 受接收器兼容窗口 `windowLog ≤ 23` 限制（qr-protocol 编码器强制）；xz 使用 preset 6 路径。
- **自动播放列表**（SPEC §9.2）：Bootstrap（ROOT × 4 → MANIFEST META × 4 → Manifest 源符号一遍）→ 每 Chunk 窗口（ROOT × 1 → META × 2 → 源符号 + 冗余修复符号）→ epoch 间 Manifest 恢复窗口；期间 ROOT/META/Manifest 按 ~31/~17/~8 的节奏交织。`repeats` 决定视频包含的完整 epoch 数；原生层按 `epoch()` 感知终止（epoch 计数器在上一 epoch 最后一帧的内部调用中翻转，终止判断发生在生成之前，帧数有界且完整覆盖 Bootstrap + 全部源符号 + 修复符号 × repeats）。
- **有界内存**：任意大文件均可——构造只保留 32 字节摘要表，播放按需从原文件读取、编码并 staging 单个 Chunk，窗口移开即释放。`total_frames()` 用一次同策略的模拟遍给出精确帧数（供进度条与一致性断言），模拟与真实播放共享确定性编码，结果必然一致。

`repeats` 重复完整 epoch，不增加独立修复信息；循环播放同一有限 MP4 也不能补足始终未成功扫描的不同符号。现场需要根据曝光、缩放、屏幕和摄像头调整帧率或模块尺寸。

## 文件存储与离线约束

安装阶段可以联网获取依赖。安装完成后，压缩、RaptorQ、QR 矩阵和 MP4 编码均在本机执行，不调用在线服务，不发送遥测，也不在运行时补下载模型或编码器。`imageio-ffmpeg` 的平台 wheel 在安装时提供 FFmpeg；运行时使用该 wheel 自带的二进制，缺少二进制或 H.264 编码器时清晰报错。

文件存储按普通文件系统语义处理：UNC、远程映射盘、reparse point、符号链接、NFS 等正常路径均可；`file://` URL 会转换为文件系统路径，含 UNC 主机形式。输出路径只接受 `.mp4`，父目录必须已存在；默认不覆盖已有文件。编码器先写输出同目录的临时文件，成功退出后提交，失败清理临时文件。不支持文件夹与空文件（AF2 wire v2 拒绝零字节规范流）；文件名须为合法 AF2 规范路径（NFC、UTF-8、≤ 255 字节、无分隔符与控制字符）。

为隔离设备准备安装材料时，在相同系统和 CPU 架构的联网设备上先构建本包 wheel，再收集依赖：

```bash
# 示例 wheel 路径需替换为本机实际构建结果
python -m pip download --only-binary=:all: --dest wheelhouse ./dist/python/airferry-<version>-cp310-abi3-win_amd64.whl
```

将整个 `wheelhouse/` 复制至隔离设备后执行：

```bash
python -m pip install --no-index --find-links ./wheelhouse airferry
airferry data.zip data.mp4
```

依赖和二进制必须预先完整准备；生成视频时不进行补下载。

## 测试与构建

```bash
# 仓库根目录
cargo test --workspace
cargo test -p airferry-python --lib
python -m pytest apps/python/tests
```

`cargo test -p airferry-python --lib` 在纯 Rust 内完成端到端验证：`NativeTransfer` 收集 AF2 帧 → 喂给 `transfer_engine::ReceiverSession` → `is_complete()` + §13 `verify_final_stream` + 原始字节逐字节一致，覆盖 `auto`/`none`/`zstd`/`xz`、单块与多块（含 1 字节尾块）边界、非法参数拒绝与 epoch 有界性。测试不依赖本机 Python 解释器（pyo3 仅参与链接）。

`interop` 测试实际生成 MP4，再解码视频画面、通过 ZXing-C++ 提取原始线帧字节，交给 `core/transfer-engine/examples/python_video_verify.rs`（独立二进制，支持长度前缀记录文件或原始帧目录两种输入）经 `ReceiverSession` 恢复并比较原文件。`slow` 用于较大文件用例：

```bash
python -m pytest apps/python/tests -m "not slow"
python -m pytest apps/python/tests -m interop
```

离线编码测试使用本地样本，启动全新 Python 进程、在导入包之前通过 audit hook 禁止全部 `socket.*` 事件，再实际生成四码 MP4；另验证 FFmpeg 的灰度输入走管道、MP4 输出走文件 API。

构建工具采用 [maturin 的混合 Python/Rust 项目布局](https://www.maturin.rs/project_layout.html)，`pyproject.toml` 负责 Python 元数据，Python 版本从 crate（工作空间对齐）读取。最低 maturin 版本为 1.15，以避开旧版本的 workspace 源码包处理问题。maturin 的 sdist 收集本地 path 依赖，源码包必须包含共享 crate 和 vendored `fast_qr`；发布前应从源码包本身重建 wheel，验证没有隐含依赖仓库外部文件。

`apps/python/Cargo.toml` 特意将 `fast_qr` 声明为直接 path 依赖：仅有根 workspace 的 `[patch.crates-io]` 时，maturin 不会自动把该 vendored crate 收进 sdist。不要因 Rust 代码未直接引用该依赖而删除它。`pyproject.toml` 只显式纳入 `tests/*.py`，并排除旧 `dist/`、虚拟环境、Python 缓存及已编译扩展。

```bash
python -m pip install "maturin>=1.15,<2" build twine
python -m build --wheel --sdist apps/python --outdir dist/python
python -m twine check dist/python/*

# 在仓库根目录，以实际生成的 sdist 文件名为准
python -m pip wheel --no-deps --wheel-dir dist/sdist-check dist/python/airferry-<version>.tar.gz
```

源码包重建使用临时解包目录；不要用源码树已有 `_native` 文件冒充 wheel 验证。产物、虚拟环境、`__pycache__` 和原生扩展均不提交 Git。

## CI

`.github/workflows/python.yml` 为 Windows x64、Linux x64（manylinux2014）、macOS Intel 与 Apple Silicon 构建 abi3 wheel，并安装生成的 wheel 运行测试；另一个 job 检查 sdist 中 vendored QR 文件完整且不含缓存/旧制品，再从 sdist 重新构建 wheel。真实离线编码测试在依赖安装完成之后执行。CI 固定 maturin 1.15.0，并将制品保留为 GitHub Actions artifacts。

推送相关源码、pull request 和手动 `workflow_dispatch` 均只执行构建与验证，不创建 Release，也不上传 PyPI。未来首次发布前需要确认 PyPI 发行名称、账户权限、最终版本以及目标平台制品。