import Foundation

/// A recent archive or hibernate from this phone, shown in a bottom toast with
/// an Undo button until it's tapped, dismissed, replaced or its timer ends.
public struct UndoNotice: Equatable, Sendable, Identifiable {
    public enum Kind: Equatable, Sendable {
        case archived
        /// Short label for how long it's hibernating (e.g. "1 hour", "Tomorrow, 9 am", "Until restart").
        case hibernated(detail: String?)
    }

    public var id: UInt64
    public var threadId: String
    public var title: String
    public var kind: Kind

    public init(id: UInt64, threadId: String, title: String, kind: Kind) {
        self.id = id
        self.threadId = threadId
        self.title = title
        self.kind = kind
    }

    /// Plain heading on the toast: "Archived", "Hibernated", or "Hibernated · 1 hour".
    public var heading: String {
        switch kind {
        case .archived:
            return "Archived"
        case let .hibernated(detail):
            if let detail, !detail.isEmpty { return "Hibernated · \(detail)" }
            return "Hibernated"
        }
    }

    /// Thread name shown under the heading, falling back to "Untitled".
    public var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "Untitled" : trimmed
    }

    /// SF Symbol matching the row's swipe action.
    public var symbol: String {
        switch kind {
        case .archived: "archivebox"
        case .hibernated: "moon.zzz"
        }
    }

    /// VoiceOver summary of what just happened.
    public var accessibilityLabel: String {
        "\(heading): \(displayTitle)"
    }

    /// VoiceOver hint for the Undo button.
    public var undoAccessibilityHint: String {
        switch kind {
        case .archived: "Puts this thread back in the inbox"
        case .hibernated: "Wakes this thread back to the inbox"
        }
    }

    /// The short detail shown on a hibernate toast when no preset title was passed.
    public static func hibernateDetail(for change: ThreadChange, explicit: String? = nil) -> String? {
        if let explicit {
            let trimmed = explicit.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        if case .snoozeUntilRestart = change { return "Until restart" }
        return nil
    }
}

/// Holds the active undo toast and any rows optimistically restored to the inbox
/// after Undo until Convex's live inbox list catches up with them.
public struct UndoShelf: Equatable, Sendable {
    public struct PendingUndo: Equatable, Sendable {
        public var notice: UndoNotice
        /// The thread's inbox row before it was archived or hibernated, if it came from the inbox.
        public var inboxSnapshot: PhoneThread?
        /// True once the archive/hibernate command has been handed to PendingCommands.
        /// False while a pre-send animation delay is still running (so Undo can just cancel it).
        public var commandSent: Bool

        public init(notice: UndoNotice, inboxSnapshot: PhoneThread?, commandSent: Bool = false) {
            self.notice = notice
            self.inboxSnapshot = inboxSnapshot
            self.commandSent = commandSent
        }
    }

    /// What the toast currently shows, if anything.
    public private(set) var current: PendingUndo?
    /// Snapshots of inbox rows put back by Undo while the unarchive/wake command is on its way
    /// or settling, keyed by threadId, so the row appears at once without waiting on Convex.
    public private(set) var restoredInbox: [String: PhoneThread] = [:]
    private var nextId: UInt64 = 0

    /// How long the toast stays up before auto-dismissing (matches Mac's ArchivedToast).
    public static let duration: Duration = .seconds(6)

    public init() {}

    public var notice: UndoNotice? { current?.notice }

    /// Shows a fresh undo toast, replacing any earlier one.
    @discardableResult
    public mutating func show(threadId: String, title: String, kind: UndoNotice.Kind, inboxSnapshot: PhoneThread?) -> UndoNotice {
        nextId &+= 1
        let notice = UndoNotice(id: nextId, threadId: threadId, title: title, kind: kind)
        // Archiving or hibernating this thread again drops any earlier optimistic restore for it.
        restoredInbox.removeValue(forKey: threadId)
        current = PendingUndo(notice: notice, inboxSnapshot: inboxSnapshot, commandSent: false)
        return notice
    }

    /// Marks that the archive/hibernate command for `noticeId` has now been sent to the backend.
    public mutating func markCommandSent(noticeId: UInt64) {
        guard current?.notice.id == noticeId else { return }
        current?.commandSent = true
    }

    /// Takes the current notice for Undo, clearing the toast and keeping its inbox snapshot
    /// (if it came from the inbox and the command was already sent) so the row reappears at once.
    public mutating func takeForUndo() -> PendingUndo? {
        guard let pending = current else { return nil }
        current = nil
        if pending.commandSent, let snapshot = pending.inboxSnapshot {
            restoredInbox[pending.notice.threadId] = snapshot
        }
        return pending
    }

    /// Dismisses the toast (either unconditionally, or only if it still has `id`).
    public mutating func dismiss(id: UInt64? = nil) {
        guard let current else { return }
        if id == nil || current.notice.id == id {
            self.current = nil
        }
    }

    /// Dismisses the toast if it's about `threadId` (e.g. its archive failed or it was brought back elsewhere).
    public mutating func dismiss(threadId: String) {
        if current?.notice.threadId == threadId {
            current = nil
        }
    }

    /// Stops keeping a restored snapshot for `threadId` (command failed, settled, or inbox caught up).
    public mutating func finishRestore(threadId: String) {
        restoredInbox.removeValue(forKey: threadId)
    }

    /// Drops restored snapshots once their undo command is no longer holding or has finished
    /// and the live inbox list contains the thread awake and unarchived again.
    public mutating func inboxArrived(
        _ list: [PhoneThread],
        now: Date,
        stillHolding: (String) -> Bool,
        isDone: (String) -> Bool
    ) {
        let liveAwakeIds = Set(list.filter { $0.archivedAt == nil && !InboxSections.isSnoozed($0, now: now) }.map(\.threadId))
        for id in Array(restoredInbox.keys) {
            if !stillHolding(id) || (isDone(id) && liveAwakeIds.contains(id)) {
                restoredInbox.removeValue(forKey: id)
            }
        }
    }

    /// Clears all state on unpair or leaving the demo.
    public mutating func clear() {
        current = nil
        restoredInbox = [:]
    }
}
