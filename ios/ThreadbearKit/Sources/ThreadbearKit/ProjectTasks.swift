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
    public var projectIds: [String]?
    public var tags: [String]?
    public var list: String?
    public var type: Kind
    public var title: String
    public var state: State
    public var owner: Owner?
    public var parentId: String?
    public var threadIds: [String]
    public var order: Double
    public var rev: Int
    public var closedAt: String?
    /// "urgent", "high", "medium" or "low".
    public var priority: String?
    /// "feature", "bug" or "chore": the work it is, unlike `type`.
    public var kind: String?
    /// An ISO date or time.
    public var due: String?
    /// Who added it: "you", "agent" or "librarian".
    public var by: String?
    public var details: String?
    public var createdAt: String?
    public var updatedAt: String?

    public init(id: String, number: Int, projectId: String, type: Kind = .task, title: String, state: State = .todo,
                owner: Owner? = nil, parentId: String? = nil, threadIds: [String] = [], order: Double? = nil, rev: Int = 1, closedAt: String? = nil,
                priority: String? = nil, due: String? = nil, by: String? = nil, details: String? = nil, createdAt: String? = nil, updatedAt: String? = nil) {
        self.priority = priority
        self.due = due
        self.by = by
        self.details = details
        self.createdAt = createdAt
        self.updatedAt = updatedAt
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

/// How far a task is, as it's shown (docs/protocol/task-workspace.md, "Status,
/// and whether it needs you"). Backlog and Up next are lists on the wire. The
/// raw values are the ones shared/cases names.
public enum TaskStatus: String, CaseIterable, Sendable {
    case upNext, todo, backlog, doing, waiting, done, dropped

    public var title: String {
        switch self {
        case .upNext: "Up next"
        case .todo: "To do"
        case .backlog: "Backlog"
        case .doing: "In progress"
        case .waiting: "Waiting"
        case .done: "Done"
        case .dropped: "Dropped"
        }
    }

    public var group: TaskStatusGroup {
        switch self {
        case .upNext, .todo, .backlog: .toDo
        case .doing, .waiting: .inProgress
        case .done, .dropped: .complete
        }
    }

    public var isClosed: Bool { group == .complete }

    /// What a row says beside its mark: nothing for the status its group is
    /// named after, nor for Done, which is ticked and struck through.
    public var rowTitle: String? {
        switch self {
        case .doing, .todo, .done: nil
        default: title
        }
    }

    /// The status a To do task on this list has, nil on a list of the user's own.
    init?(list: String?) {
        switch list?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "up next": self = .upNext
        case "backlog": self = .backlog
        default: return nil
        }
    }
}

/// The three groups the statuses come in, in the order a menu lists them.
public enum TaskStatusGroup: String, CaseIterable, Sendable {
    case toDo, inProgress, complete

    /// The order a list's headings take: what's under way first.
    public static let listOrder: [TaskStatusGroup] = [.inProgress, .toDo, .complete]

    public var title: String {
        switch self {
        case .toDo: "To do"
        case .inProgress: "In progress"
        case .complete: "Complete"
        }
    }

    public var statuses: [TaskStatus] { TaskStatus.allCases.filter { $0.group == self } }

    /// Folded on the project sheet until tapped.
    public var folded: Bool { self != .inProgress }
}

/// What a task's thread is doing, for its status.
public enum TaskThreadLive: Sendable { case needsYou, running }

public struct TaskRow: Identifiable, Sendable, Hashable {
    public var task: PhoneTask
    public var depth: Int
    public var status: TaskStatus
    public var needsYou: Bool
    public var id: String { task.id }
}

public enum ProjectTasks {
    public static func status(_ t: PhoneTask, thread: (String) -> TaskThreadLive?) -> TaskStatus {
        switch t.state {
        case .done: return .done
        case .dropped: return .dropped
        case .doing: return .doing
        case .waiting, .todo:
            if t.threadIds.contains(where: { thread($0) == .running }) { return .doing }
            return t.state == .waiting ? .waiting : TaskStatus(list: t.list) ?? .todo
        }
    }

