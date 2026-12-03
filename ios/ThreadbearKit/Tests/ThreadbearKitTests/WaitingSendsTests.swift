import Foundation
import Testing
@testable import ThreadbearKit

/// Messages sent from the phone while the thread's runner is offline: each
/// shows dimmed with its own Cancel until the runner takes it (Mike, 6 Nov,
/// after "Sending…" sat there with the M5 asleep).
@Suite struct WaitingSendsTests {
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    var ms: Double { t0.timeIntervalSince1970 * 1000 }

    @Test func pendingOnesAlwaysShow() {
        let waiting = [WaitingSend(commandId: "b", state: .pending, text: "land it", createdAt: ms + 1000),
                       WaitingSend(commandId: "a", state: .pending, text: "land it", createdAt: ms)]
        let messages = [PhoneMessage(seq: 2, role: .user, text: "land it", origin: "phone", at: t0.addingTimeInterval(2))]
        // Oldest first, whatever order they came in.
        #expect(WaitingSends.shown(waiting, messages: messages).map(\.id) == ["a", "b"])
    }

    @Test func aTakenOneGoesOnceItsMessageArrives() {
        let waiting = [WaitingSend(commandId: "a", state: .taken, text: "land it", createdAt: ms),
                       WaitingSend(commandId: "b", state: .taken, text: "land it", createdAt: ms + 1000)]
        #expect(WaitingSends.shown(waiting, messages: []).map(\.id) == ["a", "b"])
        // One copy in the transcript stands for one of them (the older), not both.
        let one = [PhoneMessage(seq: 6, role: .user, text: "land it", origin: "phone", at: t0.addingTimeInterval(2))]
        #expect(WaitingSends.shown(waiting, messages: one).map(\.id) == ["b"])
        // The mirror's line for photos is part of the words it looks for.
        let photo = [WaitingSend(commandId: "c", state: .taken, text: "this one", photos: 1, createdAt: ms)]
        let mirrored = [PhoneMessage(seq: 6, role: .user, text: "this one\n\n[1 picture]", origin: "phone", at: t0)]
        #expect(WaitingSends.shown(photo, messages: mirrored).isEmpty)
        let alone = [WaitingSend(commandId: "d", state: .taken, text: "", photos: 2, createdAt: ms)]
        #expect(WaitingSends.shown(alone, messages: [PhoneMessage(seq: 7, role: .user, text: "[2 pictures]", origin: "phone", at: t0)]).isEmpty)
        // Typed at the Mac: not this one.
        let mac = [PhoneMessage(seq: 6, role: .user, text: "land it", at: t0.addingTimeInterval(2))]
        #expect(WaitingSends.shown(Array(waiting.prefix(1)), messages: mac).map(\.id) == ["a"])
    }

    /// Codex's review: "yes" sent twice a minute apart, the first already in
    /// the transcript, hid the second before it had gone anywhere; "yes"
    /// matched "yesterday"; a photo-only send matched anything.
    @Test func onlyItsOwnCopyHidesIt() {
        let again = [WaitingSend(commandId: "b", state: .taken, text: "yes", createdAt: ms)]
        let earlier = [PhoneMessage(seq: 4, role: .user, text: "yes", origin: "phone", at: t0.addingTimeInterval(-60))]
        #expect(WaitingSends.shown(again, messages: earlier).map(\.id) == ["b"])
        let longer = [PhoneMessage(seq: 5, role: .user, text: "yesterday was fine", origin: "phone", at: t0.addingTimeInterval(2))]
        #expect(WaitingSends.shown(again, messages: longer).map(\.id) == ["b"])
        let photo = [WaitingSend(commandId: "p", state: .taken, text: "", photos: 1, createdAt: ms)]
        #expect(WaitingSends.shown(photo, messages: longer).map(\.id) == ["p"])
    }

