# AirFerry

> 完全离线的光学文件传输工具 · Fully Offline Optical File Transfer

通过**屏幕播放光码视频流 + 摄像头扫码恢复**传输文件与文字，全程不依赖互联网、局域网、蓝牙、USB 或 NFC，适用于物理隔离（Air-Gap）等无网络环境。

> **协议兼容性提示**：v2.0.0 采用全新的 **AF2 协议** 与 **AF-Grid 高速码**，与 v1.x（1.0–1.2）**不兼容**。请确保发送端与接收端均为 v2.0.0 及以上版本。
>
> **安全提示**：AirFerry 会校验数据完整性并防止跨传输混流，但**不加密**画面内容、**不认证**发送者身份。传输敏感文件前请先自行加密封装。

## 实测速率展示

| 默认档位手持峰值速度（6 码 · 1680 B） | 全屏手持极限速度（18 码 · 2400 B · AF-Grid） |
| :---: | :---: |
| <img src="docs/images/android-6code-speed.jpg" width="300" alt="AirFerry 默认档位 6码 1680B AF-Grid 手持扫码峰值速率展示（350 符号/秒，553.7 KB/s）" /> | <img src="docs/images/android-18code-peak.jpg" width="300" alt="AirFerry 18码 2400B AF-Grid 手持极限速率展示（1015 符号/秒，2.2 MB/s）" /> |
| **AF-Grid 默认档位（6 码 3×2 · 1680 B · 60 FPS · 5% 冗余）** + Android 原生 CameraX 手持扫码实测**峰值速率 553.7 KB/s**（1920×1080 采集 0% 丢帧、解码 5.8 码/帧、P95 45 ms、350 符号/秒） | **18 码 · 2400 B · AF-Grid 手持极限速度（6×3 · 60 FPS）** + Android 原生 CameraX 手持扫码实测**极限速率 2.2 MB/s**（1920×1080 采集 0% 丢帧、解码 17.0 码/帧、P95 178 ms、1015 符号/秒） |

---

## 快速体验（网页端）

无需安装客户端，打开浏览器即可使用：

| 用途 | 在线地址 | 离线单文件版 |
|------|----------|--------------|
| **发送端** | <https://UR-SillyB.github.io/AirFerry/> | 下载 `airferry-sender-web-standalone-v2.0.1.html` 双击打开 |
| **接收端** | <https://UR-SillyB.github.io/AirFerry/receiver/> | 下载 `airferry-receiver-web-standalone-v2.0.1.html` 双击打开（Chrome / Edge 支持本地直接调用摄像头） |

> 网页端受浏览器摄像头采集与解码能力限制，速度低于原生客户端。传输大文件或追求更高帧率稳定性，建议使用 **Android / Windows 原生接收端**。

---

## 各端支持

| 平台 | 角色 | 说明 |
|------|------|------|
| **Web / 单文件 HTML** | 发送 + 接收 | 免安装，支持文件/文件夹拖拽、文字消息、屏幕/标签页捕获与录像导入 |
| **浏览器扩展** | 发送 | Chrome / Edge（MV3 / MV2）与 Firefox（MV3 / MV2） |
| **Android App** | 接收 + 发送 | 原生 CameraX 扫码与屏幕发码，支持单文件/多文件导出与断点续传（Android 10+） |
| **Windows App** | 接收 | WPF 桌面端，支持摄像头、USB/HDMI 采集卡与屏幕/窗口捕获，支持持续接收模式（Windows 10+） |
| **iOS App** | 接收 | SwiftUI 原生接收端（iOS 16+，基于 FAST ZXing-C++，支持 AF-Grid 与标准二维码，内存上限 64 MiB） |
| **Python CLI / 库** | 发送 | 将本地文件离线编码为 MP4 二维码视频 |

---

## 核心特性

- **零网络单向传输**：发送端只管播、接收端只管扫，无需握手或回传确认；漏帧、乱序或部分遮挡会自动由后续修复码补齐。
- **AF-Grid 与标准二维码双模**：默认采用高密度 **AF-Grid**（同密度下比标准二维码多约 16.6%–19.8% 容量），也可随时切换为标准二维码；Web / Android / Windows / iOS 接收端均自动识别。
- **默认参数优化**：默认开启 **6 码并行（3×2）+ 5% 冗余**，兼顾速度与首轮完成率；6 码模式下建议将接收手机**横屏**对准屏幕，扫码效果更好。
- **智能压缩与完整性校验**：按分块自动在 RAW / Zstd / XZ 间择优压缩，并通过 BLAKE3 校验确保恢复内容逐字节一致。
- **多文件、文件夹与文字**：支持多文件与目录层级打包、文件与文字混发，以及纯文本消息一键复制/保存。
- **大文件分块与断点续传**：
  - Web 发送端默认支持最大 8 GiB；在开始前选择原生接收端可支持至 16 GiB（Android）或 128 GiB（Windows）。
  - 传输中断后保留接收端断点数据，重新选择相同内容并设置起始分块即可续传。

