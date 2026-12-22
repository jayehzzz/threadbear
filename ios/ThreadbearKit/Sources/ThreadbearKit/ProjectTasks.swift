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
        if lives.contains(.needsYou) { return .needsYou }
        // A question or task on Mike whose thread is running is in progress
        // until the thread stops, as on the Mac.
        if t.type == .question || t.owner?.kind == "you" { return lives.contains(.running) ? .doing : .needsYou }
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
        details(text, why: nil)
    }

    /// With the agent's reason for the row (`nextNotes`): the reason alone
    /// when the title holds the whole row, else the whole row, a blank line
    /// and the reason, so nothing the title cut is lost. No reason: the row.
    public static func details(_ text: String, why: String?) -> String {
        let row = AskAnswer.linkWords(text).trimmingCharacters(in: .whitespacesAndNewlines)
        let why = AskAnswer.linkWords(why ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let joined = why.isEmpty ? row : title(text) == clean(text) ? why : row + "\n\n" + why
        return String(joined.prefix(detailsMax))
    }

    private static func clean(_ text: String) -> String {
        var t = AskAnswer.linkWords(text).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if t.hasSuffix(".") { t.removeLast() }
        return t
    }
}
