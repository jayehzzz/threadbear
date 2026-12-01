import Foundation
import os
import Testing
@testable import ThreadbearKit

@Suite struct VideoPrepTests {
    @Test func qualityTierAndRetryPolicy() {
        #expect(VideoPrep.initialTier(durationSeconds: 8) == .hd720)
        #expect(VideoPrep.initialTier(durationSeconds: 20) == .hd720)
        #expect(VideoPrep.initialTier(durationSeconds: 35) == .sd540)
        #expect(VideoPrep.initialTier(durationSeconds: 95) == .medium)

        #expect(VideoPrep.shouldRetryAtMedium(tier: .hd720, exportedBytes: 12 * 1024 * 1024, durationSeconds: 20) == true)
        #expect(VideoPrep.shouldRetryAtMedium(tier: .sd540, exportedBytes: 11 * 1024 * 1024, durationSeconds: 60) == true)
        #expect(VideoPrep.shouldRetryAtMedium(tier: .hd720, exportedBytes: 9 * 1024 * 1024, durationSeconds: 20) == false)
        #expect(VideoPrep.shouldRetryAtMedium(tier: .medium, exportedBytes: 25 * 1024 * 1024, durationSeconds: 50) == false)
        #expect(VideoPrep.shouldRetryAtMedium(tier: .sd540, exportedBytes: 15 * 1024 * 1024, durationSeconds: 120) == false)
    }

    @Test func chunkRangesHandlesSingleMultiAndCap() {
        #expect(VideoPrep.chunkRanges(byteCount: 0) == nil)
        #expect(VideoPrep.chunkRanges(byteCount: 5 * 1024 * 1024) == [0..<(5 * 1024 * 1024)])
        #expect(VideoPrep.chunkRanges(byteCount: VideoPrep.maxSingleBytes) == [0..<VideoPrep.maxSingleBytes])

        // 20 MB splits into 9 MB + 9 MB + 2 MB.
        let twenty = 20 * 1024 * 1024
        let ranges = VideoPrep.chunkRanges(byteCount: twenty)
        #expect(ranges == [
            0..<(9 * 1024 * 1024),
            (9 * 1024 * 1024)..<(18 * 1024 * 1024),
            (18 * 1024 * 1024)..<twenty,
        ])

        // Exactly 12 chunks (108 MB) fits; 1 byte over does not.
        #expect(VideoPrep.chunkRanges(byteCount: VideoPrep.maxVideoBytes)?.count == VideoPrep.maxChunks)
        #expect(VideoPrep.chunkRanges(byteCount: VideoPrep.maxVideoBytes + 1) == nil)
    }

    @Test func readChunkSlicesFromDisk() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("clip.mp4")
        let full = Data((0..<250).map { UInt8($0 % 251) })
        try full.write(to: file)

        let ranges = try #require(VideoPrep.chunkRanges(byteCount: full.count, singleCap: 100, chunkSize: 100, maxChunks: 4))
        #expect(ranges.count == 3)
        var stitched = Data()
        for range in ranges {
            stitched.append(try VideoPrep.readChunk(from: file, range: range))
        }
        #expect(stitched == full)
    }

    @Test func formatDurationAndCleanName() {
        #expect(VideoPrep.formatDuration(0) == "0:00")
        #expect(VideoPrep.formatDuration(24.4) == "0:24")
        #expect(VideoPrep.formatDuration(65) == "1:05")
        #expect(VideoPrep.formatDuration(3661) == "1:01:01")
        #expect(VideoPrep.cleanName("/tmp/dir/IMG_1234.MOV") == "IMG_1234.mp4")
        #expect(VideoPrep.cleanName("my clip (final).m4v") == "my clip _final_.mp4")
        #expect(VideoPrep.cleanName("..") == nil)
    }
}

@Suite struct VideoUploadTests {
    @Test func multiChunkUploadKeepsWhenKeptAndDiscardsAllWhenDropped() async throws {
        let (stream, sink) = AsyncStream<String>.makeStream()
        let progress = OSAllocatedUnfairLock(initialState: [(Int, Int)]())
        let upload = VideoUpload(
            chunkCount: 3,
            uploadChunk: { i in "chunk-\(i)" },
            discard: { sink.yield($0) },
            onProgress: { done, total in progress.withLock { $0.append((done, total)) } }
        )
        let ids = try await upload.storageIds
        #expect(ids == ["chunk-0", "chunk-1", "chunk-2"])
        let last = progress.withLock { $0.last }
        #expect(last?.0 == 3 && last?.1 == 3)
        upload.keep()

        // Dropped without keep: every chunk is discarded.
        var dropped: VideoUpload? = VideoUpload(
            chunkCount: 3,
            uploadChunk: { i in "drop-\(i)" },
            discard: { sink.yield($0) }
        )
        _ = try await dropped?.storageIds
        dropped = nil

        var seen = Set<String>()
        for await id in stream {
            seen.insert(id)
            if seen.count == 3 { break }
        }
        #expect(seen == ["drop-0", "drop-1", "drop-2"])
    }

    @Test func failingMidChunkDiscardsAlreadyUploadedChunks() async {
        let (stream, sink) = AsyncStream<String>.makeStream()
        let upload = VideoUpload(
            chunkCount: 3,
            uploadChunk: { i in
                if i == 2 { throw TransportError.server("lost signal") }
                return "partial-\(i)"
            },
            discard: { sink.yield($0) }
        )
        await #expect(throws: Error.self) {
            _ = try await upload.storageIds
        }
        var seen = Set<String>()
        for await id in stream {
            seen.insert(id)
            if seen.count == 2 { break }
        }
        #expect(seen == ["partial-0", "partial-1"])
    }

    @Test func inlinePicturesHandlesMixedPhotoAndVideoMarkers() {
        let m = InlinePictures.markString
        let sent = InlinePictures.sentText("First \(m) then \(m) and \(m)", kinds: [.photo, .video, .photo])
        #expect(sent == "First [Picture 1] then [Video 1] and [Picture 2]")
        #expect(InlinePictures.sentText(" \(m) \(m) ", kinds: [.photo, .video]) == "")
        #expect(InlinePictures.pieces(sent) == [
            .words("First "),
            .picture(1),
            .words(" then "),
            .video(1),
            .words(" and "),
            .picture(2),
        ])
        #expect(InlinePictures.unplacedVideos("Look at [Video 1]", count: 2) == 1)

        let waiting = WaitingSend(commandId: "c1", state: .pending, text: "Check this", photos: 1, videos: 2, createdAt: 1000)
        #expect(WaitingSends.mirrored(waiting) == "Check this\n\n[1 picture] [2 videos]")
    }

    @Test func threadPicturesPastedIncludesSyncedVideos() {
        let pics = ThreadPictures([
            MessageImage(seq: 5, src: "video:1", url: "https://store/v1", mediaType: "video/mp4"),
            MessageImage(seq: 5, src: "picture:1", url: "https://store/p1", mediaType: "image/jpeg"),
        ])
        #expect(pics.pasted(seq: 5).map(\.url) == ["https://store/p1", "https://store/v1"])

        // A mirrored video must not hide a missing photo's "[1 picture]" notice.
        let videoOnly = ThreadPictures([
            MessageImage(seq: 5, src: "video:1", url: "https://store/v1", mediaType: "video/mp4"),
        ])
        #expect(videoOnly.words(of: "hi\n\n[1 picture]", seq: 5) == "hi\n\n[1 picture]")
        #expect(pics.words(of: "hi\n\n[1 picture]", seq: 5) == "hi")
    }
}
