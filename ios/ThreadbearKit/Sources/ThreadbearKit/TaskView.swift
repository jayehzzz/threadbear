import Foundation

/// The Tasks page's one list, as the Mac's Tasks page has it
/// (desktop/core/src/task_view.rs, and web/src/task-view.ts for the website):
/// which tasks show, in what order, under which headings, and how subtasks
/// fold under their parent. Newest added first with no headings until the
/// sort or group menu says otherwise.
public enum TaskSort: String, CaseIterable, Sendable {
    case added, oldest, changed, priority, due

    public var title: String {
        switch self {
        case .added: "Newest added"
        case .oldest: "Oldest added"
        case .changed: "Recently changed"
        case .priority: "Priority"
        case .due: "Due date"
        }
    }

    public var symbol: String {
        switch self {
        case .added: "arrow.down"
        case .oldest: "arrow.up"
        case .changed: "clock"
        case .priority: "flag"
        case .due: "calendar"
        }
    }
}

public enum TaskGroup: String, CaseIterable, Sendable {
    case none, status, project, priority

    public var title: String {
        switch self {
        case .none: "No grouping"
        case .status: "Status"
        case .project: "Project"
        case .priority: "Priority"
        }
    }

    public var symbol: String {
        switch self {
        case .none: "list.bullet"
        case .status: "checklist"
        case .project: "folder"
        case .priority: "flag"
        }
    }
}

/// The filter menu's switches.
public struct TaskShow: Equatable, Sendable {
    /// Done and dropped tasks.
    public var closed = false
    /// Subtasks as rows of their own, not counted on their parent's row.
    public var subtaskRows = false
    /// Tasks an agent or the librarian added.
    public var agentAdded = true
    public init(closed: Bool = false, subtaskRows: Bool = false, agentAdded: Bool = true) {
        self.closed = closed
        self.subtaskRows = subtaskRows
        self.agentAdded = agentAdded
    }
}

/// One row of the list. `subtasks`: the ones folded into it, done of total.
public struct TaskLine: Hashable, Sendable {
    public var task: PhoneTask
    public var status: TaskStatus
    public var subtasks: (done: Int, total: Int)?

    public static func == (a: Self, b: Self) -> Bool {
        a.task == b.task && a.status == b.status && a.subtasks?.done == b.subtasks?.done && a.subtasks?.total == b.subtasks?.total
    }

    public func hash(into h: inout Hasher) {
        h.combine(task)
        h.combine(status)
    }
}

/// The rows under one heading. `title` is empty when nothing is grouped.
public struct TaskSection: Identifiable, Sendable {
    public var key: String
    public var title: String
    public var lines: [TaskLine]
    public var id: String { key }
}

/// A row once the folds are applied (`TaskView.rows`).
public enum TaskViewRow: Identifiable, Sendable {
    /// `open`: whether its subtasks are unfolded, nil with none to unfold.
    /// `quiet`: one of the quiet subtasks, shown dim.
    case task(TaskLine, depth: Int, open: Bool?, quiet: Bool)
    /// The subtasks of `parent` nobody has touched for two weeks, as one dim line.
    case quiet(parent: PhoneTask, count: Int, depth: Int, open: Bool)

    public var id: String {
        switch self {
        case let .task(line, depth, _, _): "\(depth):\(line.task.id)"
        case let .quiet(parent, _, depth, _): "\(depth):quiet:\(parent.id)"
        }
    }
}

public struct TaskCounts: Equatable, Sendable {
    public var open = 0
    public var needsYou = 0
    public var addedThisWeek = 0
}

public enum TaskView {
    public typealias Pair = (task: PhoneTask, status: TaskStatus)

    static let week: TimeInterval = 7 * 86_400
    /// How long an agent's subtask goes untouched before it sinks into its
    /// parent's one quiet line.
    static let quietAfter: TimeInterval = 2 * week
    /// Deeper than this nothing unfolds, should tasks ever nest in a ring.
    static let depthMax = 12

    /// What `unfolded` holds for a task's quiet line (the task's own id opens its subtasks).
    public static func quietKey(_ taskId: String) -> String { "quiet:\(taskId)" }

    static func date(_ iso: String?) -> Date? {
        iso.flatMap(ISODate.parse)
    }

    /// When it was added. A task from before the runner stamped that falls
    /// back to its last change, so it still has a place in the order.
    public static func added(_ t: PhoneTask) -> Date? { date(t.createdAt) ?? date(t.updatedAt) }
    static func changed(_ t: PhoneTask) -> Date? { date(t.updatedAt) ?? added(t) }

