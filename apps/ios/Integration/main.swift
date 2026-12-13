import Foundation

let root = URL(fileURLWithPath: CommandLine.arguments[1])
let expected = try Data(contentsOf: root.appendingPathComponent("expected.bin"))
for algorithm in 0...2 {
    let receiver = Receiver(outputDirectory: root)
    let frames = [UInt8](try Data(contentsOf: root.appendingPathComponent("\(algorithm).frames")))
    var offset = 0
    var recovered: URL?
    while offset < frames.count && recovered == nil {
        let length = frames[offset..<offset+4].reduce(0) { ($0 << 8) | Int($1) }
        offset += 4
        let frame = Data(frames[offset..<offset+length]); offset += length
        let (_, url) = try receiver.ingest(frame)
        recovered = url
    }
    guard let recovered else {
        fatalError("did not recover fixture for compression \(algorithm)")
    }
    let actual = try Data(contentsOf: recovered)
    precondition(actual == expected)
    precondition(recovered.lastPathComponent == "binary.dat")
    precondition(recovered.deletingLastPathComponent().lastPathComponent == "nested")
    print("Swift → Rust AF2 → recovery + BLAKE3 verify + safe path export passed: algorithm \(algorithm)")
}

// End-to-end 6-code AF-Grid grayscale Y-plane test: C++ AF-Grid decode + ROI tracking → Rust AF2 recovery.
let dimsText = try String(contentsOf: root.appendingPathComponent("afgrid_dims.txt"), encoding: .utf8)
let dimsLines = dimsText.split(separator: "\n").map(String.init)
precondition(dimsLines.count >= 2)

let afgridDecoder = ZxingDecoder()
let afgridReceiver = Receiver(outputDirectory: root)
var afgridRecovered: URL?
var sawTrackedFrame = false

for (page, line) in dimsLines.enumerated() {
    if afgridRecovered != nil { break }
    let parts = line.split(separator: " ")
    let width = Int32(parts[0])!
    let height = Int32(parts[1])!
    let yData = try Data(contentsOf: root.appendingPathComponent("afgrid_\(page).y"))
    precondition(yData.count == Int(width) * Int(height))

    let tiles = yData.withUnsafeBytes { raw -> [DecodedQrTile] in
        guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return [] }
        return afgridDecoder.decode(
            yPixels: base,
            length: yData.count,
            width: width,
            height: height,
            rowStride: width
        )
    }
    precondition(tiles.count == 6, "expected 6 AF-Grid tiles on page \(page), got \(tiles.count)")
    if page > 0 && afgridDecoder.lastDecodeUsedTracking {
        sawTrackedFrame = true
    }
    for tile in tiles {
        let (_, url) = try afgridReceiver.ingest(tile.payload)
        if let url {
            afgridRecovered = url
            break
        }
    }
}

guard let afgridRecovered else {
    fatalError("did not recover fixture from 6-code AF-Grid grayscale images")
}
precondition(sawTrackedFrame, "expected FAST ROI tracking on subsequent 6-code AF-Grid pages")
let afgridActual = try Data(contentsOf: afgridRecovered)
precondition(afgridActual == expected)
print("Swift → C++ 6-code AF-Grid (tracked) → Rust AF2 → BLAKE3 verify passed")
