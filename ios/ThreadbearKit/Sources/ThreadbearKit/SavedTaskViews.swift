import Foundation

// The Tasks page's saved views (docs/protocol/task-workspace.md, "Saved
// views (desktop)"): a name and a filter, matched with no model. The Mac's
// desktop/core/src/task_views.rs is the reference, and every case in
// shared/cases/task-views.json runs through this copy and the website's
// (web/src/task-views.ts).
//
// The filter joins its entries with "and" (`{ "all": [...] }`) or "or"
// (`{ "any": [...] }`; a non-empty `any` wins over `all` beside it), and an
// entry is a clause or a group of clauses joined either way. What this
// version can't read is kept as it came, so saving a list loses nothing, and
// is ignored when matching: an entry that is neither a clause nor a group, a
// clause with a field or op it doesn't know (a date op with anything but its
// days too), a group with no clause it knows, and a clause or group inside a
// group. A value it doesn't know matches nothing.

/// One saved view. (`TaskView` is the list's own logic.)
public struct SavedTaskView: Codable, Sendable, Hashable {
    public var id: String
    public var name: String
    /// The sentence it was made from.
    public var prompt: String?
    /// "pressing": what the Tasks badge counts, and `filter` is unused. Any
    /// other value matches nothing.
    public var builtin: String?
    /// `filter.all`'s entries as they came: clauses, groups or something
    /// newer. Not the filter when `any` (in `filterExtra`) is a non-empty
    /// list: `entries` is.
    public var filter: [JSONValue]
    /// The rest of `filter` (an "or" filter's `any` too), kept.
    public var filterExtra: [String: JSONValue]
    /// Whether `filter.all` came as a list. An "or" filter comes with no
    /// `all`, and is written back that way.
    var hadAll: Bool
    /// A sort or grouping this version doesn't know is left out, as on the Mac.
    public var sort: TaskSort?
    public var group: TaskGroup?
    /// Keys this version doesn't know (`layout`, ...), kept.
    public var extra: [String: JSONValue]

    static let pressing = "pressing"
    private static let known: Set<String> = ["id", "name", "prompt", "builtin", "filter", "sort", "group"]

    /// Nil when it can't be read, as the Mac's serde would refuse it.
    init?(json: JSONValue) {
        guard case let .object(o) = json, let id = o["id"]?.string, let name = o["name"]?.string else { return nil }
        guard Self.isOptionalText(o["prompt"]), Self.isOptionalText(o["builtin"]) else { return nil }
        var filterExtra: [String: JSONValue] = [:]
        var all: [JSONValue] = []
        var hadAll = false
        switch o["filter"] {
        case nil: break
        case let .object(f)?:
            switch f["all"] {
            case nil: break
            case let .array(entries)?:
                all = entries
                hadAll = true
            default:
                // A non-empty `any` is the filter whatever `all` holds, and that `all` is kept as it came.
                guard case let .array(any)? = f["any"], !any.isEmpty else { return nil }
            }
            filterExtra = hadAll ? f.filter { $0.key != "all" } : f
        default: return nil
        }
        self.id = id
        self.name = name
        prompt = o["prompt"]?.string
        builtin = o["builtin"]?.string
        filter = all
        self.filterExtra = filterExtra
        self.hadAll = hadAll
        sort = o["sort"]?.string.flatMap(TaskSort.init(rawValue:))
        group = o["group"]?.string.flatMap(TaskGroup.init(rawValue:))
        extra = o.filter { !Self.known.contains($0.key) }
    }

    /// Absent, null or text.
    private static func isOptionalText(_ v: JSONValue?) -> Bool {
        switch v {
        case nil, .null?, .string?: true
        default: false
        }
    }