    /// Urgent first and no priority last, as Linear has it.
    static let priorityTitles = ["Urgent", "High", "Medium", "Low", "No priority"]
    static func priorityRank(_ p: String?) -> Int {
        switch p {
        case "urgent": 0
        case "high": 1
        case "medium": 2
        case "low": 3
        case nil: 4
        default: 2
        }
    }

    private static func newestFirst(_ a: PhoneTask, _ b: PhoneTask) -> Bool {
        let x = added(a) ?? .distantPast
        let y = added(b) ?? .distantPast
        if x != y { return x > y }
        if a.number != b.number { return a.number > b.number }
        return a.id < b.id
    }

    static func before(_ sort: TaskSort, _ a: PhoneTask, _ b: PhoneTask) -> Bool {
        switch sort {
        case .added:
            return newestFirst(a, b)
        case .oldest:
            return newestFirst(b, a)
        case .changed:
            let x = changed(a) ?? .distantPast
            let y = changed(b) ?? .distantPast
            return x != y ? x > y : newestFirst(a, b)
        case .priority:
            let x = priorityRank(a.priority)
            let y = priorityRank(b.priority)
            return x != y ? x < y : newestFirst(a, b)
        case .due:
            // Dates are ISO, so they order as text. Undated tasks come after.
            switch (a.due, b.due) {
            case let (x?, y?): return x != y ? x < y : newestFirst(a, b)
            case (.some, nil): return true
            case (nil, .some): return false
            case (nil, nil): return newestFirst(a, b)
            }
        }
    }

    public static func memberships(_ t: PhoneTask) -> [String] {
        t.projectIds ?? (t.projectId == "unfiled" ? [] : [t.projectId])
    }

    /// The status heading a task sits under: a To do one by its list.
    public static func heading(_ t: PhoneTask, _ status: TaskStatus) -> String {
        if status == .todo, t.list == "Backlog" { return "Backlog" }
        if status == .todo, t.list == "Up next" { return "Up next" }
        return status == .doing ? "In progress" : status.heading
    }

    static let statusOrder = ["Needs you", "In progress", "Waiting", "Up next", "To do", "Backlog", "Done", "Dropped"]

    private static func isClosed(_ s: TaskStatus) -> Bool { s == .done || s == .dropped }

    private static func isChild(_ child: PhoneTask, of parent: PhoneTask) -> Bool {
        child.projectId == parent.projectId && child.parentId == parent.id
    }

    /// A task's subtasks as its row counts them: how many are done, of how
    /// many that weren't dropped.
    static func folded(_ task: PhoneTask, _ all: [Pair]) -> (done: Int, total: Int)? {
        var done = 0
        var total = 0
        for (kid, status) in all where isChild(kid, of: task) && status != .dropped {
            total += 1
            if status == .done { done += 1 }
        }
        return total > 0 ? (done, total) : nil
    }

    /// An agent's subtask that is open, isn't waiting on the user or being
    /// worked on, has nothing open under it, and nobody has touched for two weeks.
    static func isQuiet(_ task: PhoneTask, _ status: TaskStatus, _ all: [Pair], now: Date) -> Bool {
        guard let by = task.by, by != "you", status == .todo || status == .waiting,
              let changed = changed(task), now.timeIntervalSince(changed) > quietAfter else { return false }
        return !all.contains { isChild($0.task, of: task) && !isClosed($0.status) }
    }

    /// The list's rows in order. `matching` is what the sheet's filter lets
    /// through and `all` is every task, so a folded parent counts subtasks the
    /// switches hide. A subtask that needs you keeps its own row: folded
    /// away, nothing on the sheet would say so.
    public static func lines(_ matching: [Pair], all: [Pair], show: TaskShow, sort: TaskSort) -> [TaskLine] {
        let visible = matching.filter { (show.closed || !isClosed($0.status)) && (show.agentAdded || $0.task.by == nil || $0.task.by == "you") }
        let shown = Set(visible.map { "\($0.task.projectId)\n\($0.task.id)" })
        return visible
            .filter { pair in
                show.subtaskRows || pair.status == .needsYou
                    || pair.task.parentId.map { !shown.contains("\(pair.task.projectId)\n\($0)") } ?? true
            }
            .map { TaskLine(task: $0.task, status: $0.status, subtasks: show.subtaskRows ? nil : folded($0.task, all)) }
            .sorted { before(sort, $0.task, $1.task) }
    }

