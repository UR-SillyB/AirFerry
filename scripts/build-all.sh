#!/usr/bin/env bash
set -euo pipefail

# ====================================================================
# AirFerry 一键构建脚本
# 用法:
#   ./scripts/build-all.sh              # 构建全部（发送端 + 扫码端）
#   ./scripts/build-all.sh sender       # 仅构建浏览器发送端
#   ./scripts/build-all.sh scanner      # 仅构建 Android 扫码端
#   ./scripts/build-all.sh windows      # 仅构建 Windows 端（须 Windows + .NET 8 SDK + CMake/VS C++）
#   ./scripts/build-all.sh wasm         # 仅构建 Rust WASM
#   ./scripts/build-all.sh dist         # 仅打包：把已构建的产物复制/签名到 dist/
#   ./scripts/build-all.sh dist-upload-list  # 打印可安全上传到 Release 的产物清单（排除密钥）
#   ./scripts/build-all.sh release      # 构建 + 打包到 dist/（发送 crx/xpi/zip + APK）
#
# 产物（dist/，均 git-ignored，通过 GitHub Release 分发）:
#   airferry-receiver-android-arm64-v<VER>.apk  Android 接收端 APK
#   airferry-receiver-windows-x64-v<VER>.zip    Windows 接收端（WPF + Rust/ZXing-C++ DLL + OpenCV）
#   airferry-sender-chrome-mv3-v<VER>.crx       Chrome/Edge MV3（已签名 Cr24）
#   airferry-sender-chrome-mv3-v<VER>.zip       Chrome/Edge MV3（解压加载回退）
#   airferry-sender-chrome-mv2-v<VER>.crx       Chrome/Edge MV2（已签名 Cr24）
#   airferry-sender-chrome-mv2-v<VER>.zip
#   airferry-sender-firefox-mv3-v<VER>.xpi      Firefox MV3（zip→xpi）
#   airferry-sender-firefox-mv2-v<VER>.xpi
#   airferry-sender-web-v<VER>.zip              网页发送端静态站点
#   airferry-receiver-web-v<VER>.zip            网页接收端静态站点（receiver.html）
#   airferry-sender-web-standalone-v<VER>.html  网页发送端单文件版（双击即用，file:// 可运行）
#   airferry-receiver-web-standalone-v<VER>.html 网页接收端单文件版（Chromium file:// 双击即用）
#
# 签名输入必须位于 AIRFERRY_SIGNING_DIR（默认 .airferry-signing/），绝不
# 放入 dist/。发布清单仍使用扩展名白名单，形成第二道防误传门禁。
#
# 版本号规范：
#   • 唯一来源：根 Cargo.toml [workspace.package].version；打包通过
#     scripts/version.mjs 读取，其他版本位点由 version gate 校验同步。
#   • 产物统一命名 airferry-<端>-<平台>-v<VER>.<ext>，VER 即该来源版本号。
#   • 手动同步项（无自动派生，改版本时须同步）：
#       - apps/scanner/app/build.gradle.kts  versionCode/versionName
#       - apps/web/package.json               version
#       - apps/windows/.../AirFerry.Windows.csproj  <Version>
#       - scripts/version.mjs               [versionCodes] 表（Android versionCode 登记；
#                                           升版本时须同步追加 {version, code} 条目）
#   • Android versionCode 需随版本递增，versionName 与 VER 一致。
# ====================================================================

cd "$(dirname "$0")/.."
ROOT="$PWD"
SIGNING_DIR="${AIRFERRY_SIGNING_DIR:-$ROOT/.airferry-signing}"

# 颜色输出
GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
info()  { echo -e "${GREEN}[✓]${NC} $1"; }
warn()  { echo -e "${YELLOW}[!]${NC} $1"; }
error() { echo -e "${RED}[✗]${NC} $1"; exit 1; }

# 目标列表
TARGET="${1:-all}"

# 从根 Cargo.toml 的版本事实源读取，避免打包脚本依赖任一镜像位点。
read_version() {
  node "$ROOT/scripts/version.mjs" print
}
VER="$(read_version)"
# Every entry point (including direct `dist`) fails before building/packaging
# when a platform mirror drifted from the root version fact source.
node "$ROOT/scripts/version.mjs" check >/dev/null || \
  error "版本位点不一致；请先运行 node scripts/version.mjs check 查看详情"

# Chrome 二进制：允许显式 CHROME_BIN 覆盖，并自动探测 macOS/Linux 常见路径。
# 普通 `dist` 可以在无签名环境只产 zip；`release` 必须 fail-closed 产出 CRX。
CHROME_BIN="${CHROME_BIN:-}"
REQUIRE_SIGNED_ARTIFACTS="${AIRFERRY_REQUIRE_SIGNED_RELEASE:-0}"
if [[ "$TARGET" == "release" ]]; then
  REQUIRE_SIGNED_ARTIFACTS=1
