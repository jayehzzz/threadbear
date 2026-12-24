import Foundation

/// Tasks in the Inbox (docs/protocol/task-workspace.md, "Tasks in the
/// Inbox"): the open tasks of every saved view with `inbox: true`, over its
/// threads. Each is listed once however many of those views show it, and not
/// at all while the row of a thread that's in the Inbox already stands for it.
/// A copy of desktop/core/src/inbox_tasks.rs and inbox_priority.rs, held to
/// the same cases (shared/cases/inbox-tasks.json) as the website's.
public enum InboxTasks {
    /// How many show before "Show 4 more tasks", so a broad view can't push
    /// the threads out of sight.
    static let shownCount = 5
    /// How many days out a due date still counts as soon.
    private static let soonDays = 3

    /// The tasks to list, most pressing first. `finished` is where an agent
    /// says it finished a task, by task, and `inbox` the threads in the Inbox.
    public static func list(views: [SavedTaskView], tasks: [TaskView.Pair], finished: [String: String], inbox: Set<String>,
                            now: Date, timeZone: TimeZone = .current) -> [TaskView.Pair] {
        let feeding = views.filter(\.showsInInbox)
        guard !feeding.isEmpty else { return [] }
        let today = TaskDay(date: now, timeZone: timeZone)
        let stands = threadTasks(tasks, finished: finished, today: today)
        let taken = Set(inbox.compactMap { stands[$0] })
        // By status, so one just ticked off keeps its place a moment (TasksStore).
        let listed = tasks.filter { pair in
            !pair.status.isClosed && !taken.contains(pair.task.id) && feeding.contains {
                $0.matches(pair.task, status: pair.status, needsYou: pair.needsYou, now: now, timeZone: timeZone)
            }
        }
        return listed.map { pair -> (pair: TaskView.Pair, key: [Int]) in
            let due = dueDay(pair.task.due)
            let priority = pair.task.priority
            return (pair, [tier(priority, due, today), due.map(today.countDays(to:)) ?? .max, rank(priority), pair.task.number])
        }
        .sorted { $0.key.lexicographicallyPrecedes($1.key) }
        .map(\.pair)
    }

    /// How many of `total` are drawn, and how many the line under them offers.
    public static func countShown(_ total: Int, all: Bool) -> (shown: Int, more: Int) {
        // A line for just one more would take the room that one would.
        all || total <= shownCount + 1 ? (total, 0) : (shownCount, total - shownCount)
    }

    /// The task each thread stands for: its most pressing open one, leaving
    /// out one an agent finished in that thread (it waits there for a tick,
    /// not for more work).
    private static func threadTasks(_ tasks: [TaskView.Pair], finished: [String: String], today: TaskDay) -> [String: String] {
        let byId = Dictionary(tasks.map { ($0.task.id, $0.task) }, uniquingKeysWith: { first, _ in first })
        var best: [String: (id: String, key: [Int])] = [:]
        for (task, status, _) in tasks where !status.isClosed && !task.threadIds.isEmpty {
            let (priority, due) = inherited(task, byId)
            let key = [tier(priority, due, today), rank(priority), due.map(today.countDays(to:)) ?? .max,
                       priority != nil || due != nil ? 0 : 1, task.number]
            for thread in task.threadIds where finished[task.id] != thread {
                if let held = best[thread], !key.lexicographicallyPrecedes(held.key) { continue }
                best[thread] = (task.id, key)
            }
        }
        return best.mapValues(\.id)
    }

    /// A task's priority and due day, each its own or its nearest parent's.
    private static func inherited(_ task: PhoneTask, _ byId: [String: PhoneTask]) -> (String?, TaskDay?) {
        var priority = task.priority
        var due = dueDay(task.due)
        var parent = task.parentId
        // Deep enough for any real tree, and a loop can't go on for ever.
        for _ in 0..<16 where priority == nil || due == nil {
            guard let above = parent.flatMap({ byId[$0] }) else { break }
            priority = priority ?? above.priority
            due = due ?? dueDay(above.due)
            parent = above.parentId
        }
        return (priority, due)
    }

    private static func tier(_ priority: String?, _ due: TaskDay?, _ today: TaskDay) -> Int {
        let days = due.map(today.countDays(to:)) ?? .max
        if priority == "urgent" || days <= 0 { return 0 }
        if priority == "high" { return 1 }
        if days <= soonDays { return 2 }
        return rank(priority) == 2 ? 3 : 4
    }

    private static func rank(_ priority: String?) -> Int {
        switch priority {
        case "urgent": 0
        case "high": 1
        case "low": 3
        case nil: 4
        default: 2
        }
    }

    /// The day it's due as written, the time of one with a time left off.
    private static func dueDay(_ due: String?) -> TaskDay? { due.flatMap { TaskDay(text: String($0.prefix(10))) } }
}

public extension SavedTaskView {
    /// Whether its open tasks show in the Inbox, ticked on the Mac.
    var showsInInbox: Bool { extra["inbox"] == .bool(true) }
}
