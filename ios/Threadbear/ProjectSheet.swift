import SwiftUI
import ThreadbearKit

// A project's State and its tasks and open questions (docs/protocol/projects.md,
// "Tasks"), as the Mac's project page groups them. The phone has no side rail,
// so this is a sheet: from the project in a thread's title, or Projects in the
// Inbox's top bar.

extension AppModel {
    var hasProjectTasks: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.projectTasksAPIVersion }

    /// What a task's thread is doing, from the rows this phone has.
    func taskThreadLive(_ threadId: String) -> TaskThreadLive? {
        guard let t = (inbox + hibernating + den).first(where: { $0.threadId == threadId }) else { return nil }
        if t.needsYou { return .needsYou }
        return t.isBusy ? .running : nil
    }

    /// The projects to list under Projects: live ones, by name.
    var projectList: [PhoneProject] {
        projects.values.filter { $0.archived != true }.sorted { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
    }
}

/// Which project's sheet is open.
struct ProjectTarget: Identifiable, Hashable {
    var runnerId: String
    var projectId: String
    var id: String { "\(runnerId)/\(projectId)" }
}

struct ProjectSheet: View {
    let target: ProjectTarget
    /// Opens a task's thread; the sheet closes first.
    var openThread: @MainActor (String) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var tasks: [PhoneTask] = []
    @State private var state = ""
    @State private var loaded = false
    /// Ticks sent and not yet in the live list: task id to the state shown.
    @State private var ticking: [String: Bool] = [:]
    @State private var open: Set<TaskStatus> = []

    private var project: PhoneProject? { model.project(target.projectId, runnerId: target.runnerId) ?? model.project(target.projectId, runnerId: "") }

    private var shown: [PhoneTask] {
        tasks.map { t in
            guard let done = ticking[t.id] else { return t }
            var t = t
            t.state = done ? .done : (t.state == .done ? .todo : t.state)
            return t
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if !state.isEmpty {
                    Text(state)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .listRowSeparator(.hidden)
                }
                let groups = ProjectTasks.grouped(shown, thread: model.taskThreadLive)
                if loaded && groups.isEmpty {
                    Text("No tasks yet.")
                        .foregroundStyle(.secondary)
                        .listRowSeparator(.hidden)
                }
                ForEach(groups, id: \.0) { status, rows in
                    Section {
                        if !status.folded || open.contains(status) {
                            ForEach(rows) { row($0).listRowSeparator(.hidden) }
                        }
                    } header: {
                        heading(status, count: rows.count)
                    }
                }
            }
            .listStyle(.plain)
            .listSectionSpacing(0)
            .environment(\.defaultMinListRowHeight, 36)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    HStack(spacing: 6) {
                        ProjectIconView(project: project, title: project?.title, size: 22)
                        Text(project?.title ?? "Project").font(.headline).lineLimit(1)
                    }
                    .accessibilityElement(children: .combine)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .overlay { if !loaded { ProgressView() } }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task(id: target) { await follow() }
    }

    private func heading(_ status: TaskStatus, count: Int) -> some View {
        Button {
            if status.folded { if open.contains(status) { open.remove(status) } else { open.insert(status) } }
        } label: {
            HStack(spacing: 4) {
                Text(status.heading)
                if status.folded {
                    Text("· \(count)")
                    Image(systemName: open.contains(status) ? "chevron.down" : "chevron.right").font(.caption2)
                }
                Spacer()
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.secondary)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!status.folded)
        .accessibilityHint(status.folded ? (open.contains(status) ? "Hides these tasks" : "Shows these tasks") : "")
    }

