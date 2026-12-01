import Foundation
import Testing
@testable import ThreadbearKit

@Suite struct UndoNoticeTests {
    private let now = Date(timeIntervalSince1970: 1_760_000_000)

    private func thread(_ id: String, title: String = "Fix login", snoozedUntil: Date? = nil, archivedAt: Date? = nil) -> PhoneThread {
        PhoneThread(threadId: id, title: title, lastActivityAt: now, snoozedUntil: snoozedUntil, archivedAt: archivedAt)
    }

    @Test func noticeCopyAndSymbols() {
        let archived = UndoNotice(id: 1, threadId: "a1", title: "Release 1.2", kind: .archived)
        #expect(archived.heading == "Archived")
        #expect(archived.displayTitle == "Release 1.2")
        #expect(archived.symbol == "archivebox")
        #expect(archived.accessibilityLabel == "Archived: Release 1.2")

        let blankTitle = UndoNotice(id: 2, threadId: "a2", title: "   ", kind: .archived)
        #expect(blankTitle.displayTitle == "Untitled")

        let hib = UndoNotice(id: 3, threadId: "a3", title: "Deploy check", kind: .hibernated(detail: "1 hour"))
        #expect(hib.heading == "Hibernated · 1 hour")
        #expect(hib.symbol == "moon.zzz")
        #expect(hib.accessibilityLabel == "Hibernated · 1 hour: Deploy check")

        let hibBare = UndoNotice(id: 4, threadId: "a4", title: "Deploy check", kind: .hibernated(detail: nil))
        #expect(hibBare.heading == "Hibernated")

        #expect(UndoNotice.hibernateDetail(for: .snoozeUntilRestart) == "Until restart")
        #expect(UndoNotice.hibernateDetail(for: .snooze(until: now.addingTimeInterval(3600)), explicit: "Tomorrow, 9 am") == "Tomorrow, 9 am")
        #expect(UndoNotice.hibernateDetail(for: .snooze(until: now.addingTimeInterval(3600))) == nil)
    }

    @Test func undoBeforeCommandSentDoesNotStoreRestoredSnapshot() {
        var shelf = UndoShelf()
        let row = thread("a1")
        _ = shelf.show(threadId: "a1", title: row.title, kind: .archived, inboxSnapshot: row)

        let taken = shelf.takeForUndo()
        #expect(taken?.commandSent == false)
        #expect(taken?.notice.threadId == "a1")
        #expect(shelf.notice == nil)
        #expect(shelf.restoredInbox.isEmpty)
        // Double tap is a no-op.
        #expect(shelf.takeForUndo() == nil)
    }

    @Test func undoAfterCommandSentKeepsRestoredSnapshotUntilDoneAndBackInInbox() {
        var shelf = UndoShelf()
        let row = thread("a1")
        let notice = shelf.show(threadId: "a1", title: row.title, kind: .archived, inboxSnapshot: row)
        shelf.markCommandSent(noticeId: notice.id)

        let taken = shelf.takeForUndo()
        #expect(taken?.commandSent == true)
        #expect(shelf.restoredInbox["a1"] == row)

        // While the unarchive command is still queued, an inbox snapshot that still has a1
        // (because the earlier archive hasn't synced yet) must NOT drop the restore guard.
        shelf.inboxArrived([row], now: now, stillHolding: { $0 == "a1" }, isDone: { _ in false })
        #expect(shelf.restoredInbox["a1"] == row)

        // Once archive finishes and drops a1, restore snapshot keeps it visible.
        shelf.inboxArrived([], now: now, stillHolding: { $0 == "a1" }, isDone: { _ in false })
        #expect(shelf.restoredInbox["a1"] == row)

        // Even once unarchive is done, if the inbox list hasn't caught up yet, keep it.
        shelf.inboxArrived([], now: now, stillHolding: { $0 == "a1" }, isDone: { $0 == "a1" })
        #expect(shelf.restoredInbox["a1"] == row)

        // When unarchive is done AND the inbox list contains a1 awake and unarchived, drop it.
        shelf.inboxArrived([row], now: now, stillHolding: { $0 == "a1" }, isDone: { $0 == "a1" })
        #expect(shelf.restoredInbox.isEmpty)
    }

    @Test func failedRestoreCommandDropsSnapshot() {
        var shelf = UndoShelf()
        let row = thread("a1")
        let notice = shelf.show(threadId: "a1", title: row.title, kind: .hibernated(detail: "1 hour"), inboxSnapshot: row)
        shelf.markCommandSent(noticeId: notice.id)
        _ = shelf.takeForUndo()
        #expect(shelf.restoredInbox["a1"] == row)

        shelf.inboxArrived([], now: now, stillHolding: { _ in false }, isDone: { _ in false })
        #expect(shelf.restoredInbox.isEmpty)
    }

    @Test func reArchivingClearsPreviousRestoredSnapshotAndReplacesNotice() {
        var shelf = UndoShelf()
        let row = thread("a1")
        let first = shelf.show(threadId: "a1", title: row.title, kind: .archived, inboxSnapshot: row)
        shelf.markCommandSent(noticeId: first.id)
        _ = shelf.takeForUndo()
        #expect(shelf.restoredInbox["a1"] == row)

        let second = shelf.show(threadId: "a1", title: row.title, kind: .archived, inboxSnapshot: row)
        #expect(second.id != first.id)
        #expect(shelf.restoredInbox.isEmpty)
        #expect(shelf.notice == second)
    }

    @Test func dismissByIdOnlyClearsMatchingNotice() {
        var shelf = UndoShelf()
        let first = shelf.show(threadId: "a1", title: "One", kind: .archived, inboxSnapshot: nil)
        let second = shelf.show(threadId: "a2", title: "Two", kind: .hibernated(detail: "1 hour"), inboxSnapshot: nil)

        // Stale timer for the first notice does not dismiss the second.
        shelf.dismiss(id: first.id)
        #expect(shelf.notice == second)

        // Stale markCommandSent for the first notice does not flip the second.
        shelf.markCommandSent(noticeId: first.id)
        #expect(shelf.current?.commandSent == false)

        shelf.dismiss(threadId: "a1")
        #expect(shelf.notice == second)

        shelf.dismiss(threadId: "a2")
        #expect(shelf.notice == nil)
    }
}
