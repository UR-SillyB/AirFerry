# iOS 原生接收端

`apps/ios` 使用 SwiftUI、AVFoundation 采集相机原生 Y 灰度平面，经同一套 C++ `core/zxing-decoder`（FAST ZXing-C++ + AF-Grid 解码与 ROI 追踪）解码后，直接交给同一 Rust `transfer-engine` C ABI。无需服务器、网页或运行期网络。

## 构建

需要 macOS、完整 Xcode（iOS SDK）、Rust stable/rustup、CMake 与 XcodeGen：

```bash
brew install rustup xcodegen cmake
export PATH="$(brew --prefix rustup)/bin:$HOME/.cargo/bin:$PATH"
rustup toolchain install stable --profile minimal
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
cd apps/ios
xcodegen generate
xcodebuild -project AirFerry.xcodeproj -scheme AirFerry \
  -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
```

Xcode pre-build 自动使用 `build-rust.sh` 编译当前源码的静态库（`--locked`、`cffi`），
分别放入 `Native/iphoneos` 或 `Native/iphonesimulator`，不提交二进制。
设备为 arm64，模拟器支持当前主机 arm64/x86_64；不生成跨架构 universal 模拟器库。
真机安装：打开生成的工程，选择自己的签名 Team 和设备后运行。未提供签名身份时只能构建未签名产物，不能直接分发 IPA。

## 使用和范围

1. 发送端支持**AF-Grid**（含多码并行）或**标准二维码**播放，接收端自动识别（不再受限于系统 Vision）。
2. iOS 点击“开始接收”并允许摄像头权限，对准完整二维码区域。
3. 符号数量实时显示；暂停保留当前内存进度，进入后台自动暂停，重置切换文件。
4. 完成后 Rust 解压（Raw/Zstd/XZ）并执行 AF2 终检（chunk 哈希 + Manifest 入口哈希 + Content ID），再按安全相对路径原子保存单文件、文字或多文件包。
5. 列表点击文件打开系统分享面板，可存储到“文件”或发送给其他 App。

当前仅在内存中组装，上限 **64 MiB**，不支持进程退出后的断点恢复、视频导入、发送或后台摄像头接收。
接收文件保存在 Documents，每次接收单独 UUID 目录，不覆盖已有文件；过滤路径分隔符和控制字符。
应用不发起网络请求；用户主动分享以及系统备份受用户系统设置控制。

## 验证

```bash
# 仓库根目录
swiftc apps/ios/AirFerry/QRBytes.swift apps/ios/Tests/main.swift -o /tmp/airferry-ios-tests
/tmp/airferry-ios-tests
cargo test --locked -p transfer-engine --features cffi
bash apps/ios/test-integration.sh
```

Swift 检查 V9/V10/V27/V40 长度位数、0x00–0xff 二进制、ECI、截断、非法模式及 CRC32 标准向量；另以 Core Image 生成 byte-mode 二维码，经 Vision 识别并验证二进制往返。
AirFerry 发送端明确使用 byte-mode；不尝试将任意数字/字母二维码当作协议帧。
`ios_fixture` 生成 AF2 Raw/Zstd/XZ 二进制流与 6 码 AF-Grid 灰度图用例，Swift Integration 通过实际 C++ `airferry_zxing` + Rust C ABI 恢复并比较全部字节，验证 AF-Grid 追踪、AF2 BLAKE3 完整性校验和路径隔离。
CI 执行上述测试并编译未签名模拟器应用。真机验收仍需实际摄像头：权限拒绝/恢复、单码与四码、
Raw/Zstd/XZ、丢帧循环、暂停/后台/恢复、重名接收、导出后比较 SHA256。
模拟器无后置摄像头会显示清晰错误，不能用模拟器编译成功代替扫码验收。
