import Foundation

/// A tick on the done card's Tasks strip on its way to the runner: which row
/// and what it asked for, kept as the command's value so the card shows it
/// at once and goes back if it's refused.
public struct DoneTaskTick: Sendable, Hashable {
    public enum Row: Sendable, Hashable {
        case close(taskId: String)
    }

    public var row: Row
    public var on: Bool

    public init(_ row: Row, on: Bool) {
        self.row = row
        self.on = on
    }

    public var change: ThreadChange {
        switch row {
        case let .close(taskId): .taskClosing(taskId: taskId, on: on)
        }
    }

    /// The command's value: "1c<taskId>", the first character on or off.
    public var value: String {
        switch row {
        case let .close(taskId): (on ? "1" : "0") + "c" + taskId
        }
    }

    public init?(value: String) {
        guard value.count >= 2, value.dropFirst().first == "c" else { return nil }
        self.init(.close(taskId: String(value.dropFirst(2))), on: value.first == "1")
    }
}

/// The done card's Tasks strip as the Mac draws it (composer_card.rs
/// render_done_tasks), in its words: the user's tasks an agent finished
/// there, theirs to close with a tick.
/// Every row of `next` is a follow-up; an older runner's offers (retired
/// 18 Dec 2026) are read past.
public struct DoneTaskRows: Sendable, Hashable {
    public struct Close: Sendable, Hashable, Identifiable {
        public var taskId: String
        public var on: Bool
        public var words: String
        public var state: String
        public var tip: String
        public var id: String { taskId }
    }

    public var closes: [Close]

    public var isEmpty: Bool { closes.isEmpty }

    public init(strip: PhoneDoneTasks?, pending: DoneTaskTick? = nil) {
        closes = (strip?.closes ?? []).map { c in
            let on = pending?.row == .close(taskId: c.taskId) ? pending!.on : c.on
            return Close(taskId: c.taskId, on: on, words: "Close #\(c.number) \(c.title)",
                         state: on ? "Closed" : "Agent says it's finished",
                         tip: on ? "Closed. Untick to open it again" : "The agent says this is finished. Tick to close the task now")
        }
    }
}