fi
EXPECTED_ANDROID_CERT_SHA256="44577EDA2C6D4F44638C9D61DC161F08FDB30FCEE6A3410AADAEB7CE65A97FDD"
EXPECTED_CHROME_PUBLIC_KEY_SHA256="b6059f0bf2184bbdb153013b15eee99cf8176fd653e46fcda4123868a05e2986"

detect_chrome_bin() {
  if [[ -n "$CHROME_BIN" && -x "$CHROME_BIN" ]]; then
    return 0
  fi
  local candidate=""
  for candidate in \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/usr/bin/google-chrome-stable" \
    "/usr/bin/google-chrome" \
    "/usr/bin/chromium" \
    "/usr/bin/chromium-browser"; do
    if [[ -x "$candidate" ]]; then
      CHROME_BIN="$candidate"
      return 0
    fi
  done
  return 1
}

verify_apk_signature() {
  local apk="$1"
  local apksigner_bin=""
  # 显式覆盖最优先：ANDROID_BUILD_TOOLS 指向具体 build-tools 版本目录
  # （如 $ANDROID_HOME/build-tools/35.0.0），其中的 apksigner 直接可用。
  if [[ -n "${ANDROID_BUILD_TOOLS:-}" && -x "${ANDROID_BUILD_TOOLS}/apksigner" ]]; then
    apksigner_bin="${ANDROID_BUILD_TOOLS}/apksigner"
  elif command -v apksigner >/dev/null 2>&1; then
    apksigner_bin="$(command -v apksigner)"
  else
    local sdk_root=""
    local sdk_candidates=(
      "${ANDROID_HOME:-}"
      "${ANDROID_SDK_ROOT:-}"
      "$HOME/Android/Sdk"
      "$HOME/Library/Android/sdk"
    )
    local candidate
    for candidate in "${sdk_candidates[@]}"; do
      if [[ -n "$candidate" && -d "$candidate/build-tools" ]]; then
        sdk_root="$candidate"
        break
      fi
    done
    if [[ -n "$sdk_root" ]]; then
      # 按版本号排序选最新 build-tools：纯字典序在位数不同时会选错
      # （"9.0.0" 字典序大于 "35.0.0"）。优先 `sort -V`（GNU coreutils）；
      # BSD sort 无 -V 时兼容回退到字典序（对现代等宽版本号仍成立）。
      local tools
      tools="$(find "$sdk_root/build-tools" -type f -name apksigner 2>/dev/null || true)"
      if [[ -n "$tools" ]]; then
        apksigner_bin="$(printf '%s\n' "$tools" | sort -V 2>/dev/null | tail -1 || true)"
        if [[ -z "$apksigner_bin" ]]; then
          apksigner_bin="$(printf '%s\n' "$tools" | sort | tail -1 || true)"
        fi
      fi
    fi
  fi
  if [[ -z "$apksigner_bin" ]]; then
    error "未找到 apksigner，无法验证 APK 发布证书；拒绝打包: $apk"
  fi
  local cert_info
  cert_info="$("$apksigner_bin" verify --verbose --print-certs "$apk")" || \
    error "APK 签名验证失败: $apk"
  if grep -qiE 'CN=Android Debug|Android Debug' <<<"$cert_info"; then
    error "检测到 Android debug 签名，拒绝发布: $apk"
  fi
  local actual_sha
  actual_sha="$(sed -n 's/^Signer #1 certificate SHA-256 digest: //p' <<<"$cert_info" | head -1 | tr '[:lower:]' '[:upper:]')"
  [[ -n "$actual_sha" ]] || error "无法读取 APK 签名证书指纹"
  if [[ "$actual_sha" != "$EXPECTED_ANDROID_CERT_SHA256" ]]; then
    error "APK 签名证书不是 AirFerry 固定发布证书（实际: $actual_sha）"
  fi
  info "APK 签名已验证 (SHA-256: $actual_sha)"
}

build_wasm() {
  info "编译 Rust WASM 单产物 (wasm-bindgen=0.2.92/标量 → wasm-pkg/) ..."
  cd "$ROOT/apps/web"
  npm run wasm 2>&1 | tail -3
  WASM_BUILT=1
  info "WASM 产物编译完成"
}

