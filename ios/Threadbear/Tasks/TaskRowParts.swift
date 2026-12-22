import SwiftUI
import ThreadbearKit
import UIKit

/// What a row can do, handed down from the Tasks page so every layout's rows
/// and menus do the same thing.
@MainActor
struct TaskActions {
    let canEdit: Bool
    let today: TaskDay
    let open: (PhoneTask) -> Void
    let tick: (PhoneTask) -> Void
    let change: (PhoneTask, [TaskEdit]) -> Void
    /// The Due sheet, for Pick a day and the swipe.
    let showDue: (PhoneTask) -> Void
    let showPriority: (PhoneTask) -> Void
    let showMore: (PhoneTask) -> Void
    /// An agent says it finished this task of the user's ("Agent finished").
    var finished: (PhoneTask) -> Bool = { _ in false }
    /// The user says it isn't: the status it has, picked again.
    var notFinished: (PhoneTask) -> Void = { _ in }

    /// The same, with the Due sheet shown somewhere else (over the open task).
    func replacingShowDue(_ show: @escaping (PhoneTask) -> Void) -> TaskActions {
        TaskActions(canEdit: canEdit, today: today, open: open, tick: tick, change: change, showDue: show,
                    showPriority: showPriority, showMore: showMore, finished: finished, notFinished: notFinished)
    }

    /// A status picked from a menu: the one it has, on a task an agent
    /// finished, says it isn't; any other moves it.
    func pick(_ task: PhoneTask, _ pick: TaskStatusPick) {
        if pick.isCurrent(for: task), finished(task) { notFinished(task) } else { change(task, pick.edits) }
    }
}

/// "Agent finished" in Done's green with its dot, as the Mac shows it.
enum AgentFinishedWords {
    static var text: Text {
        Text(Image(systemName: "circle.fill")).font(.system(size: 6)).baselineOffset(2) + Text(" Agent finished")
    }
}

/// A task's status as its circle, as the Mac draws it.
struct TaskStatusCircle: View {
    let task: PhoneTask
    let status: TaskStatus

    var body: some View {
        Group {
            if task.state == .done {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
            } else if task.state == .dropped {
                Image(systemName: "xmark.circle").foregroundStyle(.secondary)
            } else if task.type == .question || status == .needsYou {
                Image(systemName: "questionmark.circle").foregroundStyle(Look.needsYou)
            } else if status == .doing {
                Image(systemName: "circle.lefthalf.filled").foregroundStyle(Color.accentColor)
            } else if status == .waiting {
                Image(systemName: "circle.dashed").foregroundStyle(.yellow)
            } else {
                Image(systemName: "circle").foregroundStyle(.secondary)
            }
        }
        .font(.title2.weight(.light))
        .accessibilityHidden(true)
    }
}

/// The circle as a button: ticks the task off, or opens a closed one again.
struct TaskTickButton: View {
    let task: PhoneTask
    let status: TaskStatus
    let actions: TaskActions

    var body: some View {
        Button { actions.tick(task) } label: {
            TaskStatusCircle(task: task, status: status)
                .frame(width: 30, height: 30)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        // Plain, not borderless: that tints the circle with the accent.
        .buttonStyle(.plain)
        .accessibilityLabel(task.isClosed ? "Open \(task.title) again" : "Tick off \(task.title)")
        .sensoryFeedback(.success, trigger: task.state == .done) { _, done in done }
    }
}

/// The Mac's priority bars: three for high, two medium, one low; urgent is
/// an orange mark.
struct PriorityMark: View {
    let priority: String?

    var body: some View {
        if priority == "urgent" {
            Image(systemName: "exclamationmark.square.fill")
                .font(.caption)
                .foregroundStyle(.orange)
                .accessibilityLabel("Urgent")
        } else if let filled = Self.bars(priority) {
            HStack(alignment: .bottom, spacing: 1.5) {
                ForEach(0..<3, id: \.self) { i in
                    RoundedRectangle(cornerRadius: 1)
                        .fill(i < filled ? Color.secondary : Color.secondary.opacity(0.3))
                        .frame(width: 3, height: CGFloat(5 + i * 3))
                }
            }
            .frame(height: 11)
            .accessibilityElement()
            .accessibilityLabel("\(priority?.capitalized ?? "") priority")
        }
    }

    static func bars(_ p: String?) -> Int? {
        switch p {
        case "high": 3
        case "medium": 2
        case "low": 1
        default: nil
        }
    }
}

/// The small "1/3" of a task's subtasks done.
struct SubtaskCount: View {
    let done: Int
    let total: Int

    var body: some View {
        Text("\(done)/\(total)")
            .font(.caption2.weight(.medium))
            .monospacedDigit()
            .foregroundStyle(.secondary)
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .overlay(RoundedRectangle(cornerRadius: 5).stroke(Color.secondary.opacity(0.45), lineWidth: 1))
            .accessibilityLabel("\(done) of \(total) subtasks done")
    }
}

/// The one quiet line under a title: priority, projects, Needs you or
/// Waiting, the due date and the subtasks done.
struct TaskQuietLine: View {
    let line: TaskLine
    let today: TaskDay
    let projectTitle: (String) -> String
    /// Under its parent, where the project is the parent's.
    var showsProjects = true
    /// Under a day's heading, where the day says it.
    var showsDue = true
    /// An agent says it finished it: said in place of its status word.
    var finished = false

