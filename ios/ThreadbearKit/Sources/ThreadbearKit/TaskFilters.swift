import Foundation

// The phone Tasks page's view chips and Board, as the Mac's Tasks page has
// them (desktop/gpui/src/task_workspace.rs: `Filter`, `BOARD_ORDER`).

/// Which tasks the page shows: the Mac's left-bar views. A project is one
/// chip that opens a menu, as there can be dozens. Once the Mac has synced
/// its saved views (`userPrefs.taskViews`), they take the place of the fixed
/// chips after All (`listChips`); `view` is one of them, by id.
public enum TaskFilter: Hashable, Sendable {
    case all, needsYou, pressing, upNext, backlog, noProject
    case project(String)
    case view(String)

    /// The chips before the Project one, in the Mac's order.
    public static let fixedFilters: [TaskFilter] = [.all, .needsYou, .pressing, .upNext, .backlog, .noProject]

    public var title: String {
        switch self {
        case .all: "All"
        case .needsYou: "Needs you"
        case .pressing: "Pressing"
        case .upNext: "Up next"
        case .backlog: "Backlog"
        case .noProject: "No project"
        case .project: "Project"
        case .view: "View"
        }
    }

    /// How it's kept between launches.
    public var storageKey: String {
        switch self {
        case .all: "all"
        case .needsYou: "needsYou"
        case .pressing: "pressing"
        case .upNext: "upNext"
        case .backlog: "backlog"
        case .noProject: "noProject"
        case let .project(id): "project:\(id)"
        case let .view(id): "view:\(id)"
        }
    }

    /// Back from `storageKey`; anything it doesn't know is All.
    public init(storageKey: String) {
        if storageKey.hasPrefix("project:"), storageKey.count > 8 {
            self = .project(String(storageKey.dropFirst(8)))
            return
        }
        if storageKey.hasPrefix("view:"), storageKey.count > 5 {
            self = .view(String(storageKey.dropFirst(5)))
            return
        }
        self = Self.fixedFilters.first { $0.storageKey == storageKey } ?? .all
    }

    public var projectId: String? {
        if case let .project(id) = self { return id }
        return nil
    }

    /// `views` and `now` are for a saved view, matched as the Mac does.
    public func matches(_ task: PhoneTask, status: TaskStatus, today: TaskDay, timeZone: TimeZone = .current,
                        views: [SavedTaskView] = [], now: Date = .now) -> Bool {
        switch self {
        case .all: true
        case .needsYou: status == .needsYou
        case .pressing: TaskFilters.isPressing(task, today: today, timeZone: timeZone)
        case .upNext: TaskView.heading(task, status) == "Up next"
        case .backlog: TaskView.heading(task, status) == "Backlog"
        case .noProject: TaskView.memberships(task).isEmpty
        case let .project(id): TaskView.memberships(task).contains(id)
        case let .view(id): views.first { $0.id == id }?.matches(task, status: status, now: now, timeZone: timeZone) ?? false
        }
    }

    /// The chips before the Project one: the fixed ones, or with a synced
    /// list (`views`, even an empty one) All and then each of its views.
    public static func listChips(views: [SavedTaskView]?) -> [TaskFilter] {
        guard let views else { return fixedFilters }
        return [.all] + views.map { .view($0.id) }
    }

    /// What a remembered choice comes to with this list. A view that has
    /// gone is All, and so is a fixed chip the list replaced, but for
    /// Pressing, which becomes the list's Pressing view when it has one.
    /// With no list a view is All: only the fixed chips show.
    public func resolve(views: [SavedTaskView]?) -> TaskFilter {
        switch self {
        case .all, .project: return self
        case let .view(id): return views?.contains { $0.id == id } == true ? self : .all
        case .pressing:
            guard let views else { return self }
            return views.first { $0.builtin == SavedTaskView.pressing }.map { .view($0.id) } ?? .all
        case .needsYou, .upNext, .backlog, .noProject: return views == nil ? self : .all
        }
    }

    /// The view it picks, if it's one of these.
    public func findView(in views: [SavedTaskView]?) -> SavedTaskView? {
        guard case let .view(id) = self else { return nil }
        return views?.first { $0.id == id }
    }
}

/// A Board column: one status heading and its rows.
public struct TaskBoardColumn: Identifiable, Sendable {
    public var title: String
    public var lines: [TaskLine]
    public var id: String { title }
}

public enum TaskFilters {
    /// What the Inbox's Tasks badge counts (runner/src/task-badge.ts): an
    /// open task overdue, due today or urgent.
    public static func isPressing(_ task: PhoneTask, today: TaskDay, timeZone: TimeZone = .current) -> Bool {
        guard !task.isClosed else { return false }
        if task.priority == "urgent" { return true }
        guard let day = TaskDates.findDueDay(task.due, timeZone: timeZone) else { return false }
        return day <= today
    }

    /// Each chip's number: its open tasks, subtasks and agents' too, so
    /// Pressing's is the badge's.
    public static func countOpenTasks(_ all: [TaskView.Pair], filters: [TaskFilter], today: TaskDay,
                                      timeZone: TimeZone = .current, views: [SavedTaskView] = [],
                                      now: Date = .now) -> [TaskFilter: Int] {
        var out: [TaskFilter: Int] = [:]
        for f in filters { out[f] = 0 }
        for (task, status) in all where status != .done && status != .dropped {
            for f in filters where f.matches(task, status: status, today: today, timeZone: timeZone, views: views, now: now) {
                out[f, default: 0] += 1
            }
        }
        return out
    }

    /// Whether every word typed is in its title, details or tags.
    public static func matchesSearch(_ task: PhoneTask, query: String) -> Bool {
        let words = query.split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return true }
        let text = ([task.title, task.details ?? ""] + (task.tags ?? [])).joined(separator: " ")
        return words.allSatisfy { text.range(of: $0, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
    }

    /// The Mac's columns, left to right.
    public static let boardOrder = ["Backlog", "To do", "Up next", "In progress", "Needs you", "Waiting", "Done", "Dropped"]

    /// The lines in their columns, leaving out empty ones. Done and Dropped
    /// only come with done and dropped tasks switched on, as `lines` has them.
    public static func listBoardColumns(_ lines: [TaskLine]) -> [TaskBoardColumn] {
        var by: [String: [TaskLine]] = [:]
        for line in lines { by[TaskView.heading(line.task, line.status), default: []].append(line) }
        return boardOrder.compactMap { title in by[title].map { TaskBoardColumn(title: title, lines: $0) } }
    }
}

public extension TaskShow {
    /// The switches while a saved view is open: done and dropped tasks, and
    /// agents' ones, show in a view that asks for them, whatever the switch
    /// says, so a view never comes up empty by a switch (as on the Mac).
    func applying(_ view: SavedTaskView?) -> TaskShow {
        guard let view else { return self }
        var out = self
        out.closed = closed || view.showsClosed
        out.agentAdded = agentAdded || view.showsAgentAdded
        return out
    }
}