    var json: JSONValue {
        var o = extra
        o["id"] = .string(id)
        o["name"] = .string(name)
        if let prompt { o["prompt"] = .string(prompt) }
        if let builtin { o["builtin"] = .string(builtin) }
        var f = filterExtra
        if hadAll || f["any"] == nil { f["all"] = .array(filter) }
        o["filter"] = .object(f)
        if let sort { o["sort"] = .string(sort.rawValue) }
        if let group { o["group"] = .string(group.rawValue) }
        return .object(o)
    }

    public init(from decoder: Decoder) throws {
        let json = try JSONValue(from: decoder)
        guard let view = Self(json: json) else {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Not a saved view"))
        }
        self = view
    }

    public func encode(to encoder: Encoder) throws {
        try json.encode(to: encoder)
    }

    /// The saved list: a view that can't be read is left out, not the whole list.
    public static func listViews(_ json: JSONValue) -> [SavedTaskView] {
        guard case let .array(items) = json else { return [] }
        return items.compactMap(Self.init(json:))
    }

    /// The filter's entries and how they join: a non-empty `any` list
    /// whatever `all` holds, else `all`.
    var entries: (join: ViewJoin, entries: [JSONValue]) {
        if case let .array(any)? = filterExtra["any"], !any.isEmpty { return (.any, any) }
        return (.all, filter)
    }

    /// Whether a task shows in it: the entries it can read joined the
    /// filter's way, a group's clauses joined the group's. A filter with
    /// nothing it can read shows every task, whichever way it joins.
    /// `timeZone` at `now` turns times into days.
    public func matches(_ task: PhoneTask, status: TaskStatus, needsYou: Bool, now: Date, timeZone: TimeZone = .current) -> Bool {
        if let builtin {
            return builtin == Self.pressing && TaskFilters.isPressing(task, today: TaskDay(date: now, timeZone: timeZone), timeZone: timeZone)
        }
        let clock = ViewClock(now: now, timeZone: timeZone)
        let holds = { (c: ViewClause) in c.holds(task, status, needsYou, clock) }
        let (join, entries) = entries
        // Each entry it can read: a clause, or a group with a clause it knows.
        let known = entries.compactMap { entry -> Bool? in
            if let clause = ViewClause(json: entry) { return holds(clause) }
            guard let group = ViewClause.readGroup(entry), !group.clauses.isEmpty else { return nil }
            return group.join == .any ? group.clauses.contains(where: holds) : group.clauses.allSatisfy(holds)
        }
        if known.isEmpty { return true }
        return join == .any ? known.contains(true) : !known.contains(false)
    }

    /// Done and dropped tasks show in a view that asks for them by status.
    public var showsClosed: Bool { asks(for: .status, ["done", "dropped"]) }

    /// Tasks an agent or the librarian added show in a view that asks for them.
    public var showsAgentAdded: Bool { asks(for: .addedBy, ["agent", "librarian"]) }

    private func asks(for field: ViewClause.Field, _ words: [String]) -> Bool {
        let clauses = entries.entries.flatMap { entry in ViewClause(json: entry).map { [$0] } ?? ViewClause.readGroup(entry)?.clauses ?? [] }
        return clauses.contains { c in
            c.field == field && !c.isNot && c.values.contains { v in words.contains { ViewDays.same(v, $0) } }
        }
    }
}

/// How a filter or a group joins: "and" (`all`, every entry holds) or "or" (`any`, one is enough).
enum ViewJoin { case all, any }

/// One condition of a filter, read from its JSON.
struct ViewClause {
    enum Field: String {
        case status, list, priority, due, project, tag, kind, owner, addedBy, threads, title, added, changed
    }

    /// The ops only `due` takes, on days that stay put.
    enum DateOp: String {
        case on, before, after, onOrBefore, onOrAfter, between
    }

    var field: Field
    var isNot: Bool
    var values: [String]
    /// The due days (day numbers) a date op holds for; nil for is and isNot.
    var days: ClosedRange<Int64>?

