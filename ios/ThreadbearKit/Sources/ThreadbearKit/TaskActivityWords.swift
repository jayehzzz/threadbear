import Foundation

/// A task's activity read as sentences on a timeline, as the Mac's drawer
/// (desktop/core/src/task_activity.rs): who did it (the model, for an agent),
/// what they did with a verb, and a change and the comment the same turn left
/// joined into one row. The runner writes a change as short parts joined by
/// " · " (runner/src/task-activity.ts, listTaskChanges); this reads them back,
/// so entries written before the model was recorded read the same way.
/// shared/cases/task-activity-*.json are the cases every app runs.
public enum TaskActivityWords {
    /// What a phrase's highlighted value is, for its colour.
    public enum Tone: Equatable, Sendable {
        /// A task state: todo, doing, waiting, done or dropped.
        case status(String)
        /// low, medium, high or urgent.
        case priority(String)
        case date
        case plain

        /// As the shared cases spell it: "status:waiting", "date".
        public var key: String {
            switch self {
            case .status(let s): "status:\(s)"
            case .priority(let p): "priority:\(p)"
            case .date: "date"
            case .plain: "plain"
            }
        }
    }

    /// One change in words: "moved this to" [Waiting] "from To do".
    public struct Phrase: Equatable, Sendable {
        public var verb: String
        public var value: String?
        public var tone: Tone?
        public var rest: String?

        static func said(_ verb: String) -> Phrase { Phrase(verb: verb) }

        static func with(_ verb: String, _ value: String, _ tone: Tone, from was: String? = nil) -> Phrase {
            Phrase(verb: verb, value: value, tone: tone, rest: was.map { "from \($0)" })
        }

        /// The whole phrase as plain text, for VoiceOver.
        public var text: String { [verb, value, rest].compactMap { $0 }.joined(separator: " ") }
    }

    static let states: [String: String] = [
        "To do": "todo", "In progress": "doing", "Waiting": "waiting", "Done": "done", "Dropped": "dropped",
    ]
    static let priorities = ["low", "medium", "high", "urgent"]
    static let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

    static func capital(_ word: String) -> String {
        guard let first = word.first else { return word }
        return first.uppercased() + word.dropFirst()
    }

