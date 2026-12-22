import SwiftUI
import ThreadbearKit
import UIKit

// The Tasks page, pushed from the Tasks shortcut in the Inbox's bar (Mike
// picked layout A, 19 Dec 2026): a large title with the open count, the
// Mac's views as chips, the tasks as a List, Board or Month, and a bar at
// the bottom to switch between them beside New. The Mac's Tasks page is the
// model (desktop/gpui/src/task_workspace.rs). Changes go straight to Convex,
// so a sleeping Mac still gets them, and show at once (TasksStore).

struct TasksPage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var store = TasksStore()
    @State private var selection = ""
    @State private var searching = false
    @FocusState private var searchFocused: Bool
    @State private var newTaskShown = false
    @State private var openTaskId: OpenTask?
    @State private var dueTarget: PhoneTask?
    @State private var priorityTarget: PhoneTask?
    @State private var moreTarget: PhoneTask?
    @State private var launched = false

    /// Which task's sheet is open.
    struct OpenTask: Identifiable { var id: String }

    private var runners: [PhoneRunner] { model.runners.filter { $0.taskWorkspace == true } }
    private var runner: PhoneRunner? {
        runners.first { $0.id == selection } ?? runners.first { $0.main == true } ?? runners.first
    }
    private var canEdit: Bool { model.isFake || (model.apiVersion ?? 0) >= BackendCompatibility.taskEditAPIVersion }
    private var canSettle: Bool { model.isFake || (model.apiVersion ?? 0) >= BackendCompatibility.agentFinishedAPIVersion }
    private var agentFinished: [String: String] {
        Dictionary((runner?.agentFinished ?? []).map { ($0.taskId, $0.threadId) }, uniquingKeysWith: { first, _ in first })
    }

    private var actions: TaskActions {
        let store = store
        let backend = model.backend
        return TaskActions(
            canEdit: canEdit, today: store.today,
            open: { openTaskId = OpenTask(id: $0.id) },
            tick: { store.tick($0, backend: backend) },
            change: { store.change($0, $1, backend: backend) },
            showDue: { dueTarget = $0 },
            showPriority: { priorityTarget = $0 },
            showMore: { moreTarget = $0 },
            finished: { store.isAgentFinished($0) },
            notFinished: { store.notFinished($0, backend: backend) }
        )
    }

    // The modifiers are split over three pieces: as one chain the newest Xcode 26
    // gives up type-checking it ("unable to type-check this expression in reasonable time").
    var body: some View {
        following(sheets(page))
    }

    private var page: some View {
        VStack(spacing: 0) {
            header
            if searching {
                InboxSearchField(query: Bindable(store).query, focused: $searchFocused)
                    .onChange(of: searchFocused) { _, focused in
                        if !focused, store.query.isEmpty { withAnimation(.snappy) { searching = false } }
                    }
            }
            TaskChips(store: store)
            notes
            content
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) { Text("").accessibilityHidden(true) }
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    withAnimation(.snappy) { searching = true }
                    searchFocused = true
                } label: { Image(systemName: "magnifyingglass") }
                .accessibilityLabel("Search tasks")
                viewMenu
            }
        }
        .overlay(alignment: .bottom) { editNote }
    }

    private func sheets(_ content: some View) -> some View {
        content
        .sheet(isPresented: $newTaskShown) { NewTaskSheet(runnerId: runner?.id) }
        .sheet(item: $openTaskId) { open in
            TaskDetailSheet(store: store, actions: actions, shownId: open.id)
        }
        .sheet(item: $dueTarget) { task in
            TaskDueSheet(task: task, today: store.today) { store.change(task, [.due($0)], backend: model.backend) }
        }
        .confirmationDialog(priorityTarget?.title ?? "Priority", isPresented: shown($priorityTarget), titleVisibility: .visible,
                            presenting: priorityTarget) { task in
            ForEach(TaskPriorityItems.picks, id: \.0) { title, value in
                Button(task.priority == value ? "\(title) (now)" : title) { store.change(task, [.priority(value)], backend: model.backend) }
            }
        }
        .confirmationDialog(moreTarget?.title ?? "Task", isPresented: shown($moreTarget), titleVisibility: .visible,
                            presenting: moreTarget) { task in
            moreItems(task)
        }
    }

    private func following(_ content: some View) -> some View {
        content
        .task(id: runner?.id) {
            guard let id = runner?.id, let backend = model.backend else { return }
            await store.follow(backend, runnerId: id)
        }
        .onChange(of: threadLive, initial: true) { _, live in store.threadLive = live }
        .onChange(of: projectNames, initial: true) { _, names in store.projects = names }
        .onChange(of: canEdit, initial: true) { _, can in store.canEdit = can }
        .onChange(of: canSettle, initial: true) { _, can in store.canSettle = can }
        .onChange(of: agentFinished, initial: true) { _, finished in store.agentFinished = finished }
        .onChange(of: model.taskViews, initial: true) { _, views in store.savedViews = views }
        .onChange(of: scenePhase) { (_: ScenePhase, phase: ScenePhase) in
            if phase == .active { store.today = TaskDay(date: .now) }
        }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged)) { _ in
            store.today = TaskDay(date: .now)
        }
        .onAppear(perform: applyLaunchArguments)
    }

    // MARK: Top

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("Tasks")
                .font(.largeTitle.bold())
                .accessibilityAddTraits(.isHeader)
            if store.serverTasks != nil {
                Text("\(store.openCount) open")
                    .font(.title3)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            Spacer()
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 6)
        .accessibilityElement(children: .combine)
    }

    /// Sort, group and which tasks show, in one menu, filled while it's off
    /// the defaults; the Mac to read from when more than one has Tasks on.
    private var viewMenu: some View {
        Menu {
            if runners.count > 1, let runner {
                Picker("Mac", selection: Binding(get: { runner.id }, set: { selection = $0 })) {
                    ForEach(runners) { Text($0.name).tag($0.id) }
                }
                .pickerStyle(.menu)
            }
            // A saved view's own sort or grouping holds while it's picked,
            // and only the Mac changes a view.
            Picker("Sort by", selection: Binding(get: { store.shownSort }, set: { store.sort = $0 })) {
                ForEach(TaskSort.allCases, id: \.self) { Label($0.title, systemImage: $0.symbol).tag($0) }
            }
            .pickerStyle(.menu)
            .disabled(store.activeView?.sort != nil)
            Picker("Group by", selection: Binding(get: { store.shownGroup }, set: { store.group = $0 })) {
                ForEach(TaskGroup.allCases, id: \.self) { Label($0.title, systemImage: $0.symbol).tag($0) }
            }
            .pickerStyle(.menu)
            .disabled(store.activeView?.group != nil)
            Section("Show") {
                Toggle("Done and dropped", isOn: Bindable(store).showClosed)
                Toggle("Subtasks as their own rows", isOn: Bindable(store).subtaskRows)
                Toggle("Tasks agents added", isOn: Bindable(store).agentAdded)
            }
        } label: {
            Image(systemName: store.isCustomized ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease")
        }
        .accessibilityLabel("Sort and filter tasks")
    }

    /// The Mac being offline, or the tasks not loading.
    @ViewBuilder private var notes: some View {
        if let note = store.loadNote {
            Label(note, systemImage: "exclamationmark.triangle")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.bottom, 6)
        } else if let runner, !runner.isOnline(at: model.now) {
            Label("\(runner.name) is offline. You can still add and change tasks.", systemImage: "moon.zzz")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.bottom, 6)
        }
    }

    // MARK: The tasks

    @ViewBuilder private var content: some View {
        Group {
            if model.runners.isEmpty {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if runner == nil {
                ContentUnavailableView("Tasks are off", systemImage: "checklist",
                                       description: Text("Turn Tasks on in Threadbear on your Mac."))
            } else if store.serverTasks == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                switch store.layout {
                case .list:
                    TasksListLayout(store: store, actions: actions)
                        .overlay { if store.sections.isEmpty && store.hiddenClosedCount == 0 { emptyNote } }
                case .columns:
                    TasksBoardLayout(store: store, actions: actions)
                case .calendar:
                    TasksMonthLayout(store: store, actions: actions)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !searchFocused {
                TasksThumbBar(layout: Bindable(store).layout) { newTaskShown = true }
                    // Rows scrolling under the glass fade out, so the bar's
                    // words stay readable over them.
                    .background(alignment: .bottom) {
                        LinearGradient(
                            colors: [Color(.systemBackground).opacity(0), Color(.systemBackground).opacity(0.9)],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .ignoresSafeArea(edges: .bottom)
                        .allowsHitTesting(false)
                    }
            }
        }
    }

    private var emptyNote: some View {
        Text(store.query.isEmpty ? "No tasks here" : "No tasks match")
            .foregroundStyle(.secondary)
    }

    /// Why a change was put back, over the bar for a few seconds.
    @ViewBuilder private var editNote: some View {
        if let note = store.editNote {
            Label(note, systemImage: "exclamationmark.triangle")
                .font(.footnote)
                .lineLimit(3)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(.regularMaterial, in: Capsule())
                .padding(.horizontal, 20)
                .padding(.bottom, 92)
                .onTapGesture { store.editNote = nil }
                .task(id: note) {
                    try? await Task.sleep(for: .seconds(6))
                    store.editNote = nil
                }
                .transition(.move(edge: .bottom).combined(with: .opacity))
                .accessibilityAddTraits(.isStaticText)
                .onAppear { UIAccessibility.post(notification: .announcement, argument: note) }
        }
    }

    @ViewBuilder private func moreItems(_ task: PhoneTask) -> some View {
        let backend = model.backend
        Button("Open") { openTaskId = OpenTask(id: task.id) }
        Button(task.isClosed ? "Reopen" : "Mark done") { store.tick(task, backend: backend) }
        if canEdit {
            if store.isAgentFinished(task), store.canSettle {
                Button("It isn't finished") { store.notFinished(task, backend: backend) }
            }
            ForEach(TaskStatusPick.allCases.filter { !$0.isCurrent(for: task) }, id: \.self) { pick in
                Button("Move to \(pick.title)") { store.change(task, pick.edits, backend: backend) }
            }
            Button("Due date…") { dueTarget = task }
            Button("Priority…") { priorityTarget = task }
        }
        Button("Copy title") { UIPasteboard.general.string = task.title }
    }

    private func shown(_ target: Binding<PhoneTask?>) -> Binding<Bool> {
        Binding(get: { target.wrappedValue != nil }, set: { if !$0 { target.wrappedValue = nil } })
    }

    // MARK: Inputs

    /// What each thread with a task is doing, from the rows the phone has.
    private var threadLive: [String: TaskThreadLive] {
        var out: [String: TaskThreadLive] = [:]
        for t in model.inbox + model.hibernating + model.den {
            if t.needsYou { out[t.threadId] = .needsYou } else if t.isBusy { out[t.threadId] = .running }
        }
        return out
    }

    /// The runner's projects (an older backend's carry no runner).
    private var projectNames: [TasksStore.ProjectName] {
        let id = runner?.id
        return model.projectList.filter { $0.runnerId == id || $0.runnerId == nil }.map { .init(id: $0.id, title: $0.title) }
    }

    /// For screenshots: `-ThreadbearTasksLayout list|board|month`,
    /// `-ThreadbearTasksFilter <key>`, `-ThreadbearTasksUndated` (the Month's
    /// no due date list open), `-ThreadbearTaskOpen <id>` and
    /// `-ThreadbearTaskDue <id>` (its Due sheet).
    private func applyLaunchArguments() {
        guard !launched else { return }
        launched = true
        let args = ProcessInfo.processInfo.arguments
        func value(_ name: String) -> String? {
            guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
            return args[i + 1]
        }
        if let layout = value("-ThreadbearTasksLayout").flatMap(TasksLayout.init(argument:)) { store.layout = layout }
        if let key = value("-ThreadbearTasksFilter") { store.filter = TaskFilter(storageKey: key) }
        if args.contains("-ThreadbearTasksUndated") { store.monthPanel = .undated }
        guard model.isFake else { return }
        let open = value("-ThreadbearTaskOpen")
        let due = value("-ThreadbearTaskDue")
        guard open != nil || due != nil else { return }
        Task {
            // Once the tasks are in.
            for _ in 0..<40 where store.serverTasks == nil { try? await Task.sleep(for: .milliseconds(50)) }
            if let open { openTaskId = OpenTask(id: open) }
            if let due, let task = store.findTask(due) { dueTarget = task }
        }
    }
}

/// The view chips under the title: the Mac's views with their counts (its
/// saved ones once synced), then Project, a menu of every project, showing
/// the one picked.
private struct TaskChips: View {
    let store: TasksStore

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    ForEach(store.chips, id: \.self) { f in
                        let title = store.title(of: f)
                        let on = store.activeFilter == f
                        Button { store.filter = f } label: {
                            ChipFace(title: title, count: store.counts[f] ?? 0, on: on,
                                     tint: f == .needsYou && (store.counts[f] ?? 0) > 0 ? Look.needsYou : nil)
                        }
                        .buttonStyle(.plain)
                        .id(f.storageKey)
                        .accessibilityLabel("\(title), \(store.counts[f] ?? 0) open")
                        .accessibilityAddTraits(on ? .isSelected : [])
                    }
                    projectChip.id("project")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
            }
            .scrollIndicators(.hidden)
            .onAppear { proxy.scrollTo(store.activeFilter.projectId == nil ? store.activeFilter.storageKey : "project", anchor: .center) }
        }
    }

    private var projectChip: some View {
        let chosen = store.activeFilter.projectId
        let title = chosen.map(store.projectTitle) ?? "Project"
        return Menu {
            Picker("Project", selection: Binding(get: { chosen ?? "" }, set: { store.filter = $0.isEmpty ? .all : .project($0) })) {
                ForEach(store.projects) { p in
                    let n = store.projectCounts[p.id] ?? 0
                    Text(n > 0 ? "\(p.title)  \(n)" : p.title).tag(p.id)
                }
            }
            .pickerStyle(.inline)
        } label: {
            ChipFace(title: title, count: chosen.map { store.projectCounts[$0] ?? 0 } ?? 0, on: chosen != nil, symbol: "chevron.down")
        }
        .menuOrder(.fixed)
        .accessibilityLabel(chosen == nil ? "Project" : "Project: \(title)")
        .accessibilityHint("Shows one project's tasks")
        .accessibilityAddTraits(chosen != nil ? .isSelected : [])
    }
}