    init?(json: JSONValue) {
        guard case let .object(o) = json, let field = o["field"]?.string.flatMap(Field.init(rawValue:)),
              let op = o["op"]?.string, case let .array(raw)? = o["values"] else { return nil }
        var values: [String] = []
        for v in raw {
            guard let s = v.string else { return nil }
            values.append(s)
        }
        if op != "is", op != "isNot" {
            guard field == .due, let days = DateOp(rawValue: op).flatMap({ Self.findDays($0, values) }) else { return nil }
            self.days = days
        }
        self.field = field
        isNot = op == "isNot"
        self.values = values
    }

    /// The days a date op holds for: from one real day written YYYY-MM-DD and
    /// nothing else, or for `between` two, in either order. Nil otherwise.
    private static func findDays(_ op: DateOp, _ values: [String]) -> ClosedRange<Int64>? {
        let days = values.compactMap { ViewDays.findPlainDay(Array($0.utf8)) }
        guard days.count == values.count, days.count == (op == .between ? 2 : 1), let first = days.min(), let last = days.max() else { return nil }
        switch op {
        case .on, .between: return first...last
        case .before: return Int64.min...(first - 1)
        case .onOrBefore: return Int64.min...first
        case .after: return (first + 1)...Int64.max
        case .onOrAfter: return first...Int64.max
        }
    }

    /// A group's clauses, ignored ones (and groups inside it) left out, and
    /// how they join, read as a filter is; nil when the entry isn't a group.
    /// A clause comes first, as on the Mac.
    static func readGroup(_ json: JSONValue) -> (join: ViewJoin, clauses: [ViewClause])? {
        guard ViewClause(json: json) == nil else { return nil }
        if case let .array(any)? = json["any"], !any.isEmpty { return (.any, any.compactMap(ViewClause.init(json:))) }
        if case let .array(all)? = json["all"] { return (.all, all.compactMap(ViewClause.init(json:))) }
        return nil
    }

    func holds(_ t: PhoneTask, _ status: TaskStatus, _ needsYou: Bool, _ clock: ViewClock) -> Bool {
        if let days {
            let due = t.due?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return ViewDays.findDueDay(due, clock).map(days.contains) ?? false
        }
        let any = values.contains { matches($0, t, status, needsYou, clock) }
        return isNot ? !any : any
    }

    /// Whether the task matches one value.
    private func matches(_ value: String, _ t: PhoneTask, _ status: TaskStatus, _ needsYou: Bool, _ clock: ViewClock) -> Bool {
        let same = { (want: String) in ViewDays.same(value, want) }
        let today = clock.today
        switch field {
        case .status:
            // Not a status, but written as one since before it was split off.
            if same("needsYou") { return needsYou }
            // The whole group, as it was before Backlog and Up next were statuses.
            if same("todo") { return status.group == .toDo }
            return same(status == .todo ? "plainTodo" : status.rawValue)
        case .list:
            let list = t.list?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return list.isEmpty ? same("none") : list.lowercased() == value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        case .priority:
            return same(t.priority ?? "none")
        case .due:
            let text = t.due?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if text.isEmpty { return same("none") }
            guard let day = ViewDays.findDueDay(text, clock) else { return false }
            let monday = today - ViewDays.weekdayFromMonday(today)
            if same("overdue") { return day < today }
            if same("today") { return day == today }
            if same("tomorrow") { return day == today + 1 }
            if same("thisWeek") { return day >= monday && day <= monday + 6 }
            if same("next7Days") { return day >= today && day <= today + 6 }
            if same("thisMonth") { return ViewDays.yearMonth(day) == ViewDays.yearMonth(today) }
            return same("any")
        case .project:
            let ids = TaskView.memberships(t)
            return same("none") ? ids.isEmpty : ids.contains(value)
        case .tag:
            let tags = t.tags ?? []
            if same("none") { return tags.isEmpty }
            let want = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return tags.contains { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == want }
        case .kind:
            return same(t.kind ?? "none")
        case .owner:
            guard let kind = t.owner?.kind else { return same("none") }
            return (kind == "you" || kind == "agent") && same(kind)
        case .addedBy:
            let by = t.by ?? "you"
            return ["you", "agent", "librarian"].contains { same($0) && ViewDays.same(by, $0) }
        case .threads:
            if same("any") { return !t.threadIds.isEmpty }
            return same("none") && t.threadIds.isEmpty
        case .title:
            return value.isEmpty || t.title.lowercased().contains(value.lowercased())
        case .added, .changed:
            let ms = field == .added ? ViewDays.addedMs(t) : ViewDays.changedMs(t)
            let back: Int64? = same("today") ? 0 : same("last7Days") ? 6 : same("last30Days") ? 29 : nil
            guard ms > 0, let back else { return false }
            return clock.day(ofMs: ms) >= today - back
        }
    }
}

