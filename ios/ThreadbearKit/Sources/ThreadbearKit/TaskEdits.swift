import Foundation

// Changing a task from the phone (`phone:updateTask`, backend API 155;
// docs/protocol/projects.md, "Tasks"): one or more fields at once, from the
// rev the phone showed. The Tasks page applies them to its own copy at once
// (`PhoneTask.applyingEdits`) and puts it back if the server says no.

/// One change to a task. A nil clears the field.
public enum TaskEdit: Equatable, Sendable {
    case state(PhoneTask.State)
    /// "Up next", "Backlog" and the like; nil is plain To do.
    case list(String?)
    /// "urgent", "high", "medium" or "low".
    case priority(String?)
    /// YYYY-MM-DD.
    case due(String?)
    case projects([String])
    case tags([String])
    case title(String)
    case details(String?)

    /// Ticking off or opening again: all a backend older than
    /// `BackendCompatibility.taskEditAPIVersion` can do (`phone:setTaskState`).
    public var isTick: Bool {
        if case let .state(s) = self { return s == .done || s == .todo }
        return false
    }
}

/// Where the Status menu can move a task. "Up next" and "Backlog" are To do
/// tasks on that list, as on the Mac.
public enum TaskStatusPick: String, CaseIterable, Sendable {
    case upNext, todo, backlog, inProgress, waiting, dropped

    public var title: String {
        switch self {
        case .upNext: "Up next"
        case .todo: "To do"
        case .backlog: "Backlog"
        case .inProgress: "In progress"
        case .waiting: "Waiting"
        case .dropped: "Dropped"
        }
    }

    public var edits: [TaskEdit] {
        switch self {
        case .upNext: [.state(.todo), .list("Up next")]
        case .todo: [.state(.todo), .list(nil)]
        case .backlog: [.state(.todo), .list("Backlog")]
        case .inProgress: [.state(.doing)]
        case .waiting: [.state(.waiting)]
        case .dropped: [.state(.dropped)]
        }
    }

    /// Whether the task is there now (by its own state and list, not its thread).
    public func isCurrent(for task: PhoneTask) -> Bool {
        switch self {
        case .upNext: task.state == .todo && task.list == "Up next"
        case .todo: task.state == .todo && task.list != "Up next" && task.list != "Backlog"
        case .backlog: task.state == .todo && task.list == "Backlog"
        case .inProgress: task.state == .doing
        case .waiting: task.state == .waiting
        case .dropped: task.state == .dropped
        }
    }
}

extension PhoneTask {
    /// The task as it will be once the edits land, for showing at once.
    public func applyingEdits(_ edits: [TaskEdit], at now: Date = .now) -> PhoneTask {
        var t = self
        for edit in edits {
            switch edit {
            case let .state(s):
                if s != t.state { t.closedAt = s == .done || s == .dropped ? ISODate.string(now) : nil }
                t.state = s
            case let .list(l): t.list = l
            case let .priority(p): t.priority = p
            case let .due(d): t.due = d
            // Only the memberships: `projectId` is where its subtasks hang.
            case let .projects(ids): t.projectIds = ids
            case let .tags(tags): t.tags = tags.isEmpty ? nil : tags
            case let .title(title): t.title = title
            case let .details(d): t.details = d
            }
        }
        return t
    }
}

public enum TaskEdits {
    /// `phone:updateTask`'s `patch`: each field once, the last edit to it
    /// winning, and null for a cleared one.
    public static func getPatch(_ edits: [TaskEdit]) -> [String: JSONValue] {
        func text(_ s: String?) -> JSONValue { s.map { .string($0) } ?? .null }
        var patch: [String: JSONValue] = [:]
        for edit in edits {
            switch edit {
            case let .state(s): patch["state"] = .string(s.rawValue)
            case let .list(l): patch["list"] = text(l)
            case let .priority(p): patch["priority"] = text(p)
            case let .due(d): patch["due"] = text(d)
            case let .projects(ids): patch["projectIds"] = .array(ids.map { .string($0) })
            case let .tags(tags): patch["tags"] = .array(tags.map { .string($0) })
            case let .title(t): patch["title"] = .string(t)
            case let .details(d): patch["details"] = text(d)
            }
        }
        return patch
    }

    /// Ticking it off, or opening a closed one again as To do.
    public static func listTickEdits(_ task: PhoneTask) -> [TaskEdit] {
        [.state(task.isClosed ? .todo : .done)]
    }
}
