import SwiftUI
import ThreadbearKit

/// The List: every task full width under the sort's and group's headings,
/// subtasks folding under their parent. Swipe a row left for Due, Priority
/// and More, right to tick it off (before iOS 26; see `TickSwipe`).
struct TasksListLayout: View {
    let store: TasksStore
    let actions: TaskActions

    var body: some View {
        List {
            ForEach(store.sections) { group in
                Section {
                    ForEach(group.rows) { row in
                        switch row {
                        case let .task(line, depth, open, quiet):
                            TaskListRow(line: line, depth: depth, open: open, store: store, actions: actions)
                                .opacity(quiet ? 0.55 : 1)
                        case let .quiet(parent, count, depth, open):
                            quietLine(parent: parent, count: count, depth: depth, open: open)
                        }
                    }
                } header: {
                    if !group.section.title.isEmpty {
                        HStack(spacing: 6) {
                            Text(group.section.title)
                            Text("\(group.section.lines.count)").foregroundStyle(.tertiary).monospacedDigit()
                        }
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            if store.hiddenClosedCount > 0 {
                Button("\(store.hiddenClosedCount) done or dropped") { store.showClosed = true }
                    .font(.subheadline)
                    .listRowSeparator(.hidden)
                    .accessibilityHint("Shows done and dropped tasks")
            }
        }
        .listStyle(.plain)
        .listSectionSpacing(0)
        .scrollDismissesKeyboard(.interactively)
    }

    private func quietLine(parent: PhoneTask, count: Int, depth: Int, open: Bool) -> some View {
        Button { flip(TaskView.quietKey(parent.id)) } label: {
            HStack(spacing: 8) {
                Image(systemName: open ? "chevron.down" : "chevron.right").font(.caption2)
                Text("\(count) quiet for over two weeks")
            }
            .font(.footnote)
            .foregroundStyle(Color(.secondaryLabel))
        }
        .buttonStyle(.plain)
        .padding(.leading, CGFloat(depth) * 22 + 44)
        .opacity(0.7)
        .accessibilityLabel("\(open ? "Hide" : "Show") \(count) quiet \(count == 1 ? "subtask" : "subtasks") of \(parent.title)")
    }

    private func flip(_ key: String) {
        if store.unfolded.contains(key) { store.unfolded.remove(key) } else { store.unfolded.insert(key) }
    }
}

/// One row of the List.
private struct TaskListRow: View {
    let line: TaskLine
    let depth: Int
    /// Whether its subtasks are unfolded; nil with none.
    let open: Bool?
    let store: TasksStore
    let actions: TaskActions

    var body: some View {
        let t = line.task
        HStack(alignment: .top, spacing: 8) {
            TaskTickButton(task: t, status: line.status, actions: actions)
                .padding(.top, -7)
            Button { actions.open(t) } label: {
                TaskRowLabel(line: line, actions: actions, projectTitle: store.projectTitle, depth: depth)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .tint(.primary)
            if let open {
                Button { flip(t.id) } label: {
                    Image(systemName: open ? "chevron.up" : "chevron.down")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Color(.tertiaryLabel))
                        .frame(width: 32, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.top, -10)
                .accessibilityLabel("\(open ? "Hide" : "Show") subtasks of \(t.title)")
            }
        }
        .padding(.leading, CGFloat(depth) * 22)
        .listRowInsets(EdgeInsets(top: 9, leading: 10, bottom: 9, trailing: 12))
        .alignmentGuide(.listRowSeparatorLeading) { _ in 62 + CGFloat(depth) * 22 }
        .contextMenu { TaskMenuItems(task: t, actions: actions) }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if actions.canEdit {
                Button { actions.showMore(t) } label: { Label("More", systemImage: "ellipsis") }
                    .tint(.gray)
                Button { actions.showPriority(t) } label: { Label("Priority", systemImage: "flag") }
                    .tint(.indigo)
                Button { actions.showDue(t) } label: { Label("Due", systemImage: "calendar") }
                    .tint(.blue)
            } else {
                Button { actions.showMore(t) } label: { Label("More", systemImage: "ellipsis") }
                    .tint(.gray)
            }
        }
        .modifier(TickSwipe(task: t, actions: actions))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(t.title)
        .accessibilityValue(TaskQuietLine.spoken(line, today: actions.today, projectTitle: store.projectTitle, finished: actions.finished(line.task)))
        .accessibilityHint("Opens the task")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { actions.open(t) }
        .accessibilityAction(named: t.isClosed ? "Reopen" : "Mark done") { actions.tick(t) }
        .accessibilityActions {
            if let open {
                Button(open ? "Hide subtasks" : "Show subtasks") { flip(t.id) }
            }
            if actions.canEdit {
                Button("Due") { actions.showDue(t) }
                Button("Priority") { actions.showPriority(t) }
            }
            Button("More") { actions.showMore(t) }
        }
    }

    private func flip(_ key: String) {
        if store.unfolded.contains(key) { store.unfolded.remove(key) } else { store.unfolded.insert(key) }
    }
}

/// Swipe right to tick off. From iOS 26 the system pops the page on a swipe
/// right anywhere on it (PageSwipe.swift), which a row's leading swipe would
/// fight, so there it's left out: the circle ticks a task off anyway.
private struct TickSwipe: ViewModifier {
    let task: PhoneTask
    let actions: TaskActions

    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            content
        } else {
            content.swipeActions(edge: .leading, allowsFullSwipe: true) {
                Button { actions.tick(task) } label: {
                    Label(task.isClosed ? "Reopen" : "Done", systemImage: task.isClosed ? "arrow.uturn.backward" : "checkmark")
                }
                .tint(task.isClosed ? .gray : .green)
            }
        }
    }
}