/// Now, and this place's offset from UTC then, as the Mac's Clock: days are
/// counted from 1970-01-01.
struct ViewClock {
    var offsetMs: Int64
    var today: Int64

    init(now: Date, timeZone: TimeZone) {
        let offsetMs = Int64(timeZone.secondsFromGMT(for: now)) * 1000
        self.offsetMs = offsetMs
        today = ViewDays.floorDiv(Int64((now.timeIntervalSince1970 * 1000).rounded(.down)) + offsetMs, ViewDays.dayMs)
    }

    func day(ofMs ms: Int64) -> Int64 {
        ViewDays.floorDiv(ms + offsetMs, ViewDays.dayMs)
    }
}

/// Calendar days as numbers, and times read as the Mac reads them.
enum ViewDays {
    static let dayMs: Int64 = 86_400_000

    static func same(_ a: String, _ b: String) -> Bool { a.lowercased() == b.lowercased() }

    static func floorDiv(_ a: Int64, _ b: Int64) -> Int64 {
        let q = a / b
        return (a % b != 0 && (a < 0) != (b < 0)) ? q - 1 : q
    }

    /// Days from 1970-01-01 (Howard Hinnant's days_from_civil, as the Mac's
    /// parse_ms): a month or day past its end rolls over.
    static func dayNumber(_ y: Int64, _ m: Int64, _ d: Int64) -> Int64 {
        let y2 = m <= 2 ? y - 1 : y
        let era = floorDiv(y2, 400)
        let yoe = y2 - era * 400
        let doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        return era * 146_097 + doe - 719_468
    }

    /// The year and month of a day number (civil_from_days).
    static func yearMonth(_ day: Int64) -> Int64 {
        let z = day + 719_468
        let era = floorDiv(z, 146_097)
        let doe = z - era * 146_097
        let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        let mp = (5 * doy + 2) / 153
        let m = mp < 10 ? mp + 3 : mp - 9
        return (yoe + era * 400 + (m <= 2 ? 1 : 0)) * 12 + m
    }

    /// 0 for Monday up to 6 for Sunday (1970-01-01 was a Thursday).
    static func weekdayFromMonday(_ day: Int64) -> Int64 {
        ((day + 3) % 7 + 7) % 7
    }

    private static func digits(_ b: [UInt8], _ range: Range<Int>) -> Int64? {
        guard range.upperBound <= b.count else { return nil }
        var n: Int64 = 0
        for i in range {
            guard (48...57).contains(b[i]) else { return nil }
            n = n * 10 + Int64(b[i] - 48)
        }
        return n
    }

