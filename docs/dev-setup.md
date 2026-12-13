# 开发环境搭建 (Development Setup)

## 概述

AirFerry 的开发需要以下工具链：Rust（核心库）、Node.js（浏览器扩展）、JDK + Android SDK/NDK（Android App）；完整 Windows 桌面构建还需 Windows + .NET 8 + CMake/MSVC。

Python 发送端从源码构建需要 CPython 3.10+、Rust stable（绑定 crate 声明最低 1.83）和本机 C/C++ 编译器；安装对应平台 wheel 不需要 Rust。安装可以联网，安装后压缩、QR 和 MP4 编码在本机完成，不依赖在线服务或运行期组件下载。文件存储位置不受限制，可使用正常网络文件系统路径及 `file://` URL。详见 [Python 构建指南](build-python.md)。

## 1. Rust 工具链

```bash
# 安装 Rust（https://rustup.rs）
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# 验证
rustc --version   # ≥ 1.89（锁定依赖含 Rust 2024 edition 及 zrip 0.8.6）
cargo --version
```

## 2. WebAssembly 工具

```bash
# 添加 WASM 编译目标
rustup target add wasm32-unknown-unknown

# 安装 wasm-pack（钉住版本：未锁版本时 crates.io 发新版会静默改变
# WASM 产物/toolchain 行为；CI 同样钉 0.15.0）
cargo install wasm-pack --locked --version 0.15.0
```

## 2.5 Emscripten（接收端 QR 解码后端必需）

网页/扩展接收端的 QR 解码只有自编译的 FAST ZXing-C++ 一个后端
（`scripts/build-fastzxing.sh` 产出 `airferry_zxing.js/.wasm`，FAST-only、无回退），
需要 `emcc`/`em++` 与 CMake 3.22+：

```bash
# emsdk（验证过 3.1.64；CI 钉同版本，与 core/zxing-decoder/link-wasm.sh 一致）
git clone https://github.com/emscripten-core/emsdk.git
cd emsdk && ./emsdk install 3.1.64 && ./emsdk activate 3.1.64
source ./emsdk_env.sh   # 把 emcc/em++ 加入 PATH（每个新 shell 都需 source）

# 验证
emcc --version
```

缺少 Emscripten 时，`./scripts/build-all.sh web` 与任何 web 构建的 prebuild
都会直接失败（不会降级到其它解码后端）。

## 3. Android 工具链

### Android SDK + NDK

```bash
# 安装 Android command-line tools（macOS）
brew install --cask android-commandlinetools

# 设置环境变量（加入 ~/.zshrc 或 ~/.bashrc）
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
export ANDROID_SDK_ROOT=$ANDROID_HOME
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"

# 安装 SDK 组件
sdkmanager "platform-tools" "platforms;android-34" "build-tools;34.0.0"
sdkmanager "cmake;3.22.1"
sdkmanager "ndk;27.0.12077973"

# 验证
adb version
```

### Android Rust 交叉编译

```bash
# 添加 Android 编译目标
rustup target add aarch64-linux-android armv7-linux-androideabi \
                 i686-linux-android x86_64-linux-android

# 安装 cargo-ndk
cargo install cargo-ndk
```

## 4. Node.js（浏览器扩展）

```bash
# 安装 Node.js（推荐 22，CI 钉 22；最低支持 18：https://nodejs.org 或 brew install node）
node --version   # 推荐 v22.x，最低 ≥ 18
npm --version

# 可选：pnpm
npm install -g pnpm
```

## 5. JDK（Android 构建）

```bash
# JDK 17
brew install --cask temurin@17

export JAVA_HOME=$(/usr/libexec/java_home -v 17)
```

## 6. Windows 桌面工具链

仅在 Windows 10/11 上安装 .NET 8 SDK、CMake 3.22+，并在 Visual Studio 2022 Installer 勾选 **Desktop development with C++**。权威构建入口会依次生成 Rust 引擎 DLL、共享 ZXing-C++ DLL 和 WPF 应用：

```powershell
.\scripts\build-windows.ps1       # 构建
.\scripts\build-windows.ps1 -Pack # 构建并打包
```

详见 [build-windows.md](build-windows.md)。

## 快速验证

```bash
# 克隆项目
git clone <repo-url> AirFerry
cd AirFerry

# 1. 测试核心库（全部单元 + 集成测试，跨 raptorq-core / qr-protocol / transfer-engine）
cargo test

# 2. 构建 WASM 核心
cd apps/web
npm ci
npm run wasm

# 2.5 编译 FAST ZXing-C++ WASM（接收端解码后端，需 Emscripten，见上文 2.5）
../../scripts/build-fastzxing.sh

# 3. 构建浏览器扩展 / web 发送端 / 接收端 / 两个单文件版
npm run build:all   # 已包含 build:receiver:standalone

# 4. 构建 Rust Android 库
cd ../..
cargo ndk -t arm64-v8a -o apps/scanner/app/src/main/jniLibs \
  build -p transfer-engine --features jni --release

# 5. 构建 Android APK
cd apps/scanner
./gradlew :app:assembleDebug    # Release 签名需 keystore.properties，见 build-android.md
```

> 更省事的方式：直接在仓库根目录跑 `./scripts/build-all.sh release`，一步完成 WASM + 浏览器扩展 + APK 构建并打包（含 crx/xpi 签名）到 `dist/`。

## 环境变量汇总

```bash
# 加入 ~/.zshrc 或 ~/.bashrc
export ANDROID_HOME=/opt/homebrew/share/android-commandlinetools
export ANDROID_SDK_ROOT=$ANDROID_HOME
export JAVA_HOME=$(/usr/libexec/java_home -v 17)
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
```

## 常见问题

### wasm-pack 构建失败：`clang: error: unknown target triple 'wasm32-unknown-unknown'`

确保已添加 WASM 目标：`rustup target add wasm32-unknown-unknown`

### cargo-ndk 构建失败：`failed to find tool "aarch64-linux-android-clang"`

NDK 未在 PATH 中。设置 `NDK_HOME` 并将 NDK 工具链加入 PATH：

```bash
export NDK_HOME=$ANDROID_HOME/ndk/27.0.12077973
export PATH="$NDK_HOME/toolchains/llvm/prebuilt/$(uname -m)-linux-android/bin:$PATH"
```

### Android 构建失败：`NDK from ndk.dir ... disagrees with android.ndkVersion`

确保 `local.properties` 中的 NDK 版本与 `app/build.gradle.kts` 的 `ndkVersion` 一致。

### ZXing-C++ 首次构建缓慢

CMake 首次会下载并校验固定 commit 的 zxing-cpp 源码归档后编译（约 1–2 分钟）。后续构建使用缓存，不执行 Git 更新。

### Release APK 签名：找不到 keystore / 签名配置

`assembleRelease` 的签名由 `apps/scanner/keystore.properties`（git-ignored）驱动。缺少文件、字段或 keystore 时 release 任务会失败，不会生成 debug 签名伪装的发布包。按 [build-android.md](build-android.md#关于-release-签名) 创建配置并指向 release keystore。
