import Foundation

struct DecodedQrTile {
    let payload: Data
    let bbox: (Int32, Int32, Int32, Int32)
}

/// Multi-code Y-luma decoder backed by FAST ZXing-C++ + AF-Grid (`core/zxing-decoder`).
/// Not thread-safe; invoked serially on the camera capture queue.
final class ZxingDecoder {
    private static let maxTrackedCodes = 18
    private static let headerWords = 6
    private static let inputOffset = headerWords + 4 * maxTrackedCodes
    private static let trackingWords = headerWords + 8 * maxTrackedCodes
    private static let trackMargin: Float = 0.35

    private var tracker = [Int32](repeating: 0, count: trackingWords)
    private(set) var lastDecodeUsedTracking = false

    init() {
        precondition(airferry_zxing_abi_version() == 2, "airferry_zxing ABI too old")
    }

    func resetTracking() {
        for i in tracker.indices {
            tracker[i] = 0
        }
        lastDecodeUsedTracking = false
    }

    func decode(
        yPixels: UnsafePointer<UInt8>,
        length: Int,
        width: Int32,
        height: Int32,
        rowStride: Int32
    ) -> [DecodedQrTile] {
        guard length > 0, width > 0, height > 0, rowStride >= width else {
            return []
        }

        let hintCount = trackedHintCount()
        if hintCount > 0 {
            let trackedHits = tracker.withUnsafeBufferPointer { buf -> [DecodedQrTile] in
                guard let base = buf.baseAddress else { return [] }
                return runDecode(
                    yPixels: yPixels,
                    length: length,
                    width: width,
                    height: height,
                    rowStride: rowStride,
                    hints: base.advanced(by: Self.headerWords),
                    hintCount: hintCount
                )
            }
            observe(hits: trackedHits, full: false)
            if !trackedHits.isEmpty {
                lastDecodeUsedTracking = true
                return trackedHits
            }
        }

        let allHits = runDecode(
            yPixels: yPixels,
            length: length,
            width: width,
            height: height,
            rowStride: rowStride,
            hints: nil,
            hintCount: 0
        )
        observe(hits: allHits, full: true)
        lastDecodeUsedTracking = false
        return allHits
    }

    private func trackedHintCount() -> Int {
        let trackerCount = tracker.count
        let needFull = tracker.withUnsafeMutableBufferPointer { buf -> Int32 in
            guard let ptr = buf.baseAddress else { return 1 }
            return airferry_zxing_track(ptr, trackerCount, 0, 0)
        }
        if needFull != 0 {
            return 0
        }
        let n = Int(tracker[0])
        return (1...Self.maxTrackedCodes).contains(n) ? n : 0
    }

    private func observe(hits: [DecodedQrTile], full: Bool) {
        let n = min(hits.count, Self.maxTrackedCodes)
        for i in 0..<n {
            let base = Self.inputOffset + i * 4
            let b = hits[i].bbox
            tracker[base] = b.0
            tracker[base + 1] = b.1
            tracker[base + 2] = b.2
            tracker[base + 3] = b.3
        }
        let trackerCount = tracker.count
        _ = tracker.withUnsafeMutableBufferPointer { buf -> Int32 in
            guard let ptr = buf.baseAddress else { return -1 }
            return airferry_zxing_track(ptr, trackerCount, full ? 2 : 1, Int32(n))
        }
    }

    private func runDecode(
        yPixels: UnsafePointer<UInt8>,
        length: Int,
        width: Int32,
        height: Int32,
        rowStride: Int32,
        hints: UnsafePointer<Int32>?,
        hintCount: Int
    ) -> [DecodedQrTile] {
        var outBuf: UnsafeMutablePointer<UInt8>?
        var outLen = 0
        let ok = airferry_zxing_decode_multi_y(
            yPixels,
            length,
            width,
            height,
            rowStride,
            hints,
            hintCount,
            Self.trackMargin,
            &outBuf,
            &outLen
        )
        defer { airferry_zxing_buffer_free(outBuf) }
        guard ok == 1, let outBuf, outLen >= 4 else {
            return []
        }
        return Self.parsePacked(outBuf, length: outLen)
    }

    private static func readUInt32LE(_ ptr: UnsafePointer<UInt8>, at offset: Int) -> UInt32 {
        UInt32(ptr[offset])
            | (UInt32(ptr[offset + 1]) << 8)
            | (UInt32(ptr[offset + 2]) << 16)
            | (UInt32(ptr[offset + 3]) << 24)
    }

    private static func parsePacked(_ ptr: UnsafePointer<UInt8>, length: Int) -> [DecodedQrTile] {
        let count = Int(readUInt32LE(ptr, at: 0))
        guard count > 0, count <= maxTrackedCodes else { return [] }
        var offset = 4
        var out: [DecodedQrTile] = []
        out.reserveCapacity(count)
        for _ in 0..<count {
            guard length - offset >= 4 else { return [] }
            let payloadLen = Int(readUInt32LE(ptr, at: offset))
            offset += 4
            guard payloadLen >= 0, length - offset >= payloadLen + 16 else { return [] }
            let payload = Data(bytes: ptr.advanced(by: offset), count: payloadLen)
            offset += payloadLen
            let x0 = Int32(bitPattern: readUInt32LE(ptr, at: offset))
            let y0 = Int32(bitPattern: readUInt32LE(ptr, at: offset + 4))
            let x1 = Int32(bitPattern: readUInt32LE(ptr, at: offset + 8))
            let y1 = Int32(bitPattern: readUInt32LE(ptr, at: offset + 12))
            offset += 16
            out.append(DecodedQrTile(payload: payload, bbox: (x0, y0, x1, y1)))
        }
        return out
    }
}