---

## 下载与使用

前往 [GitHub Releases](https://github.com/UR-SillyB/AirFerry/releases) 获取最新版本安装包。

### 1. Android 端
下载 `airferry-receiver-android-arm64-v2.0.1.apk` 安装即可（Android 10+），同时支持扫码接收与发送文件。

### 2. Windows 接收端
1. 安装 [.NET 8 Desktop Runtime](https://dotnet.microsoft.com/download/dotnet/8.0)。
2. 下载并解压 `airferry-receiver-windows-x64-v2.0.1.zip`，运行 `AirFerry.exe`。
3. 可选择摄像头、采集卡或「屏幕捕获」（支持框选屏幕区域、单击窗口或右键快速选定整屏）；开启「持续接收」后可连续保存多份文件到指定目录并自动去重。

### 3. 浏览器扩展（Chrome / Edge / Firefox）
- **Chrome / Edge**：优先拖入 `.crx` 安装；若被浏览器策略拦截，可下载对应 `.zip` 解压后，在 `chrome://extensions` 开启「开发者模式」并「加载已解压的扩展程序」。
- **Firefox**：发布的 `.xpi` 未经 Mozilla 签名，可在 Developer / Nightly / ESR 版中将 `about:config` 的 `xpinstall.signatures.required` 设为 `false` 后安装，或在 `about:debugging` 中临时加载。

### 4. iOS 接收端
目前需使用 Xcode 从源码编译安装（iOS 16+），详见 [iOS 构建指南](docs/build-ios.md)。已集成 FAST ZXing-C++ 与 AF-Grid，可直接使用默认 6 码 AF-Grid 或标准二维码对准屏幕扫码。

### 5. Python 离线转视频
适合先将文件渲染为 MP4 视频再离线播放：

```bash
python -m pip install ./apps/python
airferry report.pdf report.mp4
```

详细参数见 [Python 构建指南](docs/build-python.md)。

---

## 仓库结构与从源码构建

```
AirFerry/
├── core/        # Rust 核心（AF2 协议、RaptorQ 编解码、AF-Grid/QR 渲染、ZXing-C++ 解码封装）
├── apps/
│   ├── web/     # 网页端、单文件版与浏览器扩展（React + TypeScript + WASM）
│   ├── scanner/ # Android 端（Kotlin）
│   ├── windows/ # Windows 端（C# WPF）
│   ├── ios/     # iOS 端（SwiftUI）
│   └── python/  # Python MP4 发送端（PyO3）
├── scripts/     # 跨端构建、打包与版本校验脚本
└── docs/        # 协议规范与各端构建文档
```

环境搭建请参考 [开发环境搭建](docs/dev-setup.md)，各端具体构建方式见：

- [浏览器扩展与网页端](docs/build-web-targets.md)
- [Android 端](docs/build-android.md)
- [Windows 端](docs/build-windows.md)
- [iOS 端](docs/build-ios.md)
- [Python 端](docs/build-python.md)
- [AF2 协议规范](docs/SPEC.md) · [系统架构](docs/architecture.md) · [API 参考](docs/api.md) · [更新日志](CHANGELOG.md)

---

## 致谢

- [RaptorQR](https://github.com/infrost/RaptorQR)（MIT，© 2026 Haixiang）— 同样基于 Rust → WASM RaptorQ 喷泉码管线与并行二维码播放的离线光学传输工具，AirFerry 在架构方向上参考了其先行探索。
- [cberner/raptorq](https://github.com/cberner/raptorq) — 核心依赖的 RFC 6330 RaptorQ Rust 实现。

## 友情链接

- [linux.do](https://linux.do) — 真诚、友善、实用的开源技术社区

## 许可证

本项目当前采用 **MIT + NO CLAUDE License (MITNC-1.0)**（`LicenseRef-MITNC-1.0`），详见 [LICENSE](LICENSE)。该协议属于源代码可用（Source-available）协议，除排除条款所列主体（Anthropic / Claude 等）外允许自由使用、修改、分发和商用。

在此变更前已发布的版本，以及外部贡献者在原 MIT 协议下提交的既有代码（如 `caesarvan` #17、`uiharuayako` #10），仍保留原 **MIT License**（见 [LICENSE-MIT](LICENSE-MIT) 与 [NOTICE](NOTICE)）。