private struct ChipFace: View {
    let title: String
    let count: Int
    let on: Bool
    var tint: Color?
    var symbol: String?

    var body: some View {
        HStack(spacing: 6) {
            Text(title).lineLimit(1)
            if count > 0 {
                Text("\(count)")
                    .monospacedDigit()
                    .foregroundStyle(on ? AnyShapeStyle(Color(.systemBackground).opacity(0.7)) : AnyShapeStyle(.secondary))
            }
            if let symbol { Image(systemName: symbol).font(.caption2.weight(.semibold)) }
        }
        .font(.subheadline.weight(on ? .semibold : .regular))
        .foregroundStyle(on ? AnyShapeStyle(Color(.systemBackground)) : AnyShapeStyle(tint ?? .primary))
        .padding(.horizontal, 14)
        .frame(minHeight: 36)
        .background(on ? AnyShapeStyle(Color.primary) : AnyShapeStyle(Color(.secondarySystemFill)), in: Capsule())
        .contentShape(Capsule())
    }
}

/// The bar at the bottom: List, Board and Month on the Inbox bar's glass,
/// and New beside it, the same round button as the Inbox's.
struct TasksThumbBar: View {
    @Binding var layout: TasksLayout
    let newTask: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            HStack(spacing: 0) {
                ForEach(TasksLayout.allCases) { item in
                    let on = item == layout
                    Button {
                        withAnimation(.snappy(duration: 0.25)) { layout = item }
                    } label: {
                        Label(item.title, systemImage: item.symbol)
                            .font(.body.weight(.medium))
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                            .foregroundStyle(on ? AnyShapeStyle(.primary) : AnyShapeStyle(.secondary))
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .background { if on { Capsule().fill(Color(.tertiarySystemFill)) } }
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(item.title)
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
            .padding(5)
            .frame(height: InboxActionBar.height)
            .modifier(InboxBarBackground())
            .layoutPriority(1)
            Spacer(minLength: 10)
            Button(action: newTask) { NewButton.face }
                .buttonStyle(.plain)
                .modifier(NewButtonBackground())
                .accessibilityLabel("New task")
                .accessibilityShowsLargeContentViewer { Label("New task", systemImage: "plus") }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }
}
