import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import ThreadbearKit

/// Codex's review of Daybreak finding 8: every picture under the per-file
/// cap could still add up, GIFs played at their own size, and any number
/// downloaded at once.
@Suite struct PictureMemoryTests {
    /// A hundred big pictures never hold more than the budget, the least
    /// recently used going first.
    @Test func theBudgetHoldsAcrossAllPictures() {
        let cache = CostLRU<Int, Data>(limit: 100)
        for i in 0..<100 {
            cache.set(Data(count: 1), for: i, cost: 24)
            #expect(cache.totalCost <= 100)
        }
        #expect(cache.count == 4)
        #expect(cache.value(for: 99) != nil)
        #expect(cache.value(for: 0) == nil)
        // Using one keeps it over an older one: 96 is the oldest until it's looked at.
        _ = cache.value(for: 96)
        cache.set(Data(), for: 200, cost: 10)
        #expect(cache.value(for: 96) != nil)
        #expect(cache.value(for: 97) == nil)
        #expect(cache.totalCost <= 100)
        // One over the whole budget isn't kept, and pushes nothing out.
        let before = cache.count
        cache.set(Data(), for: 300, cost: 101)
        #expect(cache.value(for: 300) == nil)
        #expect(cache.count == before)
    }

    @Test func downloadsRunAFewAtATime() async throws {
        let limit = ConcurrencyLimit(3)
        final class Count: @unchecked Sendable {
            let lock = NSLock()
            var now = 0, most = 0
            func change(_ by: Int) { lock.withLock { now += by; most = max(most, now) } }
        }
        let count = Count()
        try await withThrowingTaskGroup(of: Void.self) { group in
            for _ in 0..<20 {
                group.addTask {
                    try await limit.run {
                        count.change(1)
                        try await Task.sleep(for: .milliseconds(20))
                        count.change(-1)
                    }
                }
            }
            try await group.waitForAll()
        }
        #expect(count.most == 3)
        #expect(count.now == 0)
    }

    static func gif(width: Int, height: Int, frames: Int) throws -> Data {
        let ctx = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                         space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let out = NSMutableData()
        let dest = try #require(CGImageDestinationCreateWithData(out, UTType.gif.identifier as CFString, frames, nil))
        CGImageDestinationSetProperties(dest, [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0]] as CFDictionary)
        for i in 0..<frames {
            ctx.setFillColor(red: CGFloat(i % 2), green: 0.5, blue: 0.5, alpha: 1)
            ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
            CGImageDestinationAddImage(dest, try #require(ctx.makeImage()),
                                       [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFDelayTime: 0.05]] as CFDictionary)
        }
        #expect(CGImageDestinationFinalize(dest))
        return out as Data
    }

    /// Frames come out at the size shown, not the file's.
    @Test func framesAreDecodedDownsampled() throws {
        let source = try #require(try PictureSource.open(Self.gif(width: 800, height: 400, frames: 3)))
        let plan = try #require(AnimationPlan(source, maxSide: 200))
        #expect(plan.delays.count == 3)
        #expect(abs(plan.delays[0] - 0.05) < 0.001)
        #expect(plan.loopCount == 0)
        let frame = try #require(plan.frame(source, at: 2))
        #expect(frame.width == 200 && frame.height == 100)
    }

    /// Too many frames, or too many pixels across them, plays only the first.
    @Test func aHugeAnimationPlaysOnlyItsFirstFrame() throws {
        // The real limits, scaled down so the test GIFs stay small to make.
        let source = try #require(try PictureSource.open(Self.gif(width: 400, height: 400, frames: 10)))
        #expect(AnimationPlan(source, maxSide: 400, maxFrames: 9) == nil)
        #expect(AnimationPlan(source, maxSide: 400, maxFrames: 10) != nil)
        // 10 frames at 400 x 400 shown is 1.6 MP to decode a loop.
        #expect(AnimationPlan(source, maxSide: 400, maxTotalPixels: 1_000_000) == nil)
        // The same file shown at 200 x 200 is 0.4 MP: fine.
        #expect(AnimationPlan(source, maxSide: 200, maxTotalPixels: 1_000_000) != nil)
        #expect(AnimationPlan.maxFrames == 600)
        // A still picture has no plan.
        #expect(AnimationPlan(try #require(try PictureSource.open(Self.gif(width: 4, height: 4, frames: 1))), maxSide: 200) == nil)
    }
}