# 跑一条构建命令并把完整日志落盘：失败时打印完整日志再错误退出（绝不吞错），
# 成功时只打印匹配过滤器的关键行（过滤器同时包含 error/FAIL 类关键词，
# 任何被打印的报错行都原样可见）。
run_logged() {
  local label="$1" filter="$2"; shift 2
  local log
  log="$(mktemp)"
  if ! "$@" >"$log" 2>&1; then
    cat "$log" >&2
    rm -f "$log"
    error "${label} 失败；完整日志如上"
  fi
  { grep -E "$filter" "$log" || true; } | while read -r line; do info "$line"; done
  rm -f "$log"
}

build_sender() {
  info "构建浏览器发送端 (Chrome MV3/MV2 + Firefox MV3/MV2) ..."
  cd "$ROOT/apps/web"
  # 干净机器上 wasm-pkg/ 尚不存在，而 build:ext 的 prebuild（prepare-wasm.cjs）
  # 只校验存在、不编译 Rust WASM——必须先 build_wasm，否则一键构建必挂。
  if [[ -z "${WASM_BUILT:-}" ]]; then
    build_wasm
  fi
  # S2：不再用裸 grep 过滤吞掉报错——完整日志落盘，失败即打印全量日志。
  run_logged "发送端构建 (npm run build:ext)" \
    'built in|Building target|All targets built|error|Error|✖|FAIL' \
    npm run build:ext
  WASM_BUILT=1
  info "发送端构建完成 → apps/web/build/"
}

# Only changes this build process's environment. Kept separate for pure tests;
# never point ANDROID_NDK_HOME at the SDK's ndk/ version-container directory.
configure_android_environment() {
  local pinned_ndk="27.0.12077973" # apps/scanner/app/build.gradle.kts ndkVersion
  local p=""
  local sdk_candidates=(
    "${ANDROID_HOME:-}"
    "${ANDROID_SDK_ROOT:-}"
    "$HOME/Android/Sdk"
    "$HOME/Library/Android/sdk"
    "/opt/homebrew/share/android-commandlinetools"
  )
  for p in "${sdk_candidates[@]}"; do
    if [[ -n "$p" && -d "$p" ]]; then
      export ANDROID_HOME="$p"
      break
    fi
  done

  if [[ -n "${ANDROID_NDK_HOME:-}" ]]; then
    if [[ ! -f "$ANDROID_NDK_HOME/source.properties" || ! -d "$ANDROID_NDK_HOME/toolchains/llvm" ]]; then
      printf '%s\n' "ANDROID_NDK_HOME 必须指向有效 NDK 根目录（不是 SDK/ndk 父目录）" >&2
      return 1
    fi
    export ANDROID_NDK_HOME
  elif [[ -n "${ANDROID_HOME:-}" && -f "$ANDROID_HOME/ndk/$pinned_ndk/source.properties" && -d "$ANDROID_HOME/ndk/$pinned_ndk/toolchains/llvm" ]]; then
    export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/$pinned_ndk"
  fi
  # No pinned installation? Leave NDK discovery to cargo-ndk/Gradle, including
  # local.properties. An explicitly invalid root fails above, never replaced.
}

build_scanner() {
  info "构建 Android 扫码端 ..."
  configure_android_environment
  [[ ! -f "$ROOT/apps/scanner/keystore.properties" ]] || chmod 600 "$ROOT/apps/scanner/keystore.properties"
  [[ ! -f "$SIGNING_DIR/airferry-release.keystore" ]] || chmod 600 "$SIGNING_DIR/airferry-release.keystore"

  # Rust JNI 库 (libtransfer_engine.so) 由 Gradle 的 compileRustJni task
  # （merge*JniLibFolders 的前置，debug/release 均生效）在 assembleRelease 时
  # 编译到 jniLibs/，此处不再显式跑 cargo-ndk（避免每次 release 双重编译）。
  # 详见 docs/build-android.md。

  cd "$ROOT/apps/scanner"
  ./gradlew assembleRelease 2>&1 | tail -3 | while read -r line; do info "$line"; done
  verify_apk_signature "$ROOT/apps/scanner/app/build/outputs/apk/release/app-release.apk"
  info "扫码端构建完成 → apps/scanner/app/build/outputs/apk/release/app-release.apk"
}