    /// R10 (2 Dec): the runner puts each video's saved path where its marker
    /// was (or after the words), so a video send never matched its copy and
    /// stayed "Sending…" under it until 30 s after it was done.
    @Test func aVideoSendGoesOnceItsMessageArrivesWithThePaths() {
        let placed = [WaitingSend(commandId: "v", state: .taken, text: "look [Video 1] here", videos: 1, createdAt: ms)]
        let landed = [PhoneMessage(seq: 8, role: .user, text: "look `/Users/x/.threadbear/media/t1/phone-video-1a2b3c4d.mp4` here", origin: "phone", at: t0)]
        #expect(WaitingSends.shown(placed, messages: landed).isEmpty)
        let unplaced = [WaitingSend(commandId: "w", state: .taken, text: "this one", videos: 2, createdAt: ms)]
        let both = [PhoneMessage(seq: 9, role: .user, text: "this one\n\n`/m/a-1.mp4` `/m/b-2.mov`", origin: "phone", at: t0)]
        #expect(WaitingSends.shown(unplaced, messages: both).isEmpty)
        // Other words, or one video short, aren't it.
        let other = [PhoneMessage(seq: 10, role: .user, text: "that one\n\n`/m/a-1.mp4` `/m/b-2.mov`", origin: "phone", at: t0)]
        #expect(WaitingSends.shown(unplaced, messages: other).map(\.id) == ["w"])
        let short = [PhoneMessage(seq: 11, role: .user, text: "this one\n\n`/m/a-1.mp4`", origin: "phone", at: t0)]
        #expect(WaitingSends.shown(unplaced, messages: short).map(\.id) == ["w"])
        // A video file named in the words is his, not one of the videos.
        let named = [WaitingSend(commandId: "n", state: .taken, text: "Compare [Video 1] with `/tmp/old.mp4`", videos: 1, createdAt: ms)]
        let namedLanded = [PhoneMessage(seq: 14, role: .user, text: "Compare `/m/new-4.mp4` with `/tmp/old.mp4`", origin: "phone", at: t0)]
        #expect(WaitingSends.shown(named, messages: namedLanded).isEmpty)
        let alone = [WaitingSend(commandId: "x", state: .taken, text: "", videos: 1, createdAt: ms)]
        #expect(WaitingSends.shown(alone, messages: [PhoneMessage(seq: 12, role: .user, text: "`/m/c-3.mp4`", origin: "phone", at: t0)]).isEmpty)
        #expect(WaitingSends.shown(alone, messages: [PhoneMessage(seq: 13, role: .user, text: "yes", origin: "phone", at: t0)]).map(\.id) == ["x"])
    }

    @Test func theLineSaysWhichRunnerIsOffline() {
        let pending = WaitingSend(commandId: "a", state: .pending, text: "x", createdAt: ms)
        #expect(WaitingSends.note(pending, offlineRunner: "Laptop") == "Laptop is offline, sends when it's back")
        #expect(WaitingSends.note(pending, offlineRunner: nil) == "Sending…")
        // Taken: it's going, offline or not.
        var taken = pending
        taken.state = .taken
        #expect(WaitingSends.note(taken, offlineRunner: "Laptop") == "Sending…")
        #expect(!taken.canCancel && pending.canCancel)
    }

    /// The bug behind it: the old line only looked at whether every runner
    /// was offline, and the Mac mini and the cloud box are always up.
    @Test func offlineGoesByTheThreadsOwnRunner() {
        let runners = [PhoneRunner(runnerId: "laptop", name: "Laptop", lastSeenAt: t0.addingTimeInterval(-600)),
                       PhoneRunner(runnerId: "mac-mini", name: "Mac mini", lastSeenAt: t0)]
        #expect(WaitingSends.offlineRunner("laptop", in: runners, at: t0) == "Laptop")
        #expect(WaitingSends.offlineRunner("mac-mini", in: runners, at: t0) == nil)
        #expect(WaitingSends.offlineRunner("gone", in: runners, at: t0) == nil)
    }

    @Test func theFakeBackendQueuesWhileItsRunnerIsOffline() async throws {
        let backend = FakeBackend(turnDelay: .milliseconds(10), runnerOnline: false)
        let thread = try #require(try await firstInbox(backend))
        let first = try await backend.send(threadId: thread.threadId, text: "one")
        _ = try await backend.send(threadId: thread.threadId, text: "two")
        var stream = backend.waiting(thread.threadId).makeAsyncIterator()
        #expect(try await stream.next()?.map(\.text) == ["one", "two"])
        #expect(try await backend.cancel(first))
        #expect(try await backend.cancel(first) == false)
        var again = backend.waiting(thread.threadId).makeAsyncIterator()
        #expect(try await again.next()?.map(\.text) == ["two"])
    }

    private func firstInbox(_ backend: FakeBackend) async throws -> PhoneThread? {
        var it = backend.threads(.inbox).makeAsyncIterator()
        return try await it.next()?.first
    }
}
