import AVFoundation
import CoreGraphics
import CoreTransferable
import Foundation
import ThreadbearKit
import UniformTypeIdentifiers

/// A picked video copied to a temporary file without loading its bytes into memory.
nonisolated struct PickedVideoFile: Transferable, Sendable {
    let url: URL
    let name: String?

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie) { received in
            let dir = VideoExporter.tempDirectory()
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let ext = received.file.pathExtension.isEmpty ? "mov" : received.file.pathExtension
            let copy = dir.appendingPathComponent("src-\(UUID().uuidString).\(ext)")
            try FileManager.default.copyItem(at: received.file, to: copy)
            return PickedVideoFile(url: copy, name: received.file.lastPathComponent)
        }
    }
}

/// A compressed MP4 ready to upload from disk (either in one ≤ 10 MB POST or
/// sliced into 9 MB chunks), plus its poster frame for the composer strip and chip.
nonisolated struct PreparedVideo: Sendable {
    let fileURL: URL
    let thumbnail: CGImage
    let duration: Double
    let byteCount: Int
    let name: String?
}

/// Compresses picked or recorded videos off the main thread with
/// `AVAssetExportSession` (H.264 MP4, metadata stripped via `.forSharing()`,
/// `shouldOptimizeForNetworkUse = true` so `moov` sits at the front).
nonisolated enum VideoExporter {
    static func tempDirectory() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("VideoUploads", isDirectory: true)
    }

    /// Copies a camera-recorded movie out of `UIImagePickerController`'s
    /// ephemeral temp folder before the picker dismisses and deletes it.
    static func copyCameraMovie(from url: URL) throws -> URL {
        let dir = tempDirectory()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let ext = url.pathExtension.isEmpty ? "mov" : url.pathExtension
        let copy = dir.appendingPathComponent("cam-\(UUID().uuidString).\(ext)")
        try FileManager.default.copyItem(at: url, to: copy)
        return copy
    }

    static func prepare(sourceURL: URL, name: String?) async throws -> PreparedVideo {
        defer { try? FileManager.default.removeItem(at: sourceURL) }
        let result: Result<PreparedVideo, Error> = await PhotoPrep.inTurn {
            do {
                return .success(try await prepareNow(sourceURL: sourceURL, name: name))
            } catch {
                return .failure(error)
            }
        }
        return try result.get()
    }

    private static func prepareNow(sourceURL: URL, name: String?) async throws -> PreparedVideo {
        let asset = AVURLAsset(url: sourceURL)
        let cmDuration = try await asset.load(.duration)
        let duration = cmDuration.seconds.isFinite && cmDuration.seconds >= 0 ? cmDuration.seconds : 0

        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: PhotoPrep.thumbnailPixels, height: PhotoPrep.thumbnailPixels)
        let thumbnail = try await generator.image(at: .zero).image

        let initialTier = VideoPrep.initialTier(durationSeconds: duration)
        var exportedURL: URL? = try await export(asset: asset, tier: initialTier)
        var keepOutput = false
        defer {
            if !keepOutput, let url = exportedURL {
                try? FileManager.default.removeItem(at: url)
            }
        }
        var byteCount = exportedURL.map(fileSize) ?? 0

        if VideoPrep.shouldRetryAtMedium(tier: initialTier, exportedBytes: byteCount, durationSeconds: duration) {
            let smallerURL = try await export(asset: asset, tier: .medium)
            let smallerBytes = fileSize(of: smallerURL)
            if smallerBytes > 0, smallerBytes < byteCount {
                if let previous = exportedURL { try? FileManager.default.removeItem(at: previous) }
                exportedURL = smallerURL
                byteCount = smallerBytes
            } else {
                try? FileManager.default.removeItem(at: smallerURL)
            }
        }

        guard let finalURL = exportedURL, byteCount > 0 else {
            throw TransportError.server("Couldn't prepare that video.")
        }
        guard byteCount <= VideoPrep.maxVideoBytes else {
            let limitMB = VideoPrep.maxVideoBytes / (1024 * 1024)
            throw TransportError.server("That video is too big to send even compressed (over \(limitMB) MB). Try trimming it first.")
        }

        keepOutput = true
        return PreparedVideo(
            fileURL: finalURL,
            thumbnail: thumbnail,
            duration: duration,
            byteCount: byteCount,
            name: VideoPrep.cleanName(name)
        )
    }

    private static func export(asset: AVURLAsset, tier: VideoPrep.QualityTier) async throws -> URL {
        let dir = tempDirectory()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let outputURL = dir.appendingPathComponent("out-\(UUID().uuidString).mp4")

        let preferred = presetName(for: tier)
        let fallback = AVAssetExportPresetMediumQuality
        let preset: String
        if let session = AVAssetExportSession(asset: asset, presetName: preferred),
           session.supportedFileTypes.contains(.mp4) {
            preset = preferred
        } else {
            preset = fallback
        }
        guard let session = AVAssetExportSession(asset: asset, presetName: preset) else {
            throw TransportError.server("Couldn't compress that video.")
        }
        session.shouldOptimizeForNetworkUse = true
        session.metadataItemFilter = .forSharing()
        do {
            try await session.export(to: outputURL, as: .mp4)
        } catch {
            try? FileManager.default.removeItem(at: outputURL)
            throw TransportError.server("Couldn't compress that video.")
        }
        return outputURL
    }

    private static func presetName(for tier: VideoPrep.QualityTier) -> String {
        switch tier {
        case .hd720: AVAssetExportPreset1280x720
        case .sd540: AVAssetExportPreset960x540
        case .medium: AVAssetExportPresetMediumQuality
        }
    }

    private static func fileSize(of url: URL) -> Int {
        (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
    }
}