    private static func isLeap(_ y: Int64) -> Bool { (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 }

    /// "YYYY-MM-DD" as a day number, nil when it isn't a real day.
    static func findPlainDay(_ b: [UInt8]) -> Int64? {
        guard b.count == 10, b[4] == UInt8(ascii: "-"), b[7] == UInt8(ascii: "-"),
              let y = digits(b, 0..<4), let m = digits(b, 5..<7), let d = digits(b, 8..<10), (1...12).contains(m) else { return nil }
        let lengths: [Int64] = [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
        guard (1...lengths[Int(m - 1)]).contains(d) else { return nil }
        return dayNumber(y, m, d)
    }

    /// The day a task is due where the clock is, as the Mac's due_day: a time
    /// with an offset (RFC 3339) is the local day it falls on, anything else
    /// the day its first ten letters say.
    static func findDueDay(_ due: String, _ clock: ViewClock) -> Int64? {
        let b = Array(due.utf8)
        if let ms = findRFC3339Ms(b) { return clock.day(ofMs: ms) }
        return b.count >= 10 ? findPlainDay(Array(b[0..<10])) : nil
    }

    private static func findRFC3339Ms(_ b: [UInt8]) -> Int64? {
        guard b.count >= 20, let day = findPlainDay(Array(b[0..<10])), [UInt8(ascii: "T"), UInt8(ascii: "t"), UInt8(ascii: " ")].contains(b[10]),
              b[13] == UInt8(ascii: ":"), b[16] == UInt8(ascii: ":"),
              let h = digits(b, 11..<13), let mi = digits(b, 14..<16), let s = digits(b, 17..<19), h < 24, mi < 60, s <= 60 else { return nil }
        var i = 19
        var fraction: Int64 = 0
        if b[i] == UInt8(ascii: ".") {
            i += 1
            let start = i
            while i < b.count, (48...57).contains(b[i]) { i += 1 }
            guard i > start else { return nil }
            let kept = Array(b[start..<min(i, start + 3)]) + Array(repeating: UInt8(ascii: "0"), count: max(0, 3 - (i - start)))
            fraction = digits(kept, 0..<3) ?? 0
        }
        var offsetMinutes: Int64 = 0
        guard i < b.count else { return nil }
        if b[i] == UInt8(ascii: "Z") || b[i] == UInt8(ascii: "z") {
            i += 1
        } else if b[i] == UInt8(ascii: "+") || b[i] == UInt8(ascii: "-") {
            guard b.count >= i + 6, b[i + 3] == UInt8(ascii: ":"), let oh = digits(b, i + 1..<i + 3), let om = digits(b, i + 4..<i + 6),
                  oh < 24, om < 60 else { return nil }
            offsetMinutes = (b[i] == UInt8(ascii: "-") ? -1 : 1) * (oh * 60 + om)
            i += 6
        } else {
            return nil
        }
        guard i == b.count else { return nil }
        return day * dayMs + ((h * 60 + mi - offsetMinutes) * 60 + min(s, 59)) * 1000 + fraction
    }

    /// A protocol time ("2026-12-16T01:00:00.123Z") in milliseconds, as the
    /// Mac's parse_ms reads it: the first nineteen letters as UTC, up to
    /// three digits of a fraction, any offset after that not looked at.
    static func findMs(_ iso: String?) -> Int64? {
        guard let iso else { return nil }
        let b = Array(iso.utf8)
        guard let y = digits(b, 0..<4), let mo = digits(b, 5..<7), let d = digits(b, 8..<10),
              let h = digits(b, 11..<13), let mi = digits(b, 14..<16), let s = digits(b, 17..<19) else { return nil }
        var fraction: Int64 = 0
        if b.count > 19, b[19] == UInt8(ascii: ".") {
            var n = 0
            for c in b.dropFirst(20).prefix(3) {
                guard (48...57).contains(c) else { break }
                fraction = fraction * 10 + Int64(c - 48)
                n += 1
            }
            fraction *= ([1000, 100, 10, 1] as [Int64])[n]
        }
        return ((dayNumber(y, mo, d) * 24 + h) * 60 + mi) * 60000 + s * 1000 + fraction
    }

    /// When it was added, or when it last changed if that was never stamped.
    static func addedMs(_ t: PhoneTask) -> Int64 { findMs(t.createdAt) ?? findMs(t.updatedAt) ?? 0 }
    static func changedMs(_ t: PhoneTask) -> Int64 { findMs(t.updatedAt) ?? addedMs(t) }
}
