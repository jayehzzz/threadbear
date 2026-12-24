import SwiftUI
import ThreadbearKit

// Tasks in the Inbox: the open tasks of the saved views ticked for it on the
// Mac, over its threads (ThreadbearKit's InboxTasks has the rules). The
// circle marks one done, a tap opens it, and holding it has its menu.

/// What a row opens: the task, or its Due sheet.
@Observable @MainActor
final class InboxTaskSheets {
    var open: TasksPage.OpenTask?
    var due: PhoneTask?
}

/// Keeps the Inbox's store fed, and shows what its rows open.
struct InboxTasksHost: ViewModifier {
    @Environment(AppModel.self) private var model
    let store: TasksStore
    @Bindable var sheets: InboxTaskSheets

    /// Nobody's tasks are read until a view is ticked.
    private var runner: PhoneRunner? {
        (model.taskViews ?? []).contains(where: \.showsInInbox) ? model.tasksRunner : nil
    }
    private var threads: Set<String>? { runner == nil ? nil : Set(model.sections.inbox.map(\.threadId)) }

    func body(content: Content) -> some View {
        content
            .modifier(TasksFeed(store: store, runner: runner))
            .onChange(of: threads, initial: true) { _, threads in store.inboxThreads = threads }
            .overlay(alignment: .bottom) { TaskEditNote(store: store).padding(.bottom, 12) }
            .sheet(item: $sheets.open) { open in
                TaskDetailSheet(store: store, actions: .inbox(store: store, sheets: sheets, model: model), shownId: open.id)
            }
            .sheet(item: $sheets.due) { task in
                TaskDueSheet(task: task, today: store.today) { store.change(task, [.due($0)], backend: model.backend) }
            }
    }
}

extension TaskActions {
    /// The Inbox's: its rows have no Priority or More of their own, as the
    /// menu has both.
    static func inbox(store: TasksStore, sheets: InboxTaskSheets, model: AppModel) -> TaskActions {
        let backend = model.backend
        return TaskActions(
            canEdit: model.canEditTasks, today: store.today,
            open: { sheets.open = .init(id: $0.id) },
            tick: { store.tick($0, backend: backend) },
            change: { store.change($0, $1, backend: backend) },
            showDue: { sheets.due = $0 },
            showPriority: { _ in },
            showMore: { _ in },
            finished: { store.isAgentFinished($0) },
            notFinished: { store.notFinished($0, backend: backend) }
        )
    }
}

struct InboxTaskRows: View {
    @Environment(AppModel.self) private var model
    let store: TasksStore
    let sheets: InboxTaskSheets
    @Binding var all: Bool

    var body: some View {
        let tasks = store.inboxTasks
        let (shown, more) = InboxTasks.countShown(tasks.count, all: all)
        let actions = TaskActions.inbox(store: store, sheets: sheets, model: model)
        // Keyed apart from the threads, which share the list.
        ForEach(tasks.prefix(shown).map { (key: "task:\($0.task.id)", pair: $0) }, id: \.key) { row in
            InboxTaskRow(task: row.pair.task, status: row.pair.status, store: store, actions: actions)
        }
        if more > 0 || InboxTasks.countShown(tasks.count, all: false).more > 0 {
            Button { withAnimation(.snappy(duration: 0.25)) { all.toggle() } } label: {
                HStack(spacing: 10) {
                    Image(systemName: "ellipsis").frame(width: InboxTaskRow.tile)
                    Text(more > 0 ? "Show \(more) more tasks" : "Show fewer tasks")
                    Spacer(minLength: 0)
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .frame(minHeight: 32)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .listRowInsets(ThreadRow.insets)
            .listRowSeparator(.hidden)
        }
    }
}

private struct InboxTaskRow: View {
    let task: PhoneTask
    let status: TaskStatus
    let store: TasksStore
    let actions: TaskActions

    /// A thread's tile (ProjectTiles), so the titles line up.
    static let tile: CGFloat = 34

    var body: some View {
        let due = TaskDates.findDueDay(task.due).map { TaskDates.getDueLabel($0, today: actions.today) }
        let projects = TaskView.memberships(task).map(store.projectTitle)
        let place = "#\(task.number) · \(projects.isEmpty ? "No project" : projects.joined(separator: ", "))"
        HStack(spacing: 10) {
            TaskTickButton(task: task, status: status, actions: actions)
                // A tile leaves 4 beside it for a second project's edge.
                .offset(x: -2)
                .frame(width: Self.tile, height: Self.tile)
            Button { actions.open(task) } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(task.title)
                        .font(.body)
                        .foregroundStyle(task.isClosed ? .secondary : .primary)
                        .strikethrough(task.state == .done)
                        .lineLimit(1)
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(place).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                        Spacer(minLength: 6)
                        if let due {
                            Text(due.text).font(.footnote).monospacedDigit().foregroundStyle(TaskQuietLine.tint(due.tone, closed: task.isClosed))
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .listRowInsets(ThreadRow.insets)
        .listRowSeparator(.hidden)
        .contextMenu { TaskMenuItems(task: task, actions: actions) }
        .swipeActions(edge: .trailing) {
            Button { actions.tick(task) } label: { Label("Done", systemImage: "checkmark") }
                .tint(.green)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(task.title)
        .accessibilityValue(["Task \(place)", due.map { $0.tone == .late ? "overdue, \($0.text)" : "due \($0.text)" }].compactMap { $0 }.joined(separator: ", "))
        .accessibilityHint("Opens the task")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { actions.open(task) }
        .accessibilityAction(named: "Mark done") { actions.tick(task) }
    }
}