    /// The lines under their headings. `projects` gives each project's name,
    /// in the order the headings take; a task in two projects shows under both.
    public static func sections(_ lines: [TaskLine], group: TaskGroup, projects: [(id: String, title: String)]) -> [TaskSection] {
        var out: [TaskSection]
        switch group {
        case .none:
            return [TaskSection(key: "", title: "", lines: lines)]
        case .status:
            out = statusOrder.map { title in
                TaskSection(key: "status:\(title)", title: title, lines: lines.filter { heading($0.task, $0.status) == title })
            }
        case .priority:
            out = priorityTitles.enumerated().map { rank, title in
                TaskSection(key: "priority:\(title)", title: title, lines: lines.filter { priorityRank($0.task.priority) == rank })
            }
        case .project:
            var known = projects
            for line in lines {
                for id in memberships(line.task) where !known.contains(where: { $0.id == id }) { known.append((id, id)) }
            }
            out = known.map { p in
                TaskSection(key: "project:\(p.id)", title: p.title, lines: lines.filter { memberships($0.task).contains(p.id) })
            }
            out.append(TaskSection(key: "project:", title: "No project", lines: lines.filter { memberships($0.task).isEmpty }))
        }
        return out.filter { !$0.lines.isEmpty }
    }

    /// One heading's rows with each unfolded task's subtasks under it, every
    /// level folding on its own. `unfolded` holds the ids of the tasks opened,
    /// and a `quietKey` for each quiet line opened. Open subtasks come first in
    /// their own order, then finished ones, then the quiet line. Dropped ones
    /// show only with done and dropped tasks switched on.
    public static func rows(_ lines: [TaskLine], all: [Pair], unfolded: Set<String>, show: TaskShow, now: Date) -> [TaskViewRow] {
        var out: [TaskViewRow] = []
        func under(_ p: Pair) -> TaskLine { TaskLine(task: p.task, status: p.status, subtasks: folded(p.task, all)) }
        func push(_ line: TaskLine, depth: Int, quiet: Bool) {
            let open: Bool? = line.subtasks == nil ? nil : depth < depthMax && unfolded.contains(line.task.id)
            out.append(.task(line, depth: depth, open: open, quiet: quiet))
            guard open == true else { return }
            let kids = all
                .filter { isChild($0.task, of: line.task) && (show.closed || $0.status != .dropped) }
                .sorted { a, b in
                    if isClosed(a.status) != isClosed(b.status) { return !isClosed(a.status) }
                    if a.task.order != b.task.order { return a.task.order < b.task.order }
                    return a.task.number < b.task.number
                }
            let sunk = kids.filter { isQuiet($0.task, $0.status, all, now: now) }
            let sunkIds = Set(sunk.map(\.task.id))
            for kid in kids where !sunkIds.contains(kid.task.id) { push(under(kid), depth: depth + 1, quiet: false) }
            guard !sunk.isEmpty else { return }
            let quietOpen = unfolded.contains(quietKey(line.task.id))
            out.append(.quiet(parent: line.task, count: sunk.count, depth: depth + 1, open: quietOpen))
            if quietOpen { for kid in sunk { push(under(kid), depth: depth + 1, quiet: true) } }
        }
        for line in lines { push(line, depth: 0, quiet: false) }
        return out
    }

    /// The numbers under the title.
    public static func counts(_ matching: [Pair], now: Date) -> TaskCounts {
        var c = TaskCounts()
        for (task, status) in matching {
            if !isClosed(status) { c.open += 1 }
            if status == .needsYou { c.needsYou += 1 }
            if let added = added(task), now.timeIntervalSince(added) < week { c.addedThisWeek += 1 }
        }
        return c
    }

    /// "now", "5m", "3h", "2d", "3w", as the Mac's rows have it.
    public static func since(_ then: Date?, now: Date) -> String {
        guard let then else { return "" }
        let s = max(0, Int(now.timeIntervalSince(then)))
        switch s {
        case ..<60: return "now"
        case ..<3600: return "\(s / 60)m"
        case ..<86400: return "\(s / 3600)h"
        case ..<(86400 * 7): return "\(s / 86400)d"
        default: return "\(s / (86400 * 7))w"
        }
    }

    private static let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

    /// The time on a row, following the sort: when it changed, its due day,
    /// or when it was added.
    public static func when(_ t: PhoneTask, sort: TaskSort, now: Date) -> String {
        switch sort {
        case .changed:
            return since(changed(t), now: now)
        case .due:
            if let due = t.due, due.count >= 10,
               let month = Int(due.dropFirst(5).prefix(2)), let day = Int(due.dropFirst(8).prefix(2)), (1...12).contains(month) {
                return "\(day) \(months[month - 1])"
            }
            return since(added(t), now: now)
        default:
            return since(added(t), now: now)
        }
    }
}
