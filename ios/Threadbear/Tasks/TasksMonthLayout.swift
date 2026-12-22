import SwiftUI
import ThreadbearKit

/// The Month: a Monday-first grid with a dot for each task due (late red,
/// urgent orange, today's blue, the rest grey), the Mac's two buttons for
/// tasks due before the month and with no date, then the chosen day's tasks
/// and the days after that have some. Hold a task and drag it onto a day to
/// move it there (TasksMonthDrag.swift). A plain scroll view, not a List, so
/// the drag has nothing to fight; the rows have no swipes.
struct TasksMonthLayout: View {
    let store: TasksStore
    let actions: TaskActions

    var body: some View {
        ScrollView {
            if let layout = store.monthLayout {
                VStack(alignment: .leading, spacing: 0) {
                    header(layout)
                    grid(layout)
                    pills(layout)
                    if let panel = store.monthPanel {
                        panelList(panel, layout)
                    } else {
                        agenda(layout)
                    }
                }
                .padding(.bottom, 24)
            }
        }
    }

    // MARK: The grid

    private func header(_ layout: TaskMonthLayout) -> some View {
        HStack(spacing: 4) {
            Text(layout.month.monthTitle)
                .font(.title2.bold())
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            Button { store.showMonth(by: -1) } label: {
                Image(systemName: "chevron.left").frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .accessibilityLabel("Previous month")
            Button { store.showMonth(by: 1) } label: {
                Image(systemName: "chevron.right").frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .accessibilityLabel("Next month")
            Button("Today") { store.showToday() }
                .padding(.leading, 4)
                .accessibilityHint("Shows this month and today's tasks")
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
    }

    private func grid(_ layout: TaskMonthLayout) -> some View {
        VStack(spacing: 2) {
            HStack(spacing: 0) {
                ForEach(Array(["M", "T", "W", "T", "F", "S", "S"].enumerated()), id: \.offset) { i, letter in
                    Text(letter)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity)
                        .accessibilityLabel(TaskDay.weekdayNames[i])
                }
            }
            .padding(.bottom, 4)
            .accessibilityHidden(true)
            ForEach(layout.weeks, id: \.first) { week in
                HStack(spacing: 0) {
                    ForEach(week, id: \.self) { day in
                        MonthDayCell(day: day, layout: layout, store: store, actions: actions)
                    }
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.top, 6)
    }

    private func pills(_ layout: TaskMonthLayout) -> some View {
        HStack(spacing: 8) {
            if !layout.overdueFromBefore.isEmpty {
                MonthPill(text: "\(layout.overdueFromBefore.count) overdue from before", late: true,
                          on: store.monthPanel == .overdueFromBefore) {
                    store.monthPanel = store.monthPanel == .overdueFromBefore ? nil : .overdueFromBefore
                }
                .accessibilityHint(store.monthPanel == .overdueFromBefore ? "Back to the days" : "Lists the tasks overdue from before this month")
            }
            UndatedPill(count: layout.undated.count, store: store, actions: actions)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    // MARK: Under the grid

    private func agenda(_ layout: TaskMonthLayout) -> some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(layout.listAgenda(from: store.selectedDay), id: \.day) { day, lines in
                dayHeading(day, count: lines.count)
                if lines.isEmpty {
                    Text("Nothing due")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                }
                ForEach(lines, id: \.task.id) { MonthTaskRow(line: $0, store: store, actions: actions, showsDue: false) }
            }
        }
    }

    private func panelList(_ panel: MonthPanel, _ layout: TaskMonthLayout) -> some View {
        let lines = panel == .undated ? layout.undated : layout.overdueFromBefore
        return LazyVStack(alignment: .leading, spacing: 0) {
            heading(panel == .undated ? "No due date" : "Overdue from before", count: lines.count, tint: panel == .undated ? .secondary : .red)
            if lines.isEmpty {
                Text("None").font(.subheadline).foregroundStyle(.secondary).padding(.horizontal, 16)
            }
            ForEach(lines, id: \.task.id) { MonthTaskRow(line: $0, store: store, actions: actions) }
        }
    }

    private func dayHeading(_ day: TaskDay, count: Int) -> some View {
        let isToday = day == store.today
        return heading(isToday ? "Today, \(day.mediumTitle)" : day.mediumTitle, count: count, tint: isToday ? .accentColor : .secondary)
    }

    private func heading(_ title: String, count: Int, tint: Color) -> some View {
        HStack {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(tint)
            Spacer()
            if count > 0 { Text("\(count)").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary).monospacedDigit() }
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 4)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A day in the grid: at least 44 points each way, today ringed, the chosen
/// day filled, up to three dots, and lit up while a task's dragged over it.
private struct MonthDayCell: View {
    let day: TaskDay
    let layout: TaskMonthLayout
    let store: TasksStore
    let actions: TaskActions
    @State private var targeted = false

    var body: some View {
        let inMonth = day.month == layout.month.month
        let isToday = day == store.today
        let selected = day == store.selectedDay && store.monthPanel == nil
        let dots = layout.listDots(on: day, today: store.today)
        let count = layout.days[day]?.count ?? 0
        Button {
            store.selectedDay = day
            store.monthPanel = nil
        } label: {
            VStack(spacing: 4) {
                Text("\(day.day)")
                    .font(.body.weight(isToday || selected ? .semibold : .regular))
                    .monospacedDigit()
                    .foregroundStyle(selected ? AnyShapeStyle(Color(.systemBackground)) : inMonth ? AnyShapeStyle(.primary) : AnyShapeStyle(.tertiary))
                    .frame(width: 36, height: 36)
                    .background {
                        if selected {
                            Circle().fill(Color.primary)
                        } else if isToday {
                            Circle().stroke(Color.accentColor, lineWidth: 2)
                        }
                    }
                HStack(spacing: 3) {
                    ForEach(Array(dots.enumerated()), id: \.offset) { _, dot in
                        Circle().fill(Self.tint(dot)).frame(width: 5, height: 5)
                    }
                }
                .frame(height: 5)
            }
            .frame(maxWidth: .infinity, minHeight: 52)
            .background {
                if targeted {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(Color.accentColor.opacity(0.22))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.accentColor, lineWidth: 2))
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .modifier(DueDropTarget(due: day.text, enabled: actions.canEdit, store: store, actions: actions, targeted: $targeted))
        .accessibilityLabel("\(isToday ? "Today, " : "")\(day.mediumTitle)")
        .accessibilityValue(count == 0 ? "" : "\(count) \(count == 1 ? "task" : "tasks")")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    static func tint(_ dot: TaskDot) -> Color {
        switch dot {
        case .late: .red
        case .urgent: .orange
        case .today: .accentColor
        case .other: .gray
        }
    }
}

/// "N overdue from before": red, toggling its tasks in place of the days.
private struct MonthPill: View {
    let text: String
    let late: Bool
    let on: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(text)
                .font(.subheadline)
                .foregroundStyle(late ? Color.red : .primary)
                .padding(.horizontal, 14)
                .frame(minHeight: 36)
                .background((late ? Color.red : Color.secondary).opacity(on ? 0.32 : 0.16), in: Capsule())
                .overlay { if on { Capsule().stroke(late ? Color.red : Color.secondary, lineWidth: 1) } }
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// "N with no due date": lists them, and takes a task dropped on it off its day.
private struct UndatedPill: View {
    let count: Int
    let store: TasksStore
    let actions: TaskActions
    @State private var targeted = false

    var body: some View {
        let on = store.monthPanel == .undated
        MonthPill(text: count > 0 ? "\(count) with no due date" : "No due date", late: false, on: on || targeted) {
            store.monthPanel = on ? nil : .undated
        }
        .scaleEffect(targeted ? 1.06 : 1)
        .animation(.snappy(duration: 0.15), value: targeted)
        .modifier(DueDropTarget(due: nil, enabled: actions.canEdit, store: store, actions: actions, targeted: $targeted))
        .accessibilityHint(on ? "Back to the days" : "Lists the tasks with no due date")
    }
}

/// A task under the grid: tap to open, hold for its menu, hold and move to
/// drag it onto a day.
private struct MonthTaskRow: View {
    let line: TaskLine
    let store: TasksStore
    let actions: TaskActions
    var showsDue = true

    var body: some View {
        let t = line.task
        HStack(alignment: .top, spacing: 8) {
            TaskTickButton(task: t, status: line.status, actions: actions)
                .padding(.top, -7)
            TaskRowLabel(line: line, actions: actions, projectTitle: store.projectTitle, showsDue: showsDue)
        }
        .padding(.leading, 10)
        .padding(.trailing, 16)
        .padding(.vertical, 9)
        .contentShape(Rectangle())
        .onTapGesture { actions.open(t) }
        .contextMenu { TaskMenuItems(task: t, actions: actions) }
        .modifier(TaskDragSource(task: t, enabled: actions.canEdit))
        .overlay(alignment: .bottom) {
            Divider().padding(.leading, 62)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(t.title)
        .accessibilityValue(TaskQuietLine.spoken(line, today: actions.today, projectTitle: store.projectTitle, finished: actions.finished(line.task)))
        .accessibilityHint("Opens the task")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { actions.open(t) }
        .accessibilityAction(named: t.isClosed ? "Reopen" : "Mark done") { actions.tick(t) }
        .accessibilityAction(named: "Change due date") { actions.showDue(t) }
        .accessibilityAction(named: "More") { actions.showMore(t) }
    }
}