@Suite struct MediaFileCacheTests {
    private func key(_ n: Int) -> String { String(format: "%064x", n) }
    @Test func movingFilesHaveAByteCountAndAgeBudgetAcrossRestarts() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let cache = MediaFileCache(folder: folder, byteLimit: 10, fileLimit: 2, maxAge: 100)
        let t = Date()
        let first = try cache.save(Data(count: 4), key: key(1), ext: "gif", now: t)
        let second = try cache.save(Data(count: 4), key: key(2), ext: "mp4", now: t.addingTimeInterval(1))
        #expect(cache.touch(first, now: t.addingTimeInterval(2)))
        let third = try cache.save(Data(count: 4), key: key(3), ext: "gif", now: t.addingTimeInterval(3))
        #expect(!FileManager.default.fileExists(atPath: second.path))
        #expect(FileManager.default.fileExists(atPath: first.path))
        #expect(try cache.save(Data(count: 4), key: key(3), ext: "gif", now: t.addingTimeInterval(4)) == third)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).count == 2)
        try Data(count: 1).write(to: folder.appendingPathComponent("orphan"))
        let restarted = MediaFileCache(folder: folder, byteLimit: 5, fileLimit: 1, maxAge: 100)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).count == 1)
        try restarted.sweep(now: t.addingTimeInterval(200))
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
    }
    @Test func rendererOwnershipBoundsInstancesAndLateCallbacks() {
        var slots = RichRenderBudget()
        let first = UUID(), second = UUID(), third = UUID()
        let gotFirst = slots.claim(first)
        #expect(gotFirst)
        let gotSecond = slots.claim(second)
        #expect(gotSecond)
        let refusedThird = slots.claim(third)
        #expect(!refusedThird)
        let refusedFirst = slots.claim(first)
        #expect(!refusedFirst)
        slots.release(first)
        let gotThird = slots.claim(third)
        #expect(gotThird)
        slots.release(first)
        #expect(slots.count == RichRenderBudget.limit)
        slots.release(second)
        slots.release(third)
        #expect(slots.count == 0)
    }
}


@Suite @MainActor struct RichRenderQueueTests {
    @Test func visibleViewsQueueAndTimeoutsDoNotRestartOnScroll() {
        let queue = RichRenderQueue()
        let first = UUID(), second = UUID(), third = UUID()
        var made: [String] = []
        #expect(queue.request(first, key: "slow") { made.append("first") })
        #expect(queue.request(second, key: "good") { made.append("second") })
        #expect(queue.request(third, key: "next") { made.append("third") })
        #expect(made == ["first", "second"])
        #expect(queue.activeCount == 2 && queue.waitingCount == 1)
        queue.failed("slow")
        queue.release(first)
        #expect(made == ["first", "second", "third"])
        #expect(queue.activeCount == 2 && queue.waitingCount == 0)
        #expect(!queue.request(UUID(), key: "slow") { made.append("automatic retry") })
        queue.release(second); queue.release(third)
        #expect(queue.activeCount == 0)
    }
}

@Suite struct RichImageResourcesTests {
    @Test func browserImagesAreNativeCheckedAndOnlyPrivateStillPNGsReachThePage() throws {
        let ctx = try #require(CGContext(data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let image = try #require(ctx.makeImage())
        let png = NSMutableData()
        let dest = try #require(CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(dest, image, nil)
        #expect(CGImageDestinationFinalize(dest))
        let uri = "data:image/png;base64," + (png as Data).base64EncodedString()
        let accepted = RichImageResources("<img src=\"\(uri)\"><style>.a{background:url(\(uri))}</style>")
        #expect(accepted.files.count == 1)
        #expect(!accepted.source.contains("data:image"))
        #expect(accepted.source.contains("tbrich://image0"))
        #expect(try PictureSource.open(try #require(accepted.files["image0"])) != nil)
        var bomb = png as Data
        bomb.replaceSubrange(16..<24, with: [0, 0, 195, 80, 0, 0, 195, 80])
        let refused = RichImageResources("<img src=\"data:image/png;base64,\(bomb.base64EncodedString())\">")
        #expect(refused.files.isEmpty)
        #expect(refused.source.contains("tbrich://missing"))
    }
}

@Suite struct RichImageStoreTests {
    @Test func aliasesAndRepeatedLoadsCannotMultiplyDecodedImages() throws {
        let store = RichImageStore(["image0": Data([1])])
        for alias in ["tbrich://image0/?n=1", "tbrich://image0/path", "tbrich://image0/#fragment", "tbrich://image0"] {
            #expect(store.take(try #require(URL(string: alias))) == nil)
        }
        let url = try #require(URL(string: "tbrich://image0/"))
        #expect(store.take(url) != nil)
        #expect(store.take(url) == nil)
    }
}
