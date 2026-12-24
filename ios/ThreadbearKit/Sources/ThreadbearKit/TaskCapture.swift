import Foundation

// The phone's New task box, as the Mac's (desktop/core/src/task_capture.rs,
// desktop/gpui/src/task_capture.rs): one box for everything said, and a chip
// for each field. A chip left alone is on automatic: the runner's model fills
// it in from the words after the save (`phone:createTask`'s `autoFields`,
// backend API 153; docs/protocol/projects.md, "Tasks").

/// A field the runner can fill in (`autoFields`), in the Mac's chip order.
public enum TaskAutoField: String, CaseIterable, Sendable, Codable {
    case title, list, priority, projects, tags, due, kind
}

/// A chip: on automatic, or set by hand (to nothing, for "No priority").
public enum TaskChoice<Value: Equatable & Sendable>: Equatable, Sendable {
    case auto
    case chosen(Value?)

    public var isAuto: Bool { self == .auto }
    /// What was picked, nil while automatic or picked as none.
    public var value: Value? {
        if case let .chosen(v) = self { return v }
        return nil
    }
}

/// What the chips say.
public struct TaskPicks: Equatable, Sendable {
    public var list: TaskChoice<String> = .auto
    public var priority: TaskChoice<String> = .auto
    public var projects: TaskChoice<[String]> = .auto
    public var tags: TaskChoice<[String]> = .auto
    /// YYYY-MM-DD.
    public var due: TaskChoice<String> = .auto
    public var kind: TaskChoice<String> = .auto
    public init() {}

    /// The status the list picked stands for; To do on a list of the user's own.
    public var status: TaskStatus? { list.value.map { TaskStatus(list: $0) ?? .todo } }
    /// The list picked, when it isn't a status.
    public var ownList: String? { list.value.flatMap { TaskStatus(list: $0) == nil ? $0 : nil } }

    func isAuto(_ field: TaskAutoField) -> Bool {
        switch field {
        case .title: false
        case .list: list.isAuto
        case .priority: priority.isAuto
        case .projects: projects.isAuto
        case .tags: tags.isAuto
        case .due: due.isAuto
        case .kind: kind.isAuto
        }
    }
}

/// What Save sends (`phone:createTask`).
public struct NewTask: Equatable, Sendable {
    public var title: String
    public var details: String?
    public var projectIds: [String]
    public var tags: [String]
    public var list: String?
    public var priority: String?
    public var due: String?
    public var kind: String?
    public var autoFields: [TaskAutoField]
    public var threadId: String?
}

/// What the box saves for what was typed into it.
public struct CapturedTask: Equatable, Sendable {
    public var title: String
    /// All of the typed text, when the title isn't all of it.
    public var details: String?
    /// The runner gives it a better title in the background.
    public var autoTitle: Bool
}

public enum TaskCapture {
    public static let priorities = ["urgent", "high", "medium", "low"]
    public static let kinds = ["feature", "bug", "chore"]
    /// The statuses a new task can start in. Saved as its list, and one with
    /// no list goes in the Backlog, so plain To do isn't one.
    public static let statuses: [TaskStatus] = [.upNext, .backlog]
    public static let lists = ["Ideas"]

    /// Typed text this short (in UTF-16 units, as the runner counts a title)
    /// and on one line is the task's title as it stands.
    public static let keepAsTitle = 60

    /// Short text is the title. Anything longer (a dictated paragraph) saves
    /// at once with a rough title from its first words and all of it as
    /// details, so nobody waits on a model and nothing is turned down for its
    /// length.
    public static func captured(_ text: String) -> CapturedTask {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.contains("\n"), text.utf16.count <= keepAsTitle {
            return CapturedTask(title: text, details: nil, autoTitle: false)
        }
        return CapturedTask(title: roughTitle(text), details: text, autoTitle: true)
    }

    /// The task Save sends: the typed text, what the chips were set to, and
    /// every field left on automatic for the runner to fill in.
    public static func newTask(_ text: String, picks: TaskPicks, threadId: String? = nil) -> NewTask {
        let task = captured(text)
        var auto = TaskAutoField.allCases.filter { $0 != .title && picks.isAuto($0) }
        if task.autoTitle { auto.insert(.title, at: 0) }
        return NewTask(title: task.title, details: task.details,
                       projectIds: picks.projects.value ?? [], tags: picks.tags.value ?? [],
                       list: picks.list.value, priority: picks.priority.value,
                       due: picks.due.value, kind: picks.kind.value,
                       autoFields: auto, threadId: threadId)
    }

    /// How dictated tasks start, which a title can do without.
    static let openings = ["i need to ", "i want to ", "i have to ", "i've got to ", "i gotta ", "i should ",
                           "we need to ", "we want to ", "we have to ", "we should ", "need to ",
                           "remember to ", "don't forget to ", "can you ", "could you ", "please "]
    /// Where the reason starts, after what's to be done.
    static let reasons = [" so that ", " so we ", " so i ", " so it ", " so they ", " because ", ", so "]

    /// The first sentence of the first line, without its opening or its
    /// reason, cut at a word to fit `keepAsTitle`.
    static func roughTitle(_ text: String) -> String {
        let line = text.split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first { !$0.isEmpty } ?? ""
        var end = line.endIndex
        for p in [". ", "! ", "? "] {
            guard let r = line.range(of: p) else { continue }
            // A question keeps its mark.
            let at = p.hasPrefix("?") ? line.index(after: r.lowerBound) : r.lowerBound
            if at < end { end = at }
        }
        var title = Substring(line[..<end])
        while let opening = openings.first(where: { title.lowercased().hasPrefix($0) }) {
            title = title.dropFirst(opening.count)
        }
        let lower = title.lowercased()
        let cut = reasons.compactMap { p -> Int? in
            guard let r = lower.range(of: p) else { return nil }
            let at = lower.distance(from: lower.startIndex, to: r.lowerBound)
            return at >= 12 ? at : nil
        }.min()
        if let cut { title = title.prefix(cut) }
        var out = clipAtWord(String(title), max: keepAsTitle)
        if out.isEmpty { out = clipAtWord(line, max: keepAsTitle) }
        guard let first = out.first else { return "" }
        return first.uppercased() + out.dropFirst()
    }

    /// At most `max` UTF-16 units, cut back to the last space when one is
    /// past halfway, without trailing punctuation.
    static func clipAtWord(_ text: String, max: Int) -> String {
        func tidy(_ s: Substring) -> String {
            var s = s
            while let last = s.last, last.isWhitespace || ".,;:-".contains(last) { s = s.dropLast() }
            return String(s)
        }
        guard text.utf16.count > max else { return tidy(Substring(text)) }
        var units = 0
        var cut = text.endIndex
        for i in text.indices {
            units += text[i].utf16.count
            if units > max { cut = i; break }
        }
        let head = text[..<cut]
        if let space = head.lastIndex(where: \.isWhitespace),
           head.distance(from: head.startIndex, to: space) > head.count / 2 {
            return tidy(head[..<space])
        }
        return tidy(head)
    }

    /// A due date picked on the phone, as the runner keeps it.
    public static func dueString(_ date: Date, calendar: Calendar = .current) -> String {
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }
}
