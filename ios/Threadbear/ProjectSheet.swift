import SwiftUI
import ThreadbearKit

// A project's State and its tasks and open questions (docs/protocol/projects.md,
// "Tasks"), as the Mac's project page groups them. The phone has no side rail,
// so this is a sheet: from the project in a thread's title, or Projects in the
// bar at the bottom of the Inbox.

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

struct TaskActivityView: View {
    @Environment(AppModel.self) private var model
    let runner: String
    let task: PhoneTask
    /// In place of the title: the Tasks page's open task (TaskDetailSheet).
    var header: AnyView?
    @State private var page: PhoneActivityPage?
    @State private var comment = ""
    @State private var saving = false
    @State private var failure: String?

    init(runner: String, task: PhoneTask, header: AnyView? = nil) {
        self.runner = runner
        self.task = task
        self.header = header
    }

    var body: some View {
        List {
            if let header { header } else { Text(task.title).font(.headline) }
            Section("Comment") {
                TextField("Add a comment", text: $comment, axis: .vertical).disabled(saving)
                Button { Task { await post() } } label: {
                    if saving { ProgressView() } else { Text("Post comment") }
                }
                .disabled(saving || comment.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || comment.utf16.count > 2000)
                if comment.utf16.count > 2000 { Text("Keep the comment to 2,000 characters or fewer.") }
                if let failure { Text(failure).foregroundStyle(.red) }
            }
            Section("Recent activity") {
                if let page {
                    if page.items.isEmpty { Text("No activity yet") }
                    // Newest first, under the comment box.
                    let rows = Array(TaskActivityWords.turns(page.items).reversed())
                    ForEach(rows) { turn in
                        ActivityTurnRow(turn: turn, last: turn.id == rows.last?.id)
                            .listRowSeparator(.hidden)
                            .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                    }
                } else if failure == nil { ProgressView() }
            }
        }
        .navigationTitle("Task")
        .task(id: task.id) {
            guard let backend = model.backend else { return }
            do {
                for try await list in backend.taskActivity(runnerId: runner, taskId: task.id) { page = list }
            } catch { failure = error.localizedDescription }
        }
    }

    private func post() async {
        guard let backend = model.backend, !saving else { return }
        saving = true
        defer { saving = false }
        do {
            try await backend.commentTask(runnerId: runner, taskId: task.id, body: comment)
            comment = ""
            failure = nil
        } catch { failure = error.localizedDescription }
    }
}

/// One row on a task's activity timeline, as the Mac's drawer: a mark on a
/// rail (an agent comment's model logo, a status move's status, else what
/// the change touched), a sentence ("Opus 5.5 moved this to [Waiting] from
/// To do and commented") and the comment under it.
private struct ActivityTurnRow: View {
    let turn: TaskActivityWords.Turn
    let last: Bool

    private var said: [TaskActivityWords.Phrase] { turn.change.map { TaskActivityWords.phrases($0.body) } ?? [] }

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            ZStack { mark }
                .frame(width: 22, height: 22)
                .background(Circle().fill(Color(.secondarySystemFill)))
                .overlay(Circle().strokeBorder(Color(.separator), lineWidth: 1))
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(sentence).font(.subheadline)
                    Spacer(minLength: 4)
                    if let at = Self.date(turn.head.createdAt) {
                        Text(RelativeTime.short(at, now: .now)).font(.caption).monospacedDigit().foregroundStyle(Look.faint)
                    }
                }
                if let comment = turn.comment {
                    Text(comment.body)
                        .font(.subheadline)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: 10).fill(Color(.secondarySystemFill)))
                }
            }
            .padding(.top, 2)
        }
        .padding(.top, 8)
        .padding(.bottom, last ? 8 : 6)
        // The rail down to the next row.
        .background(alignment: .topLeading) {
            if !last {
                Rectangle().fill(Color(.separator)).frame(width: 1).padding(.top, 30).padding(.leading, 10.5)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var mark: some View {
        let head = turn.head
        if turn.comment != nil, head.by == "agent", let provider = head.provider {
            ProviderMark(provider: provider == "antigravity" ? "gemini" : provider, size: 12)
        } else if let change = turn.change {
            if let symbol = TaskActivityWords.changeSymbol(kind: change.kind, body: change.body) {
                Image(systemName: symbol).font(.system(size: 10, weight: .medium)).foregroundStyle(.secondary)
            } else {
                statusMark(said.first?.tone)
            }
        } else {
            Image(systemName: "bubble.left").font(.system(size: 10, weight: .medium)).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private func statusMark(_ tone: TaskActivityWords.Tone?) -> some View {
        Group {
            switch tone {
            case .status("doing"): Image(systemName: "circle.lefthalf.filled").foregroundStyle(.blue)
            case .status("waiting"): Image(systemName: "circle.dashed").foregroundStyle(.yellow)
            case .status("done"): Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
            case .status("dropped"): Image(systemName: "xmark.circle").foregroundStyle(.secondary)
            default: Image(systemName: "circle").foregroundStyle(.secondary)
            }
        }
        .font(.system(size: 12))
    }

    /// A tone's colour, as the Mac's status_color and priority_color.
    private static func color(_ tone: TaskActivityWords.Tone?) -> Color {
        switch tone {
        case .status("doing"), .priority("low"), .date: .blue
        case .status("done"): .green
        case .priority("urgent"), .priority("high"): .red
        case .priority: .orange
        case .status: .secondary
        default: .primary
        }
    }

    private var sentence: AttributedString {
        func part(_ text: String, _ color: Color) -> AttributedString {
            var a = AttributedString(text)
            a.foregroundColor = color
            return a
        }
        let head = turn.head
        var out = AttributedString(TaskActivityWords.actor(by: head.by, provider: head.provider, model: head.model))
        out.foregroundColor = .primary
        out.font = .subheadline.weight(.semibold)
        for (i, p) in said.enumerated() {
            out += part(i > 0 ? " · " : " ", Look.faint)
            out += part(p.verb, .secondary)
            if let value = p.value {
                let tint = Self.color(p.tone)
                var v = AttributedString("\u{2009}\(value)\u{2009}")
                v.foregroundColor = tint == .secondary ? .primary : tint
                v.backgroundColor = (tint == .secondary || tint == .primary ? Color.primary : tint).opacity(0.12)
                out += part(" ", .secondary) + v
            }
            if let rest = p.rest { out += part(" " + rest, Look.faint) }
        }
        if turn.comment != nil { out += part(said.isEmpty ? " commented" : " and commented", .secondary) }
        return out
    }

    private static func date(_ iso: String) -> Date? {
        (try? Date(iso, strategy: .iso8601.time(includingFractionalSeconds: true))) ?? (try? Date(iso, strategy: .iso8601))
    }
}