build_windows() {
  info "构建 Windows 端 (WPF + Rust DLL + ZXing-C++ DLL) ..."

  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) ;;
    *) error "Windows 端只能在 Windows 主机上构建；请运行 scripts/build-windows.ps1" ;;
  esac

  # 先编译 Rust C ABI 库 (transfer_engine.dll) 到 C# runtime/。
  # 这一步必须在 dotnet build 之前：csproj 把 runtime/transfer_engine.dll
  # 标为 CopyToOutputDirectory，若缺失，dotnet build 会带空引用导致运行时
  # DllNotFoundException（对标 Android 的 jniLibs 缺 .so 问题）。
  info "编译 Rust C ABI (core/transfer-engine --features cffi → transfer_engine.dll) ..."
  cargo build -p transfer-engine --features cffi --release 2>&1 | tail -3

  local runtime_dir="$ROOT/apps/windows/AirFerry.Windows/runtime"
  mkdir -p "$runtime_dir"
  local dll_src="$ROOT/target/release/transfer_engine.dll"
  [[ -f "$dll_src" ]] || error "未找到真实的 Windows DLL: $dll_src"
  cp "$dll_src" "$runtime_dir/transfer_engine.dll"
  info "Rust DLL → apps/windows/AirFerry.Windows/runtime/transfer_engine.dll"

  # 与 Android 共用同一个 ZXing-C++ 解码核心；Windows C ABI 包装器产出
  # airferry_zxing.dll。首次配置会按固定 commit 获取 zxing-cpp 源码。
  command -v cmake >/dev/null 2>&1 || error "未找到 CMake 3.22+"
  local native_src="$ROOT/apps/windows/native"
  local native_build="$native_src/build"
  cmake -S "$native_src" -B "$native_build" \
    -G "Visual Studio 17 2022" -A x64 >/dev/null
  cmake --build "$native_build" --config Release --parallel 2>&1 | tail -5
  ctest --test-dir "$native_build" -C Release --output-on-failure
  local zxing_dll
  zxing_dll="$(find "$native_build" -type f -name airferry_zxing.dll | head -1 || true)"
  [[ -n "$zxing_dll" ]] || error "未找到 airferry_zxing.dll"
  cp "$zxing_dll" "$runtime_dir/airferry_zxing.dll"
  info "ZXing-C++ DLL → apps/windows/AirFerry.Windows/runtime/airferry_zxing.dll"

  # 构建 C# WPF（须 Windows + .NET 8 SDK）。在非 Windows 上 dotnet build
  # 会因 net8.0-windows TFM 失败——首选 scripts/build-windows.ps1。
  if ! command -v dotnet >/dev/null 2>&1; then
    error "未找到 dotnet。Windows 端请在 Windows 上运行: ./scripts/build-windows.ps1"
  fi
  (cd "$ROOT/apps/windows" && dotnet build -c Release 2>&1 | tail -5 | while read -r line; do info "$line"; done)
  info "Windows 端构建完成 → apps/windows/AirFerry.Windows/bin/x64/Release/"
}

