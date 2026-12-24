import SwiftUI
import ThreadbearKit

/// An open task: its title, a chip for each of status, priority, due date,
/// projects and tags (each changes it), its details, its subtasks with their
/// own circles, then the activity and comment box (TaskActivityView in
/// ProjectSheet.swift). Live: a change from anywhere shows here. Ask librarian
/// at the top opens a box to ask about it or change it in words.
struct TaskDetailSheet: View {
    @Environment(AppModel.self) private var model
    let store: TasksStore
    let actions: TaskActions
    @State var shownId: String
    @State private var addingTag = false
    @State private var newTag = ""
    /// The Due sheet, over this one.
    @State private var dueTarget: PhoneTask?
    /// The librarian's box, while it's open on a task.
    @State private var librarian: LibrarianSession?
    @State private var dictation = Dictation()

    private var local: TaskActions { actions.replacingShowDue { dueTarget = $0 } }

    var body: some View {
        Group {
            if let task = store.findTask(shownId), let runner = store.runnerId {
                TaskActivityView(runner: runner, task: task, header: AnyView(header(task)))
                    .id(shownId)
            } else {
                ContentUnavailableView("This task is gone", systemImage: "checklist")
            }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .safeAreaInset(edge: .bottom) {
            if dictation.isListening || dictation.isTranscribing {
                DictationDrawer(dictation: dictation)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(.bar)
            }
        }
        .onAppear(perform: applyLaunchArguments)
        .onDisappear { closeLibrarian() }
        .sheet(item: $dueTarget) { task in
            TaskDueSheet(task: task, today: local.today) { local.change(task, [.due($0)]) }
        }
        .alert("New tag", isPresented: $addingTag) {
            TextField("Tag", text: $newTag)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Add") {
                let tag = newTag.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if let task = store.findTask(shownId), !tag.isEmpty, !(task.tags ?? []).contains(tag) {
                    local.change(task, [.tags((task.tags ?? []) + [tag])])
                }
            }
            Button("Cancel", role: .cancel) {}
        }
    }