    var body: some View {
        let t = line.task
        let due = TaskDates.findDueDay(t.due).map { TaskDates.getDueLabel($0, today: today) }
        let projects = TaskView.memberships(t).map(projectTitle)
        let word = line.status == .needsYou ? "Needs you" : line.status == .waiting ? "Waiting" : nil
        let parts: [Text] = [
            showsProjects && !projects.isEmpty ? Text(projects.joined(separator: ", ")) : nil,
            finished ? Optional(AgentFinishedWords.text.foregroundStyle(.green))
                : word.map { Text($0).foregroundStyle(line.status == .needsYou ? Look.needsYou : .secondary) },
            due.flatMap { d in showsDue ? d : nil }.map { Text($0.text).foregroundStyle(Self.tint($0.tone, closed: t.isClosed)) },
        ].compactMap { $0 }
        if t.priority != nil || !parts.isEmpty || line.subtasks != nil {
            HStack(spacing: 6) {
                PriorityMark(priority: t.priority)
                if !parts.isEmpty {
                    parts.dropFirst().reduce(parts[0]) { $0 + Text("  ·  ").foregroundStyle(.tertiary) + $1 }
                        .lineLimit(1)
                }
                if let sub = line.subtasks { SubtaskCount(done: sub.done, total: sub.total) }
            }
            .font(.subheadline)
            .foregroundStyle(.secondary)
        }
    }

    static func tint(_ tone: DueTone, closed: Bool) -> Color {
        guard !closed else { return .secondary }
        switch tone {
        case .late: return .red
        case .today: return .accentColor
        case .upcoming: return .secondary
        }
    }

    /// What VoiceOver reads for the line.
    static func spoken(_ line: TaskLine, today: TaskDay, projectTitle: (String) -> String, finished: Bool = false) -> String {
        let t = line.task
        var parts: [String] = []
        if let p = t.priority { parts.append("\(p) priority") }
        parts += TaskView.memberships(t).map(projectTitle)
        parts.append(TaskView.heading(t, line.status))
        if finished { parts.append("an agent says it's finished") }
        if let day = TaskDates.findDueDay(t.due) {
            let label = TaskDates.getDueLabel(day, today: today)
            parts.append(label.text == "Yesterday" ? "due yesterday" : label.tone == .late ? label.text : "due \(label.text)")
        }
        if let s = line.subtasks { parts.append("\(s.done) of \(s.total) subtasks done") }
        return parts.joined(separator: ", ")
    }
}

/// A task's title and quiet line beside its circle: the List's and Month's
/// rows, full width, with nothing on the right.
struct TaskRowLabel: View {
    let line: TaskLine
    let actions: TaskActions
    let projectTitle: (String) -> String
    var depth = 0
    var showsDue = true

    var body: some View {
        let t = line.task
        VStack(alignment: .leading, spacing: 3) {
            Text(t.title)
                .font(.body)
                .foregroundStyle(t.isClosed ? .secondary : .primary)
                .strikethrough(t.state == .done)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
            TaskQuietLine(line: line, today: actions.today, projectTitle: projectTitle, showsProjects: depth == 0, showsDue: showsDue,
                          finished: actions.finished(t))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The menu a row shows when held, the Mac's right-click menu less what the
/// phone can't do yet.
struct TaskMenuItems: View {
    let task: PhoneTask
    let actions: TaskActions

    var body: some View {
        Button("Open", systemImage: "arrow.up.right.square") { actions.open(task) }
        Button(task.isClosed ? "Reopen" : "Mark done", systemImage: task.isClosed ? "arrow.uturn.backward.circle" : "checkmark.circle") {
            actions.tick(task)
        }
        if actions.canEdit {
            Menu("Status", systemImage: "circle.dashed") {
                ForEach(TaskStatusPick.allCases, id: \.self) { pick in
                    Button { actions.pick(task, pick) } label: {
                        if pick.isCurrent(for: task) { Label(pick.title, systemImage: "checkmark") } else { Text(pick.title) }
                    }
                }
            }
            Menu("Priority", systemImage: "flag") { TaskPriorityItems(task: task, actions: actions) }
            Menu("Due", systemImage: "calendar") { TaskDueItems(task: task, actions: actions) }
        }
        Button("Copy title", systemImage: "doc.on.doc") { UIPasteboard.general.string = task.title }
        if !actions.canEdit {
            Text("Update Threadbear on your Mac to change status, priority and due dates here.")
        }
    }
}

struct TaskPriorityItems: View {
    let task: PhoneTask
    let actions: TaskActions

    static let picks: [(String, String?)] = [("Urgent", "urgent"), ("High", "high"), ("Medium", "medium"), ("Low", "low"), ("No priority", nil)]

    var body: some View {
        ForEach(Self.picks, id: \.0) { title, value in
            Button { actions.change(task, [.priority(value)]) } label: {
                if task.priority == value { Label(title, systemImage: "checkmark") } else { Text(title) }
            }
        }
    }
}

struct TaskDueItems: View {
    let task: PhoneTask
    let actions: TaskActions

    var body: some View {
        ForEach(TaskDates.listDuePicks(today: actions.today), id: \.title) { pick in
            Button { actions.change(task, [.due(pick.day.text)]) } label: {
                Text("\(pick.title)  \(pick.day.shortTitle)")
            }
        }
        Button("Pick a day…", systemImage: "calendar") { actions.showDue(task) }
        if task.due != nil {
            Button("No due date", systemImage: "calendar.badge.minus", role: .destructive) { actions.change(task, [.due(nil)]) }
        }
    }
}
