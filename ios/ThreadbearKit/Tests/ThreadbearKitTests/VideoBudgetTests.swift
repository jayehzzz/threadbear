import Foundation
import Testing
@testable import ThreadbearKit

/// Daybreak, 11 Dec 2026: a reply's video is decoded for its poster at the
/// size its file says, so a small file claiming 30000 pixels square could run
/// the app out of memory each time the thread opened. Another Mac's runner
/// may not check, so the phone does, before AVFoundation sees the file.
@Suite struct VideoBudgetTests {
    struct Cases: Decodable {
        struct Case: Decodable {
            var name: String
            var input: String
            var expect: Bool
            var sound: Bool?
            var differs: [String: String]?
        }
        var cases: [Case]
    }

    static func cases() throws -> [Cases.Case] {
        // ios/ThreadbearKit/Tests/ThreadbearKitTests/ -> the repo.
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let url = repo.appendingPathComponent("shared/cases/video-dimensions.json")
        return try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url)).cases
    }

    static func fixture(_ name: String) throws -> Data {
        let c = try #require(try cases().first { $0.name == name }, "\(name)")
        return try #require(Data(base64Encoded: c.input))
    }

    /// The cases the runner and Android run too (shared/cases/video-dimensions.json).
    @Test func theSharedCases() throws {
        let cases = try Self.cases()
        #expect(cases.count >= 50)
        for c in cases where c.differs?["ios"] == nil {
            let data = try #require(Data(base64Encoded: c.input), "\(c.name)")
            #expect(VideoBudget.allows(data, needsPicture: c.sound != true) == c.expect, "\(c.name)")
        }
    }

    /// What decodeVideo calls before it saves the file or makes a generator.
    @Test func aClipClaiming30000PixelsSquareIsRefusedBeforeDecoding() throws {
        #expect(throws: PictureDownloadError.tooManyPixels) { try VideoBudget.check(Self.fixture("30000x30000, shown and coded")) }
        #expect(throws: PictureDownloadError.tooManyPixels) { try VideoBudget.check(Self.fixture("shown at 1920x1080, coded at 30000x30000")) }
        #expect(throws: PictureDownloadError.tooManyPixels) { try VideoBudget.check(Self.fixture("ftyp and nothing else")) }
        try VideoBudget.check(Self.fixture("a 3840x2160 clip, as a 4K 60fps screen recording or phone video is, moov first"))
        try VideoBudget.check(Self.fixture("an upright phone clip: 3840x2160 stored sideways with a quarter turn"))
        // A review's sound, which ReviewMedia checks before AVPlayer has it.
        #expect(throws: PictureDownloadError.tooManyPixels) {
            try VideoBudget.check(Self.fixture("a sound file carrying a 30000x30000 picture track, read as a sound"), needsPicture: false)
        }
        try VideoBudget.check(Self.fixture("a sound file (M4A), read as a sound, with no picture track"), needsPicture: false)
    }

    /// A file of millions of tiny boxes is walked without holding them.
    @Test func aFloodOfBoxesIsRefusedQuickly() {
        var flood = Data([0, 0, 0, 16]) + Data("ftypisom".utf8) + Data(count: 4)
        for _ in 0..<1_000_000 { flood.append(contentsOf: [0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]) }
        let started = Date()
        #expect(!VideoBudget.allows(flood))
        // And of boxes it looks for: a moov of a million empty tracks.
        let traks = (0..<1_000_000).reduce(into: Data()) { d, _ in d.append(contentsOf: [0, 0, 0, 8, 0x74, 0x72, 0x61, 0x6B]) }
        let size = UInt32(8 + traks.count)
        let moov = Data([UInt8(size >> 24), UInt8(size >> 16 & 0xFF), UInt8(size >> 8 & 0xFF), UInt8(size & 0xFF)]) + Data("moov".utf8) + traks
        #expect(!VideoBudget.allows(Data([0, 0, 0, 16]) + Data("ftypisom".utf8) + Data(count: 4) + moov))
        #expect(Date().timeIntervalSince(started) < 5)
    }
}