    private func row(_ row: TaskRow) -> some View {
        let t = row.task
        let closed = t.isClosed
        return HStack(spacing: 10) {
            Button { Task { await tick(t) } } label: { circle(row) }
                .buttonStyle(.plain)
                .disabled(ticking[t.id] != nil)
                .accessibilityLabel(closed ? "Open \(t.title) again" : "Tick off \(t.title)")
            Button {
                guard let id = t.threadIds.last else { return }
                dismiss()
                openThread(id)
            } label: {
                HStack(spacing: 6) {
                    Text(t.title)
                        .strikethrough(closed)
                        .foregroundStyle(closed ? .secondary : .primary)
                        .multilineTextAlignment(.leading)
                    Text("#\(t.number)").font(.caption).foregroundStyle(.tertiary)
                    Spacer(minLength: 4)
                    if let tag = t.ownerLabel {
                        Text(tag).font(.caption).foregroundStyle(row.status == .needsYou && t.owner?.kind == "you" ? Look.needsYou : .secondary)
                    }
                    if !t.threadIds.isEmpty {
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(t.threadIds.isEmpty)
            .accessibilityHint(t.threadIds.isEmpty ? "" : "Opens its thread")
        }
        .padding(.leading, CGFloat(row.depth) * 22)
        .font(.subheadline)
    }

    @ViewBuilder private func circle(_ row: TaskRow) -> some View {
        let t = row.task
        ZStack {
            if t.isClosed {
                Image(systemName: t.state == .dropped ? "xmark.circle" : "checkmark.circle.fill")
                    .foregroundStyle(.secondary)
            } else if t.type == .question {
                Image(systemName: "questionmark.circle").foregroundStyle(Look.needsYou)
            } else if row.status == .doing {
                Image(systemName: "circle.lefthalf.filled").foregroundStyle(.blue)
            } else if row.status == .waiting {
                Image(systemName: "circle.dashed").foregroundStyle(.yellow)
            } else {
                Image(systemName: "circle").foregroundStyle(.secondary)
            }
        }
        .font(.title3)
        .frame(width: 26, height: 26)
        .contentShape(Rectangle())
    }

    private func follow() async {
        guard let backend = model.backend else { return }
        async let detail: Void = {
            do {
                for try await d in backend.projectDetail(runnerId: target.runnerId, projectId: target.projectId) {
                    state = d?.state ?? ""
                }
            } catch {}
        }()
        do {
            for try await list in backend.projectTasks(runnerId: target.runnerId, projectId: target.projectId) {
                tasks = list
                loaded = true
                // A tick the list now shows is done with.
                ticking = ticking.filter { id, done in list.first { $0.id == id }.map { ($0.state == .done) != done } ?? false }
            }
        } catch {
            loaded = true
            model.report(error)
        }
        _ = await detail
    }

    /// Shown at once; put back with the reason if Convex refuses it.
    private func tick(_ t: PhoneTask) async {
        guard let backend = model.backend, ticking[t.id] == nil else { return }
        let done = !t.isClosed
        ticking[t.id] = done
        do {
            if try await backend.setTaskState(runnerId: target.runnerId, taskId: t.id, rev: t.rev, done: done) == nil {
                ticking[t.id] = nil
                model.report(TransportError.server("That task changed on another device. Here's how it is now."))
            }
        } catch {
            ticking[t.id] = nil
            model.report(error)
        }
    }
}

/// Every live project, each opening its sheet. For a project with no thread
/// in the Inbox.
struct ProjectsList: View {
    var openThread: @MainActor (String) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var shown: ProjectTarget?

    var body: some View {
        NavigationStack {
            List(model.projectList) { p in
                Button {
                    shown = ProjectTarget(runnerId: p.runnerId ?? "", projectId: p.id)
                } label: {
                    HStack(spacing: 10) {
                        ProjectIconView(project: p, title: p.title, size: 28)
                        Text(p.title).foregroundStyle(.primary)
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Shows its State and tasks")
            }
            .listStyle(.plain)
            .navigationTitle("Projects")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
            }
            .sheet(item: $shown) { target in
                ProjectSheet(target: target) { id in
                    dismiss()
                    openThread(id)
                }
            }
        }
    }
}