build_web() {
  info "构建网页端 — 发送端 dist/ + 接收端 dist-receiver/ + 两个单文件版（各自独立产物）..."

  # 保证 web 打包的每个原生 lib 都来自最新源码，而非复用旧的中间产物：
  #  ① Rust WASM（transfer_engine_bg.wasm）— 单独跑 build_web 时重编 wasm-pkg/
  #     （prepare-wasm.cjs 只校验存在、不校验 freshness）；all/release 流程里
  #     入口已通过 build_wasm 编译过（build_wasm 内部自置 WASM_BUILT=1），直接跳过。
  #  ② FAST ZXing-C++（airferry_zxing.js/.wasm）— emcc 可用时重编，防止 build-all.sh
  #     从不调用 build-fastzxing.sh 而把上一次遗留的旧 .wasm 打进接收端；emcc
  #     缺失即失败（FAST-only，zxing-wasm 回退已移除）。
  if [[ -z "${WASM_BUILT:-}" ]]; then
    build_wasm
  fi
  if command -v emcc >/dev/null 2>&1; then
    info "重编 FAST ZXing-C++ 快路径 (airferry_zxing.js/.wasm → apps/web/src/fastzxing/) ..."
    "$ROOT/scripts/build-fastzxing.sh" --use-cache
  elif [[ -f "$ROOT/apps/web/src/fastzxing/airferry_zxing.js" && -f "$ROOT/apps/web/src/fastzxing/airferry_zxing.wasm" ]]; then
    info "复用现有 FAST ZXing-C++ 缓存产物 (airferry_zxing.js/.wasm)"
  else
    error "未找到 emcc（Emscripten），且缺失缓存产物。请安装 Emscripten 3.1.64+ 后运行: ./scripts/build-fastzxing.sh"
    exit 1
  fi

  # npm run build 已内嵌 prebuild（prepare-wasm.cjs）：校验 web 的 wasm-pkg 与
  # FAST ZXing 产物（src/fastzxing/，2.0 由 Vite import 直接打包进 assets/，不再
  # 拷 public/；2.0 也没有 wasm-zstd.wasm，压缩/解压全在 transfer_engine WASM 内）。
  # airferry_zxing.js/.wasm 缺失时脚本非零退出（FAST-only 硬要求），
  # npm run build 失败，set -e 中断。
  cd "$ROOT/apps/web"
  # ①②③④ 统一走 run_logged：绝不用裸管道 `npm run build 2>&1 | grep ... | while ...`——
  # set -euo pipefail 下 grep 无匹配（vite 输出恰好不含过滤词）会以退出码 1
  # 触发 pipefail，set -e 把构建成功误判为失败中止（假失败陷阱）。run_logged
  # 落盘全量日志：失败即打印完整日志，成功只打印过滤器命中的关键行。
  # ① 发送端：vite.config.ts 单入口 index.html → dist/
  run_logged "发送端网页构建 (npm run build)" \
    'built in|error|Error|✖|FAIL' \
    npm run build
  info "发送端网页构建完成 → apps/web/dist/（index.html）"
  # ② 接收端：vite.receiver.config.ts 单入口 receiver.html → dist-receiver/
  run_logged "接收端网页构建 (npm run build:receiver)" \
    'built in|error|Error|✖|FAIL' \
    npm run build:receiver
  info "接收端网页构建完成 → apps/web/dist-receiver/（receiver.html）"
  # ③ 发送端单文件版：vite.standalone.config.ts + build-standalone.cjs → dist-standalone/index.html
  #    产物按版本规范命名并复制到 dist/（airferry-sender-web-standalone-v<VER>.html），
  #    双击即可在 file:// 下运行（发送端，不含接收端）。
  run_logged "发送端单文件版构建 (npm run build:standalone)" \
    'built in|standalone|Standalone|error|Error|✖|FAIL' \
    npm run build:standalone
  if [[ -f "$ROOT/apps/web/dist-standalone/index.html" ]]; then
    mkdir -p "$ROOT/dist"
    cp "$ROOT/apps/web/dist-standalone/index.html" \
       "$ROOT/dist/airferry-sender-web-standalone-v${VER}.html"
    info "发送端单文件版 → dist/airferry-sender-web-standalone-v${VER}.html（双击即用）"
  else
    warn "单文件版构建产物缺失：apps/web/dist-standalone/index.html，跳过复制到 dist/"
  fi
  # ④ 接收端单文件版：vite.receiver-standalone.config.ts + build-receiver-standalone.cjs
  #    → dist-receiver-standalone/index.html。Rust WASM 只内联进 __RECEIVE_WORKER_CODE__、
  #    FAST ZXing glue/wasm 只内联进 __QR_WORKER_CODE__（每个二进制负载恰好出现一次）。
  #    Chromium 下 file:// 是安全上下文：getUserMedia 摄像头与 module Blob worker 均可用，
  #    双击即收（Firefox/Safari 的摄像头仍需 HTTPS/localhost，用多文件版部署）。
  run_logged "接收端单文件版构建 (npm run build:receiver:standalone)" \
    'built in|standalone|Standalone|error|Error|✖|FAIL' \
    npm run build:receiver:standalone
  if [[ -f "$ROOT/apps/web/dist-receiver-standalone/index.html" ]]; then
    mkdir -p "$ROOT/dist"
    cp "$ROOT/apps/web/dist-receiver-standalone/index.html" \
       "$ROOT/dist/airferry-receiver-web-standalone-v${VER}.html"
    info "接收端单文件版 → dist/airferry-receiver-web-standalone-v${VER}.html（Chromium file:// 双击即用）"
  else
    warn "接收端单文件版构建产物缺失：apps/web/dist-receiver-standalone/index.html，跳过复制到 dist/"
  fi
}

