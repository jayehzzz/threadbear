import Foundation

// Due dates on the phone's Tasks page: the day a task is due where the
// phone is (as runner/src/task-badge.ts and desktop/core/src/task_badge.rs
// read them), the words on a row, and the Due sheet's quick picks.

/// A calendar day with no time or place, as a due date is kept ("2026-12-21").
public struct TaskDay: Hashable, Comparable, Sendable, CustomStringConvertible {
    public var year: Int
    public var month: Int
    public var day: Int

    public init(year: Int, month: Int, day: Int) {
        self.year = year
        self.month = month
        self.day = day
    }

    /// "YYYY-MM-DD" exactly, nil for anything else.
    public init?(text: String) {
        let parts = text.split(separator: "-", omittingEmptySubsequences: false)
        guard text.count == 10, parts.count == 3, parts[0].count == 4, parts[1].count == 2, parts[2].count == 2,
              let y = Int(parts[0]), let m = Int(parts[1]), let d = Int(parts[2]), (1...12).contains(m), (1...31).contains(d) else { return nil }
        self.init(year: y, month: m, day: d)
    }

    /// The day `date` falls on in `timeZone`.
    public init(date: Date, timeZone: TimeZone = .current) {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let c = cal.dateComponents([.year, .month, .day], from: date)
        self.init(year: c.year ?? 1970, month: c.month ?? 1, day: c.day ?? 1)
    }

    /// As the runner keeps a due date.
    public var text: String { String(format: "%04d-%02d-%02d", year, month, day) }
    public var description: String { text }

    public static func < (a: Self, b: Self) -> Bool {
        (a.year, a.month, a.day) < (b.year, b.month, b.day)
    }

    /// Day arithmetic in UTC, so no clock change gets in the way.
    private static let utc: Calendar = {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "UTC")!
        return cal
    }()

    /// Midnight UTC on this day: only for arithmetic, never shown.
    private var utcDate: Date {
        Self.utc.date(from: DateComponents(year: year, month: month, day: day)) ?? .distantPast
    }

    /// Midnight starting this day in `timeZone`, for a date picker.
    public func getStartDate(timeZone: TimeZone = .current) -> Date {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        return cal.date(from: DateComponents(year: year, month: month, day: day)) ?? .distantPast
    }

    public func addingDays(_ count: Int) -> TaskDay {
        TaskDay(date: Self.utc.date(byAdding: .day, value: count, to: utcDate) ?? utcDate, timeZone: Self.utc.timeZone)
    }

    public func addingMonths(_ count: Int) -> TaskDay {
        TaskDay(date: Self.utc.date(byAdding: .month, value: count, to: utcDate) ?? utcDate, timeZone: Self.utc.timeZone)
    }

    /// Days from this one to `other`: 1 when `other` is tomorrow.
    public func countDays(to other: TaskDay) -> Int {
        Self.utc.dateComponents([.day], from: utcDate, to: other.utcDate).day ?? 0
    }

    /// 0 for Monday up to 6 for Sunday.
    public var weekdayFromMonday: Int {
        (Self.utc.component(.weekday, from: utcDate) + 5) % 7
    }

    public static let weekdayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    public static let monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    public static let monthLongNames = ["January", "February", "March", "April", "May", "June", "July", "August",
                                        "September", "October", "November", "December"]

    /// "Mon 21".
    public var shortTitle: String { "\(Self.weekdayNames[weekdayFromMonday]) \(day)" }
    /// "Mon 21 Dec".
    public var mediumTitle: String { "\(shortTitle) \(Self.monthNames[month - 1])" }
    /// "December 2026".
    public var monthTitle: String { "\(Self.monthLongNames[month - 1]) \(year)" }
}

/// How a due date reads on a row: red when late, blue today.
public enum DueTone: Sendable, Equatable { case late, today, upcoming }

public struct DueLabel: Equatable, Sendable {
    public var text: String
    public var tone: DueTone
}

/// One of the Due sheet's quick picks.
public struct DuePick: Equatable, Sendable {
    public var title: String
    public var day: TaskDay
}

public enum TaskDates {
    /// The local day a due date falls on: a plain date is that day; a time
    /// (UTC or with an offset) is the day it is in `timeZone`, not its first
    /// ten letters. Nil when it doesn't read as a date.
    public static func findDueDay(_ due: String?, timeZone: TimeZone = .current) -> TaskDay? {
        guard let due = due?.trimmingCharacters(in: .whitespaces), !due.isEmpty else { return nil }
        if let day = TaskDay(text: due) { return day }
        guard let at = ISODate.parse(due) else { return nil }
        return TaskDay(date: at, timeZone: timeZone)
    }

    /// "Yesterday", "2 days late", "Today", "Mon 21" within the week ahead,
    /// else "Thu 24 Dec" (with the year when it isn't this one's).
    public static func getDueLabel(_ day: TaskDay, today: TaskDay) -> DueLabel {
        let ahead = today.countDays(to: day)
        switch ahead {
        case ..<(-1): return DueLabel(text: "\(-ahead) days late", tone: .late)
        case -1: return DueLabel(text: "Yesterday", tone: .late)
        case 0: return DueLabel(text: "Today", tone: .today)
        case 1...6: return DueLabel(text: day.shortTitle, tone: .upcoming)
        default:
            let text = day.year == today.year ? day.mediumTitle : "\(day.mediumTitle) \(day.year)"
            return DueLabel(text: text, tone: .upcoming)
        }
    }

    /// Today, Tomorrow, the coming Monday (left out when that's tomorrow),
    /// and Next week: the Monday after it.
    public static func listDuePicks(today: TaskDay) -> [DuePick] {
        let toMonday = (7 - today.weekdayFromMonday) % 7
        let monday = today.addingDays(toMonday == 0 ? 7 : toMonday)
        var out = [DuePick(title: "Today", day: today), DuePick(title: "Tomorrow", day: today.addingDays(1))]
        if monday != today.addingDays(1) { out.append(DuePick(title: "Monday", day: monday)) }
        out.append(DuePick(title: "Next week", day: monday.addingDays(7)))
        return out
    }
}
