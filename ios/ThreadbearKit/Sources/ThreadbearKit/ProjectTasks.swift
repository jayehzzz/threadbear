import Foundation

/// A project's task or open question, as `phone:projectTasks` gives it (API 124;
/// docs/protocol/projects.md, "Tasks"). Grouped as the Mac's project page
/// groups them (desktop/core/src/project_tasks.rs).
public struct PhoneTask: Codable, Sendable, Hashable, Identifiable {
    public enum Kind: String, Codable, Sendable { case task, question }
    public enum State: String, Codable, Sendable { case todo, doing, waiting, done, dropped }
    public struct Owner: Codable, Sendable, Hashable {
        /// "you", "agent" or "person".
        public var kind: String
        public var name: String?
        public init(kind: String, name: String? = nil) {
            self.kind = kind
            self.name = name
        }
    }

    public var id: String
    public var number: Int
    public var projectId: String
    public var type: Kind
    public var title: String
    public var state: State
    public var owner: Owner?
    public var parentId: String?
    public var threadIds: [String]
    public var order: Double
    public var rev: Int
    public var closedAt: String?

    public init(id: String, number: Int, projectId: String, type: Kind = .task, title: String, state: State = .todo,
                owner: Owner? = nil, parentId: String? = nil, threadIds: [String] = [], order: Double? = nil, rev: Int = 1, closedAt: String? = nil) {
        self.id = id
        self.number = number
        self.projectId = projectId
        self.type = type
        self.title = title
        self.state = state
        self.owner = owner
        self.parentId = parentId
        self.threadIds = threadIds
        self.order = order ?? Double(number)
        self.rev = rev
        self.closedAt = closedAt
    }

    public var isClosed: Bool { state == .done || state == .dropped }

    /// The tag on the row's right: who it's on.
    public var ownerLabel: String? {
        switch owner?.kind {
        case "you": "You"
        case "agent": "Agent"
        case "person": owner?.name
        default: nil
        }
    }
}

/// Where a task goes on the sheet, in this order.
public enum TaskStatus: Int, Comparable, Sendable, CaseIterable {
    case needsYou, doing, waiting, todo, done, dropped

    public var heading: String {
        switch self {
        case .needsYou: "Needs you"
        case .doing: "Doing"
        case .waiting: "Waiting"
        case .todo: "To do"
        case .done: "Done"
        case .dropped: "Dropped"
        }
    }

    /// Folded until tapped, as on the Mac.
    public var folded: Bool { self == .todo || self == .done || self == .dropped }

    public static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
}

/// What a task's thread is doing, for its status.
public enum TaskThreadLive: Sendable { case needsYou, running }

public struct TaskRow: Identifiable, Sendable, Hashable {
    public var task: PhoneTask
    public var depth: Int
    public var status: TaskStatus
    public var id: String { task.id }
}

public enum ProjectTasks {
    public static func status(_ t: PhoneTask, thread: (String) -> TaskThreadLive?) -> TaskStatus {
        switch t.state {
        case .done: return .done
        case .dropped: return .dropped
        default: break
        }
        let lives = t.threadIds.compactMap(thread)
        if t.type == .question || t.owner?.kind == "you" || lives.contains(.needsYou) { return .needsYou }
        if t.state == .doing || lives.contains(.running) { return .doing }
        if t.state == .waiting { return .waiting }
        return .todo
    }

    /// Top-level tasks by status, each followed by its subtasks (indented by
    /// depth), groups in status order.
    public static func grouped(_ tasks: [PhoneTask], thread: (String) -> TaskThreadLive? = { _ in nil }) -> [(TaskStatus, [TaskRow])] {
        var statuses: [String: TaskStatus] = [:]
        for t in tasks { statuses[t.id] = status(t, thread: thread) }
        var children: [String: [PhoneTask]] = [:]
        var tops: [PhoneTask] = []
        for t in tasks {
            if let p = t.parentId, statuses[p] != nil, p != t.id { children[p, default: []].append(t) } else { tops.append(t) }
        }
        let byOrder: (PhoneTask, PhoneTask) -> Bool = { $0.order != $1.order ? $0.order < $1.order : $0.number < $1.number }
        tops.sort(by: byOrder)
        for k in children.keys { children[k]?.sort(by: byOrder) }
        var groups: [(TaskStatus, [TaskRow])] = []
        for top in tops {
            let s = statuses[top.id]!
            let at = groups.firstIndex { $0.0 == s } ?? { groups.append((s, [])); return groups.count - 1 }()
            var stack = [(top, 0)]
            var seen = 0
            while let (t, depth) = stack.popLast() {
                seen += 1
                if seen > tasks.count { break }
                groups[at].1.append(TaskRow(task: t, depth: depth, status: statuses[t.id]!))
                for k in (children[t.id] ?? []).reversed() { stack.append((k, depth + 1)) }
            }
        }
        return groups.sorted { $0.0 < $1.0 }
    }

    /// How many need Mike: the count on a project's row.
    public static func needsYouCount(_ tasks: [PhoneTask], thread: (String) -> TaskThreadLive? = { _ in nil }) -> Int {
        tasks.filter { status($0, thread: thread) == .needsYou }.count
    }
}

/// The part of `phone:project` the project sheet shows.
public struct PhoneProjectDetail: Decodable, Sendable, Hashable {
    public var state: String
    public init(state: String) { self.state = state }
}