# 打包 Chrome MV2/MV3 为已签名 .crx。
#
# Chrome 发布必须复用固定私钥，并核对其公钥指纹。缺失或换钥直接失败，
# 防止无意生成新的扩展 ID、让已安装用户无法原位升级。
pack_chrome_crx() {
  local prod_dir="$1"   # 如 chrome-mv3-prod
  local plat="${prod_dir%-prod}"   # chrome-mv3
  local key="$SIGNING_DIR/airferry-extension.pem"

  if ! detect_chrome_bin; then
    # 与 verify-dist.mjs 对齐：签名私钥存在本身就是签名意图，dist 模式也
    # 必须 fail-closed（否则 build 过了、verify 门禁才失败，两个门禁打架）。
    if [[ "$REQUIRE_SIGNED_ARTIFACTS" == "1" || -f "$key" ]]; then
      error "未找到可用于打包 CRX 的 Chrome；签名私钥存在（$key），必须产出已签名 ${plat}.crx。可通过 CHROME_BIN 指定。"
    fi
    warn "未找到 Chrome，跳过 ${plat} 的 .crx 签名，仅保留 .zip（release 模式会失败）"
    return 0
  fi

  if [[ ! -f "$key" ]]; then
    if [[ "$REQUIRE_SIGNED_ARTIFACTS" == "1" ]]; then
      error "缺少固定 Chrome 签名私钥: $key（release 必须复用固定扩展 ID）"
    fi
    warn "缺少固定 Chrome 签名私钥，跳过 ${plat}.crx，仅保留 .zip（release 模式会失败）"
    return 0
  fi
  command -v openssl >/dev/null 2>&1 || error "找不到 openssl，无法核对 Chrome 公钥指纹"
  local actual_key_sha
  actual_key_sha="$(openssl rsa -in "$key" -pubout -outform DER 2>/dev/null | shasum -a 256 | awk '{print $1}')"
  [[ "$actual_key_sha" == "$EXPECTED_CHROME_PUBLIC_KEY_SHA256" ]] || \
    error "Chrome 签名密钥不是 AirFerry 固定发布密钥（实际公钥 SHA-256: $actual_key_sha）"
  "$CHROME_BIN" --pack-extension="$ROOT/apps/web/build/$prod_dir" \
                --pack-extension-key="$key" >/dev/null 2>&1 || {
    if [[ "$REQUIRE_SIGNED_ARTIFACTS" == "1" ]]; then
      error "${plat} 的 .crx 打包失败；release 拒绝继续"
    fi
    warn "${plat} 的 .crx 打包失败，仅保留 .zip（release 模式会失败）"
    return 0
  }

  # Chrome 把 .crx 产物写到 build/<prod_dir>.crx，搬到 dist 并按规范命名。
  mv "$ROOT/apps/web/build/${prod_dir}.crx" \
     "$ROOT/dist/airferry-sender-${plat}-v${VER}.crx"
  info "发送端 ${plat} → dist/airferry-sender-${plat}-v${VER}.crx"
}

