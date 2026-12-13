import Foundation

enum ReceiveError: LocalizedError {
    case invalid(String)
    var errorDescription: String? { if case .invalid(let text) = self { return text }; return nil }
}

private struct SnapshotEntry: Decodable {
    let kind: Int
    let path: String
    let save_path: String
    let offset: Int
    let size: Int
}

private struct ReceiverSnapshotV2: Decodable {
    let schema_version: Int
    let meta_confirmed: Bool
    let transfer_id_hex: String
    let total_raw_size: UInt64
    let entry_count: Int
    let chunk_count: Int
    let legacy_peer_frames: UInt64
    let entries: [SnapshotEntry]
}

/// All methods are called on the camera's serial processing queue.
final class Receiver {
    private static let maxMemoryBytes: UInt64 = 64 * 1024 * 1024
    private static let ingestError = UInt64(UInt32.max) << 32
    private let outputDirectory: URL?
    init(outputDirectory: URL? = nil) { self.outputDirectory = outputDirectory }
    private var handle: UnsafeMutableRawPointer?
    private(set) var finished = false
    deinit { airferry_receiver_destroy(handle) }

    private func ensureHandle() -> UnsafeMutableRawPointer {
        if let handle { return handle }
        precondition(airferry_native_abi_version() >= 4, "native transfer-engine ABI too old")
        let created = airferry_receiver_create(0, 0)!
        handle = created
        return created
    }

    private func readSnapshot(_ handle: UnsafeMutableRawPointer) -> ReceiverSnapshotV2? {
        guard let cstr = airferry_receiver_snapshot_json(handle) else { return nil }
        defer { airferry_free_string(cstr) }
        let jsonData = Data(String(cString: cstr).utf8)
        return try? JSONDecoder().decode(ReceiverSnapshotV2.self, from: jsonData)
    }

    private func sanitizeRelativeComponents(_ savePath: String) throws -> [String] {
        let components = savePath.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard !components.isEmpty else { throw ReceiveError.invalid("无效空路径") }
        for comp in components {
            if comp.isEmpty || comp == "." || comp == ".." || comp.contains("\\") || comp.contains("\0") {
                throw ReceiveError.invalid("拒绝写入不安全路径：\(savePath)")
            }
        }
        return components
    }

    func ingest(_ frame: Data) throws -> (String, URL?) {
        guard !finished, !frame.isEmpty else { return ("等待有效二维码", nil) }
        let handle = ensureHandle()
        let status = frame.withUnsafeBytes {
            airferry_receiver_ingest(handle, $0.bindMemory(to: UInt8.self).baseAddress, frame.count)
        }

        let snapshot = readSnapshot(handle)
        if let snapshot, !snapshot.meta_confirmed, snapshot.legacy_peer_frames > 0 {
            throw ReceiveError.invalid("检测到旧版 v1 协议二维码，请将发送端升级到 AF2 (v2.0.0)")
        }
        guard status != Self.ingestError else {
            if let snapshot, snapshot.meta_confirmed {
                return ("等待传输码 · 已锁定传输 \(snapshot.transfer_id_hex.prefix(8))", nil)
            }
            return ("等待 AF2 二维码…", nil)
        }

        if let snapshot, snapshot.meta_confirmed, snapshot.total_raw_size > Self.maxMemoryBytes {
            throw ReceiveError.invalid("原始数据超过 iOS 当前 64 MiB 内存限额。")
        }

        let received = status >> 32
        guard (status & 1) != 0 || airferry_receiver_is_complete(handle) != 0 else {
            if let snapshot, snapshot.meta_confirmed {
                return ("已接收 \(received) 符号 · \(snapshot.chunk_count) 块", nil)
            }
            return ("正在同步… 已接收 \(received) 符号", nil)
        }

        guard let snapshot, snapshot.meta_confirmed else {
            throw ReceiveError.invalid("传输元数据未就绪，请重试。")
        }
        guard snapshot.total_raw_size <= Self.maxMemoryBytes else {
            throw ReceiveError.invalid("原始数据超过 iOS 当前 64 MiB 内存限额。")
        }

        var pointer: UnsafeMutablePointer<UInt8>?
        var count = 0
        guard airferry_receiver_assemble(handle, &pointer, &count) == 1, let pointer else {
            throw ReceiveError.invalid("文件组装失败，请重置后重试。")
        }
        defer { airferry_buffer_free(pointer, count) }

        guard UInt64(count) == snapshot.total_raw_size,
              airferry_receiver_verify_final_stream(handle, pointer, count) == 1 else {
            throw ReceiveError.invalid("AF2 完整性校验失败（BLAKE3），未保存文件。")
        }

        let data = Data(bytes: pointer, count: count)
        let root = try outputDirectory ?? FileManager.default.url(
            for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true
        )
        let folder = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

        var firstFileURL: URL?
        for entry in snapshot.entries {
            let parts = try sanitizeRelativeComponents(entry.save_path)
            var dest = folder
            for part in parts {
                dest.appendPathComponent(part)
            }
            if entry.kind == 2 {
                try FileManager.default.createDirectory(at: dest, withIntermediateDirectories: true)
                continue
            }
            guard entry.offset >= 0, entry.size >= 0, entry.offset + entry.size <= data.count else {
                throw ReceiveError.invalid("清单偏移越界，未保存文件。")
            }
            try FileManager.default.createDirectory(
                at: dest.deletingLastPathComponent(), withIntermediateDirectories: true
            )
            let slice = data.subdata(in: entry.offset ..< (entry.offset + entry.size))
            try slice.write(to: dest, options: .atomic)
            if firstFileURL == nil {
                firstFileURL = dest
            }
        }

        finished = true
        return ("接收完成，BLAKE3 校验通过", firstFileURL ?? folder)
    }
}
