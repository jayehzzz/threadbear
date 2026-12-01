import Foundation

/// Planning, chunk slicing and formatting for videos uploaded from the phone
/// (docs/protocol/threads.md, "Videos from the phone", backend API 114).
///
/// Kept free of AVAssetExportSession so `swift test` on macOS never drives the
/// hardware video encoder; the iPhone app's `VideoExporter` wraps the export.
public enum VideoPrep {
    /// Largest single POST accepted by `/phone/upload` (convex/phone.ts PHONE_UPLOADS.maxBytes).
    public static let maxSingleBytes = 10 * 1024 * 1024
    /// Size of each chunk when a compressed video still exceeds `maxSingleBytes`.
    /// 9 MB leaves clear headroom under the 10 MB HTTP cap.
    public static let chunkBytes = 9 * 1024 * 1024
    /// Maximum chunks per video (convex/phone.ts MAX_VIDEO_CHUNKS).
    public static let maxChunks = 12
    /// Maximum compressed size of a single video: 12 x 9 MB = 108 MB.
    public static let maxVideoBytes = maxChunks * chunkBytes
    /// Maximum total video chunks across all videos in one message (convex/phone.ts MAX_VIDEO_CHUNKS_PER_COMMAND).
    public static let maxChunksPerMessage = 24
    /// Longest clip duration where a second pass at medium quality is tried if the
    /// initial 720p/540p pass came out over 10 MB.
    public static let retrySinglePassMaxSeconds: Double = 90

    /// Which export quality tier to pick first from the clip's duration.
    public enum QualityTier: String, Equatable, Sendable {
        case hd720
        case sd540
        case medium
    }

    /// Short clips stay crisp at 720p; medium clips target 540p; longer clips
    /// start at medium quality so they compress small and fast.
    public static func initialTier(durationSeconds: Double) -> QualityTier {
        guard durationSeconds.isFinite, durationSeconds > 0 else { return .hd720 }
        if durationSeconds <= 20 { return .hd720 }
        if durationSeconds <= 60 { return .sd540 }
        return .medium
    }

    /// Whether a clip that exported above 10 MB at a higher tier should try one
    /// pass at `.medium` to fit inside a single 10 MB upload before falling back
    /// to chunked upload.
    public static func shouldRetryAtMedium(tier: QualityTier, exportedBytes: Int, durationSeconds: Double) -> Bool {
        tier != .medium
            && exportedBytes > maxSingleBytes
            && durationSeconds.isFinite
            && durationSeconds > 0
            && durationSeconds <= retrySinglePassMaxSeconds
    }

    /// Byte ranges for uploading a prepared video file: 1 range covering the
    /// whole file if `byteCount <= maxSingleBytes`, else slices of `chunkSize`.
    /// Returns `nil` for empty files or files that would exceed `maxChunks`.
    public static func chunkRanges(byteCount: Int, singleCap: Int = maxSingleBytes, chunkSize: Int = chunkBytes, maxChunks: Int = maxChunks) -> [Range<Int>]? {
        guard byteCount > 0, chunkSize > 0, maxChunks > 0 else { return nil }
        if byteCount <= singleCap { return [0..<byteCount] }
        var ranges: [Range<Int>] = []
        var offset = 0
        while offset < byteCount {
            let end = min(offset + chunkSize, byteCount)
            ranges.append(offset..<end)
            if ranges.count > maxChunks { return nil }
            offset = end
        }
        return ranges
    }

    /// Reads one slice of a video file from disk without loading the whole file.
    public static func readChunk(from url: URL, range: Range<Int>) throws -> Data {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(range.lowerBound))
        guard let data = try handle.read(upToCount: range.count), data.count == range.count else {
            throw NSError(domain: "VideoPrep", code: 1, userInfo: [NSLocalizedDescriptionKey: "Couldn't read the video chunk."])
        }
        return data
    }

    /// Duration badge for the composer tile ("0:24", "1:05", "1:02:03").
    public static func formatDuration(_ seconds: Double) -> String {
        guard seconds.isFinite, seconds >= 0 else { return "0:00" }
        let total = Int(seconds.rounded())
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        if h > 0 { return String(format: "%d:%02d:%02d", h, m, s) }
        return String(format: "%d:%02d", m, s)
    }

    /// Cleans a source filename to a safe `.mp4` display name for the Mac.
    public static func cleanName(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let last = raw.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
        let stem: String
        if let dot = last.lastIndex(of: "."), dot > last.startIndex {
            stem = String(last[..<dot])
        } else {
            stem = last
        }
        let cleaned = stem
            .replacingOccurrences(of: #"[^a-zA-Z0-9._ -]+"#, with: "_", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty, cleaned != ".", cleaned != ".." else { return nil }
        return String(cleaned.prefix(80)) + ".mp4"
    }
}
