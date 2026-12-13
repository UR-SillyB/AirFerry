import AVFoundation
import SwiftUI

final class Camera: NSObject, ObservableObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    static let shortExposureDefault = true
    private static let targetExposureSeconds: Double = 0.0025 // 2.5 ms (1/400 s) reduces 60fps rolling-shutter smear
    private static let targetISO: Float = 400.0

    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "airferry.capture")
    private let decoder = ZxingDecoder()
    private var receiver = Receiver()
    private var captureDevice: AVCaptureDevice?
    private var configured = false
    private var enabled = false
    private var shortExposureState = Camera.shortExposureDefault
    private var highRes4KState = false
    @Published var message = "点击开始，对准发送端二维码"
    @Published var running = false
    @Published var shortExposureEnabled = Camera.shortExposureDefault
    @Published var highRes4K = false
    @Published private(set) var supports4K = false
    @Published var files: [URL] = []

    override init() { super.init(); refreshFiles() }

    func refreshFiles() {
        let root = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey])
        files = (enumerator?.allObjects as? [URL] ?? []).filter {
            (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
        }.sorted { $0.path < $1.path }
    }

    func start() {
        AVCaptureDevice.requestAccess(for: .video) { [weak self] allowed in
            guard let self else { return }
            guard allowed else {
                self.update("无法访问摄像头，请在系统设置中允许 AirFerry 使用摄像头。", running: false)
                return
            }
            self.queue.async {
                do {
                    guard !self.receiver.finished else {
                        self.update("文件已接收，请先重置以接收新文件。", running: false)
                        return
                    }
                    if !self.configured { try self.configure() }
                    self.enabled = true
                    self.session.startRunning()
                    self.update("正在扫描，请保持屏幕清晰并循环播放", running: true)
                } catch { self.update(error.localizedDescription, running: false) }
            }
        }
    }

    func stop(reset: Bool = false) {
        queue.async {
            self.enabled = false
            self.session.stopRunning()
            if reset {
                self.receiver = Receiver()
                self.decoder.resetTracking()
            }
            self.update(reset ? "已重置，可以接收新文件" : "已暂停，进度保留", running: false)
        }
    }

    func toggleShortExposure() {
        queue.async {
            let next = !self.shortExposureState
            self.shortExposureState = next
            DispatchQueue.main.async { self.shortExposureEnabled = next }
            guard let device = self.captureDevice else { return }
            self.applyExposureMode(device: device, shortExp: next)
        }
    }

    func toggleHighRes4K() {
        queue.async {
            guard self.supports4K else { return }
            let next = !self.highRes4KState
            self.highRes4KState = next
            DispatchQueue.main.async { self.highRes4K = next }
            guard self.configured, let device = self.captureDevice else { return }
            let wasRunning = self.enabled
            if wasRunning { self.session.stopRunning() }
            self.configureResolutionAndTuning(device: device, want4K: next, shortExp: self.shortExposureState)
            self.decoder.resetTracking()
            if wasRunning { self.session.startRunning() }
        }
    }

    private func configure() throws {
        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back) else {
            throw ReceiveError.invalid("未找到后置摄像头；模拟器请使用真机测试扫码。")
        }
        let input = try AVCaptureDeviceInput(device: device)
        let output = AVCaptureVideoDataOutput()
        output.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_420YpCbCr8BiPlanarFullRange)
        ]
        output.alwaysDiscardsLateVideoFrames = true
        output.setSampleBufferDelegate(self, queue: queue)
        let can4K = session.canSetSessionPreset(.hd4K3840x2160)
        DispatchQueue.main.async { self.supports4K = can4K }
        session.beginConfiguration()
        session.sessionPreset = (highRes4KState && can4K) ? .hd4K3840x2160 : .hd1920x1080
        guard session.canAddInput(input), session.canAddOutput(output) else {
            session.commitConfiguration()
            throw ReceiveError.invalid("无法配置摄像头。")
        }
        session.addInput(input)
        session.addOutput(output)
        session.commitConfiguration()
        captureDevice = device
        configureResolutionAndTuning(device: device, want4K: highRes4KState && can4K, shortExp: shortExposureState)
        configured = true
    }

    private func configureResolutionAndTuning(device: AVCaptureDevice, want4K: Bool, shortExp: Bool) {
        let targetW: Int32 = want4K ? 3840 : 1920
        let targetH: Int32 = want4K ? 2160 : 1080
        let preferPreset: AVCaptureSession.Preset = (want4K && session.canSetSessionPreset(.hd4K3840x2160))
            ? .hd4K3840x2160 : .hd1920x1080
        session.beginConfiguration()
        session.sessionPreset = preferPreset
        // Upgrade activeFormat to a 60fps 8-bit 420 YUV format via .inputPriority when available.
        let targetFps: Double = 60.0
        let matchingFormat = device.formats.first(where: { fmt in
            let sub = CMFormatDescriptionGetMediaSubType(fmt.formatDescription)
            let is8BitYuv = sub == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange ||
                sub == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
            let dim = CMVideoFormatDescriptionGetDimensions(fmt.formatDescription)
            return is8BitYuv && dim.width == targetW && dim.height == targetH &&
                fmt.videoSupportedFrameRateRanges.contains { $0.maxFrameRate >= targetFps - 0.1 }
        })
        if matchingFormat != nil {
            session.sessionPreset = .inputPriority
        }
        session.commitConfiguration()

        do {
            try device.lockForConfiguration()
            defer { device.unlockForConfiguration() }
            if let bestFormat = matchingFormat {
                device.activeFormat = bestFormat
                let frameDur = CMTime(value: 1, timescale: 60)
                device.activeVideoMinFrameDuration = frameDur
                device.activeVideoMaxFrameDuration = frameDur
            }
            if device.isFocusModeSupported(.continuousAutoFocus) {
                device.focusMode = .continuousAutoFocus
            }
            if device.isAutoFocusRangeRestrictionSupported {
                device.autoFocusRangeRestriction = .near
            }
            if device.isSmoothAutoFocusSupported {
                device.isSmoothAutoFocusEnabled = false
            }
            applyExposureLocked(device: device, shortExp: shortExp)
        } catch {
            // Device lock failure is non-fatal; camera remains usable with default auto settings.
        }
    }

    private func applyExposureMode(device: AVCaptureDevice, shortExp: Bool) {
        do {
            try device.lockForConfiguration()
            defer { device.unlockForConfiguration() }
            applyExposureLocked(device: device, shortExp: shortExp)
        } catch {
            // Non-fatal; leave active exposure unchanged.
        }
    }

    private func applyExposureLocked(device: AVCaptureDevice, shortExp: Bool) {
        if shortExp {
            if device.isExposureModeSupported(.custom) {
                let minSec = max(1e-5, CMTimeGetSeconds(device.activeFormat.minExposureDuration))
                let maxSec = max(minSec, CMTimeGetSeconds(device.activeFormat.maxExposureDuration))
                let clampedSec = min(max(Camera.targetExposureSeconds, minSec), maxSec)
                let duration = CMTimeMakeWithSeconds(clampedSec, preferredTimescale: 1_000_000)
                let minIso = device.activeFormat.minISO
                let maxIso = max(minIso, device.activeFormat.maxISO)
                let clampedIso = min(max(Camera.targetISO, minIso), maxIso)
                device.setExposureModeCustom(duration: duration, iso: clampedIso, completionHandler: nil)
                return
            }
            if device.isExposureModeSupported(.continuousAutoExposure) {
                device.exposureMode = .continuousAutoExposure
            }
            let bias = max(device.minExposureTargetBias, Float(-1.0))
            device.setExposureTargetBias(bias, completionHandler: nil)
        } else {
            device.setExposureTargetBias(0.0, completionHandler: nil)
            if device.isExposureModeSupported(.continuousAutoExposure) {
                device.exposureMode = .continuousAutoExposure
            }
        }
    }

    private func update(_ text: String, running: Bool? = nil) {
        DispatchQueue.main.async {
            self.message = text
            if let running { self.running = running }
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard enabled, !receiver.finished, let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        guard CVPixelBufferGetPlaneCount(pixelBuffer) > 0,
              let yBase = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0) else { return }
        let width = Int32(CVPixelBufferGetWidthOfPlane(pixelBuffer, 0))
        let height = Int32(CVPixelBufferGetHeightOfPlane(pixelBuffer, 0))
        let rowStride = Int32(CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0))
        guard width > 0, height > 0, rowStride >= width else { return }
        let byteLen = Int(rowStride) * Int(height)
        let tiles = decoder.decode(
            yPixels: yBase.assumingMemoryBound(to: UInt8.self),
            length: byteLen,
            width: width,
            height: height,
            rowStride: rowStride
        )
        do {
            for tile in tiles {
                let (text, url) = try receiver.ingest(tile.payload)
                update(text)
                if url != nil {
                    enabled = false
                    session.stopRunning()
                    update(text, running: false)
                    DispatchQueue.main.async { self.refreshFiles() }
                    break
                }
            }
        } catch {
            enabled = false
            session.stopRunning()
            update(error.localizedDescription, running: false)
        }
    }
}

struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession
    final class Preview: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    }
    func makeUIView(context: Context) -> Preview {
        let view = Preview()
        let layer = view.layer as! AVCaptureVideoPreviewLayer
        layer.session = session
        layer.videoGravity = .resizeAspect
        return view
    }
    func updateUIView(_ uiView: Preview, context: Context) {}
}