# 仅打包：假设 apps/web/build/ 与 APK 已构建好，把它们复制/签名到 dist/。
pack_dist() {
  info "打包产物到 dist/（版本 v${VER}）..."
  mkdir -p "$ROOT/dist"
  # 清掉旧产物，避免新旧版本/命名混留。签名输入不在 dist/。
  rm -f "$ROOT/dist"/airferry-receiver-android-*.apk \
        "$ROOT/dist"/airferry-android-*.apk \
        "$ROOT/dist"/airferry-receiver-windows-*.zip \
        "$ROOT/dist"/airferry-windows-*.zip \
        "$ROOT/dist"/airferry-sender-*.crx \
        "$ROOT/dist"/airferry-sender-*.zip \
        "$ROOT/dist"/airferry-sender-*.xpi \
        "$ROOT/dist"/airferry-chrome-*.crx \
        "$ROOT/dist"/airferry-chrome-*.zip \
        "$ROOT/dist"/airferry-firefox-*.xpi \
        "$ROOT/dist"/airferry-sender-web-*.zip \
        "$ROOT/dist"/airferry-sender-web-standalone-*.html \
        "$ROOT/dist"/airferry-receiver-web-*.zip \
        "$ROOT/dist"/airferry-receiver-web-standalone-*.html \
        "$ROOT/dist"/airferry-web-*.zip

  # 扫码端 APK（仅当已构建时打包）
  local apk_src="$ROOT/apps/scanner/app/build/outputs/apk/release/app-release.apk"
  if [[ -f "$apk_src" ]]; then
    verify_apk_signature "$apk_src"
    node "$ROOT/scripts/apk-manifest.mjs" check "$apk_src" "$VER" \
      || error "APK AndroidManifest.xml 版本与当前版本 v${VER} 不一致，拒绝打包"
    cp "$apk_src" "$ROOT/dist/airferry-receiver-android-arm64-v${VER}.apk"
    info "Android 接收端 → dist/airferry-receiver-android-arm64-v${VER}.apk"
  else
    warn "未找到 Android APK（${apk_src}）。如需打包，先运行: ./scripts/build-all.sh scanner"
  fi

  # Windows 端 zip（仅当已构建时打包——Windows 端须在 Windows 上构建）
  local win_publish="$ROOT/apps/windows/AirFerry.Windows/bin/x64/Release/net8.0-windows/win-x64/publish"
  if [[ ! -d "$win_publish" ]]; then
    win_publish="$ROOT/apps/windows/AirFerry.Windows/bin/x64/Release/net8.0-windows/publish"
  fi
  if [[ -d "$win_publish" ]]; then
    case "$(uname -s)" in
      MINGW*|MSYS*|CYGWIN*)
        local pwsh_bin=""
        if command -v pwsh >/dev/null 2>&1; then
          pwsh_bin="$(command -v pwsh)"
        elif command -v powershell.exe >/dev/null 2>&1; then
          pwsh_bin="$(command -v powershell.exe)"
        fi
        [[ -n "$pwsh_bin" ]] || error "无法验证 Windows Authenticode：未找到 PowerShell"
        "$pwsh_bin" -NoProfile -File "$ROOT/scripts/sign-windows.ps1" -PublishDir "$win_publish" || \
          error "Windows Authenticode 签名/验证失败，拒绝打包"
        ( cd "$win_publish" && zip -r -q -X "$ROOT/dist/airferry-receiver-windows-x64-v${VER}.zip" . )
        info "Windows 接收端（Authenticode 已验证）→ dist/airferry-receiver-windows-x64-v${VER}.zip"
        ;;
      *)
        warn "检测到 Windows publish 目录，但当前主机无法验证 Authenticode，跳过 Windows zip；请使用 scripts/build-windows.ps1 -Pack"
        ;;
    esac
  else
    warn "未找到 Windows 端 publish 产物。如需打包 Windows 端，请在 Windows 上运行: ./scripts/build-windows.ps1 -Pack"
  fi

  # 网页端 zip（纯静态站点，解压即可托管到任意静态服务器）。发送端与接收端
  # 拆成两个独立 zip，各自自包含可独立部署：
  #   • airferry-sender-web-v{VER}.zip    ← dist/        （index.html 发送端）
  #   • airferry-receiver-web-v{VER}.zip  ← dist-receiver/（receiver.html 接收端）
  # 发送端 zip 排除接收端专用资产：airferry_zxing.js/.wasm（FAST ZXing-C++
  # 后端，接收端唯一解码后端）与 SOURCE.sha256（其来源指纹文件）——它们只被
  # 接收端 receiver.html 的 qr-decode worker 使用，发送端 zip 不应带入（2.0 由
  # Vite import 打包，正常构建不会落进 dist/；排除项是防旧管线残留的第二道门）。
  # 与 Windows 同样用 warn 而非 error：用户可能只想发扩展+APK 而不发网页端。
  local web_dist="$ROOT/apps/web/dist"
  if [[ -d "$web_dist" ]]; then
    ( cd "$web_dist" && zip -r -q -X "$ROOT/dist/airferry-sender-web-v${VER}.zip" . -x 'airferry_zxing.js' -x 'airferry_zxing.wasm' -x 'SOURCE.sha256' )
    info "发送端网页 → dist/airferry-sender-web-v${VER}.zip（index.html）"
  else
    warn "未找到发送端网页构建产物（${web_dist}）。如需打包，先运行: ./scripts/build-all.sh web"
  fi
  local web_receiver_dist="$ROOT/apps/web/dist-receiver"
  if [[ -d "$web_receiver_dist" ]]; then
    ( cd "$web_receiver_dist" && zip -r -q -X "$ROOT/dist/airferry-receiver-web-v${VER}.zip" . )
    info "接收端网页 → dist/airferry-receiver-web-v${VER}.zip（receiver.html）"
  else
    warn "未找到接收端网页构建产物（${web_receiver_dist}）。如需打包，先运行: ./scripts/build-all.sh web"
  fi

  # 发送端单文件版（自包含 HTML，双击 file:// 即用）。build_web 构建时已复制一份
  # 到 dist/，但上方清旧产物把它删掉了——此处按 warn 模式重建（与 web zip 同理：
  # 用户可能只发扩展+APK 不发网页端，缺失不中断）。否则单独跑 `dist` 子命令会
  # 让单文件版从 dist/ 静默消失，dist-upload-list / Release 随之缺一个产物。
  local standalone_html="$ROOT/apps/web/dist-standalone/index.html"
  if [[ -f "$standalone_html" ]]; then
    cp "$standalone_html" "$ROOT/dist/airferry-sender-web-standalone-v${VER}.html"
    info "发送端单文件版 → dist/airferry-sender-web-standalone-v${VER}.html（双击即用）"
  else
    warn "未找到单文件版构建产物（${standalone_html}）。如需打包，先运行: ./scripts/build-all.sh web"
  fi

  # 接收端单文件版（Chromium file:// 双击即用）。与发送端单文件版同理：上方
  # 清旧产物把它删掉了，此处按 warn 模式重建（缺失不中断）。
  local receiver_standalone_html="$ROOT/apps/web/dist-receiver-standalone/index.html"
  if [[ -f "$receiver_standalone_html" ]]; then
    cp "$receiver_standalone_html" "$ROOT/dist/airferry-receiver-web-standalone-v${VER}.html"
    info "接收端单文件版 → dist/airferry-receiver-web-standalone-v${VER}.html（Chromium file:// 双击即用）"
  else
    warn "未找到接收端单文件版构建产物（${receiver_standalone_html}）。如需打包，先运行: ./scripts/build-all.sh web"
  fi

  # 发送端：Chrome crx + zip，Firefox xpi（即 zip 改名）
  for target in chrome-mv3-prod chrome-mv2-prod firefox-mv3-prod firefox-mv2-prod; do
    local prod_dir="$target"
    local plat="${prod_dir%-prod}"
    local src_dir="$ROOT/apps/web/build/$prod_dir"
    [[ -d "$src_dir" ]] || error "找不到发送端构建：${src_dir}（先运行 build-all.sh sender）"

    if [[ "$plat" == chrome-* ]]; then
      # Chrome/Edge：签名 crx + 解压加载用的 zip
      pack_chrome_crx "$prod_dir"
      ( cd "$src_dir" && zip -r -q -X "$ROOT/dist/airferry-sender-${plat}-v${VER}.zip" . )
      info "发送端 ${plat} → dist/airferry-sender-${plat}-v${VER}.zip"
    else
      # Firefox：xpi 本质就是 zip，直接打包并改名
      ( cd "$src_dir" && zip -r -q -X "$ROOT/dist/airferry-sender-${plat}-v${VER}.xpi" . )
      info "发送端 ${plat} → dist/airferry-sender-${plat}-v${VER}.xpi"
    fi
  done

  info "全部产物已打包到 dist/（版本 v${VER}）"

  # 打印可安全上传到 GitHub Release 的产物清单（见 release_upload_list 的安全说明）。
  info "可上传到 GitHub Release 的产物清单:"
  release_upload_list | sed 's/^/    /'
}

