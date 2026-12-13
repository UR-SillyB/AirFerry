import SwiftUI

@main
struct AirFerryApp: App {
    var body: some Scene { WindowGroup { ReceiveView() } }
}

struct ReceiveView: View {
    @StateObject private var camera = Camera()
    @Environment(\.scenePhase) private var phase
    var body: some View {
        NavigationStack {
            List {
                Section {
                    CameraPreview(session: camera.session)
                        .frame(height: 300).listRowInsets(EdgeInsets())
                        .accessibilityLabel("二维码摄像头预览")
                    Label(camera.message, systemImage: camera.running ? "qrcode.viewfinder" : "info.circle")
                        .accessibilityIdentifier("receiveStatus")
                    HStack {
                        Button(camera.running ? "暂停" : "开始接收") {
                            if camera.running { camera.stop() } else { camera.start() }
                        }.buttonStyle(.borderedProminent)
                        Button("重置") { camera.stop(reset: true) }.buttonStyle(.bordered)
                    }
                    HStack {
                        Button(camera.shortExposureEnabled ? "短曝光：开" : "短曝光：关") {
                            camera.toggleShortExposure()
                        }
                        .buttonStyle(.bordered)
                        .tint(camera.shortExposureEnabled ? .blue : .secondary)
                        if camera.supports4K {
                            Button(camera.highRes4K ? "超清 4K" : "标准 1080P") {
                                camera.toggleHighRes4K()
                            }
                            .buttonStyle(.bordered)
                            .tint(camera.highRes4K ? .blue : .secondary)
                        }
                    }
                } header: { Text("离线接收") } footer: {
                    Text("将后置摄像头对准发送端屏幕，默认开启短曝光（2.5 ms / ISO 400）以抑制 60 FPS 运动拖影；光线偏暗可切回自动曝光，16 码 2400B 极限密度可切换 4K。支持 AF2 协议与 AFgrid / 标准二维码自动识别（内存上限 64 MiB）。")
                }
                Section("已接收文件（\(camera.files.count)）") {
                    if camera.files.isEmpty { Text("接收完成的文件会保存在这里").foregroundStyle(.secondary) }
                    ForEach(camera.files, id: \.self) { url in
                        ShareLink(item: url) {
                            Label(url.lastPathComponent, systemImage: "square.and.arrow.up")
                        }
                    }
                }
            }
            .navigationTitle("AirFerry")
            .onChange(of: phase) { value in
                if value != .active { camera.stop() }
            }
            .onChange(of: camera.running) { value in UIApplication.shared.isIdleTimerDisabled = value }
        }
    }
}
