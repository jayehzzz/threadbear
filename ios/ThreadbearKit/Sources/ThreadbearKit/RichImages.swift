import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Authored data URLs never reach WebKit. Valid raster images are checked from
/// their metadata, flattened and downsampled, then served by a private scheme.
public struct RichImageResources: Sendable {
    public let source: String
    public let files: [String: Data]

    public init(_ source: String) {
        let regex = try! NSRegularExpression(pattern: "data:image/[a-z0-9.+-]+;base64,[a-z0-9+/=]+", options: .caseInsensitive)
        let original = source as NSString
        let rewritten = NSMutableString(string: source)
        var files: [String: Data] = [:]
        var replacements: [(NSRange, String)] = []
        var seen: [String: String] = [:]
        var total = 0
        var attempts = 0
        for match in regex.matches(in: source, range: NSRange(location: 0, length: original.length)) {
            if Task.isCancelled { break }
            let uri = original.substring(with: match.range)
            if let known = seen[uri] { replacements.append((match.range, known)); continue }
            let blocked = "tbrich://missing"
            var target = blocked
            if attempts < 4, uri.utf8.count <= 64 * 1024,
               let comma = uri.firstIndex(of: ","), let data = Data(base64Encoded: String(uri[uri.index(after: comma)...])),
               let png = Self.checkedPNG(data, attempts: &attempts), total + png.count <= 16 * 1024 * 1024 {
                let key = "image\(files.count)"
                files[key] = png
                total += png.count
                target = "tbrich://\(key)/"
            }
            seen[uri] = target
            replacements.append((match.range, target))
        }
        for (range, value) in replacements.reversed() { rewritten.replaceCharacters(in: range, with: value) }
        self.source = rewritten as String
        self.files = files
    }

    private static func checkedPNG(_ data: Data, attempts: inout Int) -> Data? {
        attempts += 1
        guard let source = try? PictureSource.open(data, maxPixels: 4_000_000),
              let size = PictureSource.pixelSize(source) else { return nil }
        let frames = CGImageSourceGetCount(source)
        guard frames <= 60, Double(size.width) * Double(size.height) * Double(frames) <= 16_000_000 else { return nil }
        // A static preview only decodes frame zero, never an animation timeline.
        guard let image = PictureSource.thumbnail(source, maxSide: 1024) else { return nil }
        let bytes = NSMutableData()
        guard let output = CGImageDestinationCreateWithData(bytes, UTType.png.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(output, image, nil)
        guard CGImageDestinationFinalize(output), bytes.length <= 4 * 1024 * 1024 else { return nil }
        return bytes as Data
    }
}

/// Exact, one-use resource URLs prevent aliases from multiplying browser decodes.
public final class RichImageStore: @unchecked Sendable {
    private let files: [String: Data]
    private var served: Set<String> = []
    private let lock = NSLock()
    public init(_ files: [String: Data]) { self.files = files }
    public func take(_ url: URL) -> Data? {
        lock.withLock {
            guard let name = url.host, url.absoluteString == "tbrich://\(name)/", let bytes = files[name], !served.contains(name) else { return nil }
            served.insert(name)
            return bytes
        }
    }
}