    /// "2026-12-21" as "21 Dec"; anything else as it is.
    public static func shortDate(_ date: String) -> String {
        let parts = date.split(separator: "-", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3 else { return date }
        let m = String(parts[1])
        let d = String(parts[2].prefix(2))
        guard !m.isEmpty, m.allSatisfy(\.isASCII), m.allSatisfy(\.isNumber), let month = Int(m), (1...12).contains(month),
              !d.isEmpty, d.allSatisfy(\.isASCII), d.allSatisfy(\.isNumber), let day = Int(d)
        else { return date }
        return "\(day) \(months[month - 1])"
    }

    /// A field change, "priority medium → high", in words.
    static func fieldChange(_ field: String, was: String, now: String) -> Phrase {
        func none(_ v: String) -> Bool { v == "none" }
        switch field {
        case "priority":
            guard let b = priorities.firstIndex(of: now) else { return .said("cleared the priority") }
            guard let a = priorities.firstIndex(of: was) else { return .with("set priority to", capital(now), .priority(now)) }
            return .with(b > a ? "raised priority to" : "lowered priority to", capital(now), .priority(now), from: capital(was))
        case "due":
            if none(now) { return .said("cleared the due date") }
            if none(was) { return .with("set the due date to", shortDate(now), .date) }
            return .with("moved the due date to", shortDate(now), .date, from: shortDate(was))
        case "list":
            if none(now) { return .said("took this off \(was)") }
            if none(was) { return .with("put this in", now, .plain) }
            return .with("moved this to", now, .plain, from: was)
        default:
            if none(now) { return .said("cleared the \(field)") }
            if none(was) { return .with("set the \(field) to", now, .plain) }
            return .with("changed the \(field) to", now, .plain, from: was)
        }
    }

    /// One part of a change's body in words. Anything it doesn't know keeps
    /// the runner's own wording.
    static func phrase(_ part: String) -> Phrase {
        if part.hasPrefix("Created ") { return .said("created this") }
        if part.hasPrefix("Renamed “"), let range = part.range(of: "” to “") {
            var name = String(part[range.upperBound...])
            while name.hasSuffix("”") { name.removeLast() }
            return .said("renamed this to “\(name)”")
        }
        switch part {
        case "Linked thread": return .said("linked a thread")
        case "Unlinked thread": return .said("unlinked a thread")
        case "Changed description": return .said("edited the description")
        case "Changed order": return .said("reordered this")
        case "Changed parent": return .said("moved this under another task")
        // The librarian's, when told to in its box on the task.
        case "Asked by you": return .said("as you asked")
        default: break
        }
        if part.hasPrefix("Changed ") { return .said("changed the \(part.dropFirst("Changed ".count))") }
        if part.hasPrefix("Owner "), let range = part.range(of: " → ", range: part.index(part.startIndex, offsetBy: 6)..<part.endIndex) {
            let was = String(part[part.index(part.startIndex, offsetBy: 6)..<range.lowerBound])
            let now = String(part[range.upperBound...])
            if now == "unassigned" { return .said("unassigned this") }
            return .with("gave this to", now == "agent" ? "an agent" : now, .plain, from: was)
        }
        if let range = part.range(of: " → ") {
            let was = String(part[..<range.lowerBound])
            let now = String(part[range.upperBound...])
            if states[was] != nil, let to = states[now] { return .with("moved this to", now, .status(to), from: was) }
            if let space = was.firstIndex(of: " ") {
                let field = String(was[..<space])
                if ["priority", "list", "due", "kind", "type"].contains(field) {
                    return fieldChange(field, was: String(was[was.index(after: space)...]), now: now)
                }
            }
        }
        guard let first = part.first else { return .said(part) }
        return .said(first.lowercased() + part.dropFirst())
    }

    /// A change's body as phrases, in the order the runner wrote them.
    public static func phrases(_ body: String) -> [Phrase] {
        body.components(separatedBy: " · ")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .map(phrase)
    }

    /// Who made an entry: "You", "Librarian", the model for an agent that
    /// recorded one ("Opus 5.5"), its provider's name, or "Agent" for
    /// entries from before the model was recorded.
    public static func actor(by: String, provider: String?, model: String?) -> String {
        switch by {
        case "you": return "You"
        case "librarian": return "Librarian"
        default: break
        }
        if let model, !model.isEmpty { return ModelPicker.modelTitle(model) }
        switch provider ?? "" {
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "antigravity": return "Gemini"
        case "grok": return "Grok"
        case "opencode": return "OpenCode"
        case "cursor": return "Cursor"
        default: return "Agent"
        }
    }

    /// One row on the timeline: a change, a comment, or a change and the
    /// comment written with it (one tasks.update, so the same time, author
    /// and thread).
    public struct Turn: Identifiable, Sendable {
        public var change: PhoneTaskActivity?
        public var comment: PhoneTaskActivity?
        /// Its first item, which always exists.
        public var head: PhoneTaskActivity { (change ?? comment)! }
        public var id: String { head.id }
    }

    /// The items, oldest first, as rows in the same order.
    public static func turns(_ items: [PhoneTaskActivity]) -> [Turn] {
        var out: [Turn] = []
        var i = 0
        while i < items.count {
            let item = items[i]
            if item.kind == "comment" {
                out.append(Turn(change: nil, comment: item))
                i += 1
                continue
            }
            let next = i + 1 < items.count ? items[i + 1] : nil
            if let next, next.kind == "comment", next.by == item.by, next.createdAt == item.createdAt, next.threadId == item.threadId {
                out.append(Turn(change: item, comment: next))
                i += 2
            } else {
                out.append(Turn(change: item, comment: nil))
                i += 1
            }
        }
        return out
    }

    /// The SF Symbol for a change on the rail: what it touched first, or nil
    /// for a status move (drawn as its status).
    public static func changeSymbol(kind: String, body: String) -> String? {
        if kind == "created" { return "plus" }
        let first = body.components(separatedBy: " · ").first ?? ""
        if let range = first.range(of: " → "), states[String(first[..<range.lowerBound])] != nil,
           states[String(first[range.upperBound...])] != nil { return nil }
        switch first.split(separator: " ", maxSplits: 1).first.map(String.init) ?? first {
        case "priority": return "flag"
        case "due": return "calendar"
        case "Linked", "Unlinked": return "link"
        case "Changed" where first == "Changed tags": return "tag"
        default: return "pencil"
        }
    }
}