    /// Whether it's the user's turn: a thread waits on them, or with none
    /// running, it's a question or a job somebody else left them. One they
    /// wrote themselves, started or put in the Backlog doesn't ask.
    public static func needsYou(_ t: PhoneTask, thread: (String) -> TaskThreadLive?) -> Bool {
        guard !t.isClosed else { return false }
        let lives = t.threadIds.compactMap(thread)
        if lives.contains(.needsYou) { return true }
        if lives.contains(.running) { return false }
        if t.type == .question { return true }
        guard t.owner?.kind == "you", let by = t.by, by != "you" else { return false }
        return [.upNext, .todo, .waiting].contains(status(t, thread: thread))
    }

    /// Top-level tasks by status group, in status order inside it, each
    /// followed by its subtasks (indented by depth).
    public static func grouped(_ tasks: [PhoneTask], thread: (String) -> TaskThreadLive? = { _ in nil }) -> [(TaskStatusGroup, [TaskRow])] {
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
        return TaskStatusGroup.listOrder.compactMap { group in
            var rows: [TaskRow] = []
            for top in group.statuses.flatMap({ s in tops.filter { statuses[$0.id] == s } }) {
                var stack = [(top, 0)]
                var seen = 0
                while let (t, depth) = stack.popLast() {
                    seen += 1
                    if seen > tasks.count { break }
                    rows.append(TaskRow(task: t, depth: depth, status: statuses[t.id]!, needsYou: needsYou(t, thread: thread)))
                    for k in (children[t.id] ?? []).reversed() { stack.append((k, depth + 1)) }
                }
            }
            return rows.isEmpty ? nil : (group, rows)
        }
    }
}

/// The part of `phone:project` the project sheet shows.
public struct PhoneProjectDetail: Decodable, Sendable, Hashable {
    public var state: String
    public init(state: String) { self.state = state }
}

public struct PhoneTaskActivity: Codable, Sendable, Identifiable {
    public var id: String
    public var taskId: String
    public var kind: String
    public var by: String
    public var body: String
    public var createdAt: String
    /// The thread the change came from.
    public var threadId: String?
    /// The agent's provider and model, on an agent's change
    /// (docs/protocol/task-workspace.md); none on older entries.
    public var provider: String?
    public var model: String?
}

public struct PhoneActivityPage: Codable, Sendable {
    public var items: [PhoneTaskActivity]
    public var before: String?
}

/// Save as task on a Done card's follow-up row, as the Mac's: what the form
/// starts with (docs/protocol/task-workspace.md, "Follow-up suggestions").
public enum FollowUpTask {
    /// The server's title limit (runner/src/project-task-limits.ts).
    public static let titleMax = 80
    /// The server's details limit (TASK_TEXT_MAX).
    public static let detailsMax = 2000

    /// The row's words (its links' words, not their Markdown) on one line,
    /// cut at a word to fit a task's title, without a closing full stop or a
    /// comma or dash left hanging. A single word too long is cut short.
    /// Counted in UTF-16, as the server counts.
    public static func title(_ text: String) -> String {
        let line = clean(text)
        guard line.utf16.count > titleMax else { return line }
        var kept = ""
        for word in line.split(separator: " ") {
            let next = kept.isEmpty ? String(word) : kept + " " + word
            if next.utf16.count > titleMax { break }
            kept = next
        }
        if kept.isEmpty {
            // One word longer than a title: as much of it as fits.
            for ch in line where (kept + String(ch)).utf16.count <= titleMax { kept.append(ch) }
        }
        return clean(kept.trimmingCharacters(in: CharacterSet(charactersIn: " ,;:-–—")))
    }

    /// The whole row, as its words, for the task's details.
    public static func details(_ text: String) -> String {
        String(AskAnswer.linkWords(text).trimmingCharacters(in: .whitespacesAndNewlines).prefix(detailsMax))
    }

    private static func clean(_ text: String) -> String {
        var t = AskAnswer.linkWords(text).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if t.hasSuffix(".") { t.removeLast() }
        return t
    }
}