    private func header(_ task: PhoneTask) -> some View {
        let status = store.getStatus(task)
        return VStack(alignment: .leading, spacing: 14) {
            topLine(task)
            if let librarian, librarian.taskId == task.id {
                TaskLibrarianBox(session: librarian, dictation: dictation, reach: reach, findTask: store.findTask,
                                 openTask: { shownId = $0 }, close: closeLibrarian)
            }
            if let parentId = task.parentId, let parent = store.findTask(parentId) {
                Button { shownId = parent.id } label: {
                    Label(parent.title, systemImage: "arrow.turn.left.up")
                        .font(.subheadline)
                        .lineLimit(1)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Part of \(parent.title)")
                .accessibilityHint("Opens it")
            }
            Text(task.title)
                .font(.title2.bold())
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            if store.getNeedsYou(task) { NeedsYouBadge() }
            FlowLayout(spacing: 8) {
                statusChip(task, status: status)
                priorityChip(task)
                dueChip(task)
                projectsChip(task)
                tagsChip(task)
            }
            .disabled(!local.canEdit)
            if !local.canEdit {
                Text("Update Threadbear on your Mac to change these here. Ticking a task off works already.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            if let details = task.details, !details.isEmpty {
                Text(details)
                    .font(.body)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            subtasks(task)
        }
        .padding(.vertical, 6)
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    // MARK: The librarian

    /// The task's number, or the way back to the one whose answer named
    /// this, and Ask librarian.
    private func topLine(_ task: PhoneTask) -> some View {
        HStack {
            if let from = librarian.flatMap({ store.findTask($0.taskId) }), from.id != task.id {
                Button { shownId = from.id } label: {
                    Label("#\(from.number)", systemImage: "chevron.left")
                        .font(.subheadline)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Back to \(from.title)")
            } else {
                Text("#\(task.number)")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Task \(task.number)")
            }
            Spacer()
            LibrarianButton(isOpen: librarian?.taskId == task.id) { toggleLibrarian(task) }
        }
    }

    private var reach: LibrarianReach {
        LibrarianReach.check(model.runners.first { $0.id == store.runnerId }, apiVersion: model.isFake ? BackendCompatibility.askTaskAPIVersion : model.apiVersion, now: model.now)
    }

    private func toggleLibrarian(_ task: PhoneTask) {
        let wasOpen = librarian?.taskId == task.id
        withAnimation(.snappy) {
            closeLibrarian()
            guard !wasOpen, let backend = model.backend, let runnerId = store.runnerId else { return }
            librarian = LibrarianSession(taskId: task.id, runnerId: runnerId, backend: backend) { [store] in store.editNote = $0 }
        }
    }

    private func closeLibrarian() {
        librarian?.close()
        librarian = nil
    }

    /// For screenshots: `-ThreadbearLibrarian` opens the box, and
    /// `-ThreadbearLibrarianAsk <words>` asks that in it.
    private func applyLaunchArguments() {
        let args = ProcessInfo.processInfo.arguments
        guard model.isFake, args.contains("-ThreadbearLibrarian"), librarian == nil, let task = store.findTask(shownId) else { return }
        toggleLibrarian(task)
        if let i = args.firstIndex(of: "-ThreadbearLibrarianAsk"), i + 1 < args.count {
            librarian?.text = args[i + 1]
            librarian?.ask()
        }
    }

    // MARK: Chips

    private func statusChip(_ task: PhoneTask, status: TaskStatus) -> some View {
        Menu {
            TaskStatusItems(task: task, actions: local)
        } label: {
            DetailChip {
                TaskStatusMark(status: status, size: 16)
                Text(status.title)
            }
        }
        // The menu's own order, whichever way it opens.
        .menuOrder(.fixed)
        .accessibilityLabel("Status: \(status.title)")
    }

    private func priorityChip(_ task: PhoneTask) -> some View {
        Menu {
            TaskPriorityItems(task: task, actions: local)
        } label: {
            DetailChip {
                if task.priority == nil { Image(systemName: "flag").foregroundStyle(.secondary) } else { PriorityMark(priority: task.priority) }
                Text(task.priority?.capitalized ?? "No priority")
            }
        }
        .accessibilityLabel("Priority: \(task.priority ?? "none")")
    }

    private func dueChip(_ task: PhoneTask) -> some View {
        let label = TaskDates.findDueDay(task.due).map { TaskDates.getDueLabel($0, today: local.today) }
        return Button { local.showDue(task) } label: {
            DetailChip(tint: label.map { TaskQuietLine.tint($0.tone, closed: task.isClosed) }) {
                Image(systemName: "calendar")
                Text(label?.text ?? "No due date")
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Due: \(label?.text ?? "none")")
        .accessibilityHint("Changes the due date")
    }

    private func projectsChip(_ task: PhoneTask) -> some View {
        let ids = TaskView.memberships(task)
        return Menu {
            Button { local.change(task, [.projects([])]) } label: {
                if ids.isEmpty { Label("No project", systemImage: "checkmark") } else { Text("No project") }
            }
            ForEach(store.projects) { p in
                Button {
                    local.change(task, [.projects(ids.contains(p.id) ? ids.filter { $0 != p.id } : ids + [p.id])])
                } label: {
                    if ids.contains(p.id) { Label(p.title, systemImage: "checkmark") } else { Text(p.title) }
                }
            }
        } label: {
            DetailChip {
                Image(systemName: "square.stack").foregroundStyle(.secondary)
                Text(ids.isEmpty ? "No project" : ids.map(store.projectTitle).joined(separator: ", ")).lineLimit(1)
            }
        }
        .accessibilityLabel("Projects: \(ids.isEmpty ? "none" : ids.map(store.projectTitle).joined(separator: ", "))")
    }

    private func tagsChip(_ task: PhoneTask) -> some View {
        let tags = task.tags ?? []
        let known = Set(store.all.flatMap { $0.task.tags ?? [] }).union(tags).sorted()
        return Menu {
            ForEach(known, id: \.self) { tag in
                Button {
                    local.change(task, [.tags(tags.contains(tag) ? tags.filter { $0 != tag } : tags + [tag])])
                } label: {
                    if tags.contains(tag) { Label(tag, systemImage: "checkmark") } else { Text(tag) }
                }
            }
            Button("New tag…", systemImage: "plus") {
                newTag = ""
                addingTag = true
            }
        } label: {
            DetailChip {
                Image(systemName: "number").foregroundStyle(.secondary)
                Text(tags.isEmpty ? "No tags" : tags.joined(separator: ", ")).lineLimit(1)
            }
        }
        .accessibilityLabel("Tags: \(tags.isEmpty ? "none" : tags.joined(separator: ", "))")
    }

    // MARK: Subtasks

    @ViewBuilder private func subtasks(_ task: PhoneTask) -> some View {
        let kids = store.listSubtasks(of: task)
        if !kids.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    Text("Subtasks").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                    Spacer()
                    Text("\(kids.filter { $0.state == .done }.count) of \(kids.filter { $0.state != .dropped }.count)")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                }
                .padding(.bottom, 4)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                ForEach(kids) { kid in
                    let status = store.getStatus(kid)
                    HStack(spacing: 8) {
                        TaskTickButton(task: kid, status: status, actions: local)
                        Button { shownId = kid.id } label: {
                            Text(kid.title)
                                .foregroundStyle(kid.isClosed ? .secondary : .primary)
                                .strikethrough(kid.state == .done)
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .tint(.primary)
                        .accessibilityHint("Opens the subtask")
                        if store.getNeedsYou(kid) { NeedsYouBadge() }
                    }
                    .padding(.leading, -8)
                    if kid.id != kids.last?.id { Divider().padding(.leading, 40) }
                }
            }
        }
    }
}

/// A rounded chip on the open task.
private struct DetailChip<Content: View>: View {
    var tint: Color?
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 6) { content }
            .font(.subheadline)
            .foregroundStyle(tint ?? .primary)
            .padding(.horizontal, 12)
            .frame(minHeight: 36)
            .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}
