import Foundation

// The phone Tasks page's Month: which days the grid shows and which tasks
// sit on each day, as desktop/core/src/task_calendar.rs and the Mac's
// calendar (desktop/gpui/src/task_workspace/calendar.rs) have them.

/// A day's dot under its number, strongest first.
public enum TaskDot: Int, Comparable, Sendable {
    /// Open and due before today.
    case late
    case urgent
    /// Due today.
    case today
    case other

    public static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
}

/// Everything the Month draws for one month.
public struct TaskMonthLayout: Sendable {
    /// The first of the month shown.
    public var month: TaskDay
    /// Monday-first weeks, with the neighbouring months' days at the ends.
    public var weeks: [[TaskDay]]
    /// Every dated task by its local day, subtasks too.
    public var days: [TaskDay: [TaskLine]]
    /// The list's open rows due before the grid's first day, on the current month only.
    public var overdueFromBefore: [TaskLine]
    /// The list's rows with no due date (or one that doesn't read as a date).
    public var undated: [TaskLine]

    /// Up to three dots for a day.
    public func listDots(on day: TaskDay, today: TaskDay) -> [TaskDot] {
        Array((days[day] ?? []).map { TaskMonth.getDot($0, on: day, today: today) }.sorted().prefix(3))
    }

    /// `from` and every later day in the grid with tasks, each with its rows.
    public func listAgenda(from day: TaskDay) -> [(day: TaskDay, lines: [TaskLine])] {
        let last = weeks.last?.last ?? day
        var out: [(day: TaskDay, lines: [TaskLine])] = [(day, days[day] ?? [])]
        for d in days.keys.sorted() where d > day && d <= last { out.append((d, days[d] ?? [])) }
        return out
    }
}

public enum TaskMonth {
    public static func getMonthStart(_ day: TaskDay) -> TaskDay {
        TaskDay(year: day.year, month: day.month, day: 1)
    }

    /// The first of the month `count` months on (back when negative).
    public static func getShiftedMonth(_ month: TaskDay, by count: Int) -> TaskDay {
        getMonthStart(getMonthStart(month).addingMonths(count))
    }

    /// From the Monday on or before the 1st to the Sunday on or after the
    /// last day: four to six rows.
    public static func listWeeks(_ month: TaskDay) -> [[TaskDay]] {
        let first = getMonthStart(month)
        let last = getShiftedMonth(first, by: 1).addingDays(-1)
        var day = first.addingDays(-first.weekdayFromMonday)
        var out: [[TaskDay]] = []
        while day <= last {
            out.append((0..<7).map { day.addingDays($0) })
            day = day.addingDays(7)
        }
        return out
    }

    /// The lines by their local due day (each day's in the order they came),
    /// and the ones with no due date that can be read.
    public static func groupLinesByDay(_ lines: [TaskLine], timeZone: TimeZone = .current) -> (days: [TaskDay: [TaskLine]], undated: [TaskLine]) {
        var days: [TaskDay: [TaskLine]] = [:]
        var undated: [TaskLine] = []
        for line in lines {
            if let day = TaskDates.findDueDay(line.task.due, timeZone: timeZone) {
                days[day, default: []].append(line)
            } else {
                undated.append(line)
            }
        }
        return (days, undated)
    }

    public static func getDot(_ line: TaskLine, on day: TaskDay, today: TaskDay) -> TaskDot {
        if line.task.isClosed { return .other }
        if day < today { return .late }
        if line.task.priority == "urgent" { return .urgent }
        return day == today ? .today : .other
    }

    /// `every`: the rows with subtasks as rows of their own, so a subtask due
    /// Friday is on Friday. `lines`: the list's own rows, folded as the list
    /// folds them, for the two buttons under the grid.
    public static func getLayout(month: TaskDay, every: [TaskLine], lines: [TaskLine], today: TaskDay,
                                 timeZone: TimeZone = .current) -> TaskMonthLayout {
        let first = getMonthStart(month)
        let weeks = listWeeks(first)
        let start = weeks.first?.first ?? first
        let (days, _) = groupLinesByDay(every, timeZone: timeZone)
        let (dated, undated) = groupLinesByDay(lines, timeZone: timeZone)
        var earlier: [TaskLine] = []
        if first == getMonthStart(today) {
            for d in dated.keys.sorted() where d < start {
                earlier += (dated[d] ?? []).filter { !$0.task.isClosed }
            }
        }
        return TaskMonthLayout(month: first, weeks: weeks, days: days, overdueFromBefore: earlier, undated: undated)
    }
}