# 列出 dist/ 中可安全上传到 GitHub Release 的当前版本产物。
#
# 签名输入位于 AIRFERRY_SIGNING_DIR，dist/ 只允许发布产物。本函数再用
# 「当前版本号 + 扩展名白名单」过滤，避免误带其它版本或说明文件。
# 上传命令（用命令替换取清单，勿用裸 dist/* 通配）：
#   gh release upload v${VER} -R UR-SillyB/AirFerry \
#     $(./scripts/build-all.sh dist-upload-list) --clobber
release_upload_list() {
  # dist/ 可能尚未创建（干净机器上未跑过任何构建）：打印空清单而非让 find
  # 报错触发 set -e——调用方的命令替换拿到空串即可，语义一致。
  [[ -d "$ROOT/dist" ]] || return 0
  find "$ROOT/dist" -maxdepth 1 -type f \
    -name "airferry-*-v${VER}.*" \
    \( -name '*.apk' -o -name '*.zip' -o -name '*.crx' -o -name '*.xpi' -o -name '*.html' \) \
    | sort
}

build_release() {
  info "构建全部 + 打包到 dist/ ..."
  # 先构建 web（负责编译 FAST ZXing-C++ 解码后端与全部网页产物），再构建扩展与 Android。
  build_web
  build_sender
  build_scanner
  pack_dist
}

case "$TARGET" in
  all)
    # 干净机器一键构建：先保证 Rust WASM 已构建，再由 build_web 准备 FAST ZXing
    # 与全部网页产物，随后构建扩展与 Android。
    if [[ -z "${WASM_BUILT:-}" ]]; then build_wasm; fi
    build_web
    build_sender
    build_scanner
    ;;
  sender)
    build_sender
    ;;
  scanner)
    build_scanner
    ;;
  windows)
    build_windows
    ;;
  web)
    build_web
    ;;
  wasm)
    build_wasm
    ;;
  dist)
    pack_dist
    ;;
  dist-upload-list)
    # 仅打印可安全上传的产物清单（不含密钥），供 gh release upload 命令替换使用。
    release_upload_list
    exit 0
    ;;
  release)
    # 同 all：入口处先保证 Rust WASM 已构建（build_release 内部幂等）。
    if [[ -z "${WASM_BUILT:-}" ]]; then build_wasm; fi
    build_release
    ;;
  *)
    echo "用法: $0 [all|sender|scanner|windows|web|wasm|dist|dist-upload-list|release]"
    echo "  windows 子命令须在 Windows + .NET 8 SDK + CMake/VS C++ 下运行（或用 scripts/build-windows.ps1）"
    echo "  dist-upload-list 打印可安全上传到 GitHub Release 的产物清单"
    exit 1
    ;;
esac

info "构建完成!"
