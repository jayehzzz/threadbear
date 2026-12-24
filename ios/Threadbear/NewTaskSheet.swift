import SwiftUI
import ThreadbearKit

// The New task box, as the Mac's (desktop/gpui/src/task_capture.rs): one box
// to type or dictate everything into, then a chip for each field. A chip left
// alone is on automatic, drawn blue with "auto": the runner's model fills it
// in from the words after the save (`phone:createTask`'s `autoFields`,
// backend API 153). Picking anything in a chip's menu, even "No priority",
// makes it yours; its menu's Automatic hands it back. From New in the Inbox's
// bar and the Tasks page. The save goes straight to Convex, so a sleeping Mac
// still gets it.

struct NewTaskSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /// The runner to save to, when the caller has one picked.
    var runnerId: String?

    @State private var text = ""
    @State private var picks = TaskPicks()
    @State private var selection = ""
    @State private var knownTags: [String] = []
    @State private var saving = false
    @State private var saved: Int?
    @State private var failure: String?
    @State private var pickingDate = false
    @State private var dueDate = Date()
    @State private var addingTag = false
    @State private var newTag = ""
    @State private var dictation = Dictation()
    @FocusState private var focused: Bool

    private var runners: [PhoneRunner] { model.runners.filter { $0.taskWorkspace == true } }
    private var runner: PhoneRunner? {
        runners.first { $0.id == selection } ?? runners.first { $0.main == true } ?? runners.first
    }
    /// The runner's projects (an older backend's carry no runner).
    private var projects: [PhoneProject] {
        guard let id = runner?.id else { return [] }
        return model.projectList.filter { $0.runnerId == id || $0.runnerId == nil }
    }
    /// A backend that fills fields in; an older one gets the title, details and project.
    private var autoFill: Bool { model.isFake || (model.apiVersion ?? 0) >= BackendCompatibility.taskAutoFillAPIVersion }
    private var hearing: Bool { dictation.isListening || dictation.isTranscribing }
    private var empty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    box
                    DictationNotes(dictation: dictation)
                    chips
                    if let failure {
                        Text(failure).font(.footnote).foregroundStyle(.red)
                    } else if autoFill {
                        Text("Anything left on \(Text("auto").foregroundStyle(Color.accentColor)) is filled in from what you wrote, once it's saved.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    saveButton
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Color(.systemGroupedBackground))
            .navigationTitle("New task")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(saving)
                }
            }
            .safeAreaInset(edge: .bottom) {
                if hearing {
                    DictationDrawer(dictation: dictation)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .background(.bar)
                }
            }
            .disabled(saving || saved != nil)
            .interactiveDismissDisabled(saving || !empty)
            .onAppear {
                Dictation.prepare()
                if let runnerId { selection = runnerId }
                if let i = ProcessInfo.processInfo.arguments.firstIndex(of: "-ThreadbearNewTaskText"), i + 1 < ProcessInfo.processInfo.arguments.count {
                    text = ProcessInfo.processInfo.arguments[i + 1]
                } else {
                    focused = true
                }
            }
            .onDisappear { dictation.close() }
            .task(id: runner?.id) { await loadTags() }
            .sheet(isPresented: $pickingDate) { datePicker }
            .alert("New tag", isPresented: $addingTag) {
                TextField("Tag", text: $newTag)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("Add") { addTag(newTag) }
                Button("Cancel", role: .cancel) {}
            }
        }
        .presentationDetents([.large])
    }

    // MARK: The box

    private var box: some View {
        VStack(alignment: .trailing, spacing: 0) {
            TextField("What needs doing?", text: $text, axis: .vertical)
                .lineLimit(5...14)
                .focused($focused)
                .font(.body)
                .padding(.horizontal, 14)
                .padding(.top, 13)
                .frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
            DictateButton(text: $text, dictation: dictation) {
                Image(systemName: "mic")
                    .font(.body)
                    .frame(width: 40, height: 40)
                    .background(Color(.tertiarySystemFill), in: Circle())
            }
            .accessibilityLabel(dictation.isListening ? "Stop dictating" : "Dictate")
            .padding(10)
        }
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    // MARK: Chips

    @ViewBuilder private var chips: some View {
        FlowLayout(spacing: 7) {
            if runners.count > 1, let runner {
                Menu {
                    Picker("Mac", selection: $selection) {
                        ForEach(runners) { Text($0.name).tag($0.id) }
                    }
                } label: {
                    Chip(symbol: "laptopcomputer", text: runner.name, auto: false)
                }
                .accessibilityLabel("Save to \(runner.name)")
            }
            if autoFill {
                statusChip
                listChip
                priorityChip
            }
            projectChip
            if autoFill {
                tagsChip
                dueChip
                kindChip
            }
        }
        .buttonStyle(.plain)
    }

    /// Up next or Backlog, saved as the task's list, so picking one here
    /// takes it off a list picked in the next chip, and the other way round.
    private var statusChip: some View {
        Menu {
            automatic($picks.list)
            ForEach(TaskCapture.statuses, id: \.self) { status in
                Toggle(isOn: Binding(get: { picks.status == status }, set: { _ in picks.list = .chosen(status.title) })) {
                    TaskStatusLabel(status: status)
                }
            }
        } label: {
            Chip(symbol: "circle", text: picks.status?.title ?? "Status", auto: picks.list.isAuto)
        }
        .accessibilityLabel("Status: \(picks.status?.title ?? "automatic")")
    }

    private var listChip: some View {
        Menu {
            automatic($picks.list)
            ForEach(TaskCapture.lists, id: \.self) { list in
                pick(list, symbol: "tray", selected: picks.list == .chosen(list)) { picks.list = .chosen(list) }
            }
        } label: {
            Chip(symbol: "tray", text: picks.list.isAuto ? "List" : picks.ownList ?? "No list", auto: picks.list.isAuto)
        }
        .accessibilityLabel("List: \(picks.list.isAuto ? "automatic" : picks.ownList ?? "none")")
    }

    private var priorityChip: some View {
        Menu {
            automatic($picks.priority)
            pick("No priority", symbol: "minus", selected: picks.priority == .chosen(nil)) { picks.priority = .chosen(nil) }
            ForEach(TaskCapture.priorities, id: \.self) { p in
                pick(p.capitalized, symbol: Self.prioritySymbol(p), selected: picks.priority == .chosen(p)) { picks.priority = .chosen(p) }
            }
        } label: {
            Chip(symbol: Self.prioritySymbol(picks.priority.value), text: picks.priority.isAuto ? "Priority" : picks.priority.value?.capitalized ?? "No priority",
                 auto: picks.priority.isAuto, tint: Self.priorityTint(picks.priority.value))
        }
        .accessibilityLabel("Priority: \(picks.priority.isAuto ? "automatic" : picks.priority.value ?? "none")")
    }

    private var projectChip: some View {
        let chosen = picks.projects.value ?? []
        let names = chosen.compactMap { id in projects.first { $0.id == id }?.title }
        return Menu {
            if autoFill { automatic($picks.projects) }
            pick("No project", symbol: "minus", selected: picks.projects == .chosen([])) { picks.projects = .chosen([]) }
            ForEach(projects) { p in
                pick(p.title, symbol: "square.stack", selected: chosen.contains(p.id)) { picks.projects = .chosen([p.id]) }
            }
        } label: {
            Chip(symbol: "square.stack", text: picks.projects.isAuto ? "Project" : names.first ?? "No project",
                 auto: autoFill && picks.projects.isAuto)
        }
        .accessibilityLabel("Project: \(picks.projects.isAuto ? (autoFill ? "automatic" : "none") : names.first ?? "none")")
    }

    private var tagsChip: some View {
        let chosen = picks.tags.value ?? []
        return Menu {
            automatic($picks.tags)
            pick("No tags", symbol: "minus", selected: picks.tags == .chosen([])) { picks.tags = .chosen([]) }
            ForEach(Array(Set(knownTags + chosen)).sorted(), id: \.self) { tag in
                pick(tag, symbol: "number", selected: chosen.contains(tag)) {
                    let now = chosen.contains(tag) ? chosen.filter { $0 != tag } : chosen + [tag]
                    picks.tags = .chosen(now)
                }
            }
            Button("New tag…", systemImage: "plus") { newTag = ""; addingTag = true }
        } label: {
            Chip(symbol: "number", text: picks.tags.isAuto ? "Tags" : chosen.isEmpty ? "No tags" : chosen.joined(separator: ", "),
                 auto: picks.tags.isAuto)
        }
        .accessibilityLabel("Tags: \(picks.tags.isAuto ? "automatic" : chosen.isEmpty ? "none" : chosen.joined(separator: ", "))")
    }

    private var dueChip: some View {
        Menu {
            automatic($picks.due)
            pick("No due date", symbol: "minus", selected: picks.due == .chosen(nil)) { picks.due = .chosen(nil) }
            ForEach(Self.duePresets(), id: \.0) { name, date in
                pick(name, symbol: "calendar", selected: picks.due == .chosen(TaskCapture.dueString(date))) {
                    picks.due = .chosen(TaskCapture.dueString(date))
                }
            }
            Button("Pick a date…", systemImage: "calendar.badge.plus") { pickingDate = true }
        } label: {
            Chip(symbol: "calendar", text: picks.due.isAuto ? "Due" : picks.due.value.map(Self.dueLabel) ?? "No due date", auto: picks.due.isAuto)
        }
        .accessibilityLabel("Due: \(picks.due.isAuto ? "automatic" : picks.due.value.map(Self.dueLabel) ?? "none")")
    }

    private var kindChip: some View {
        Menu {
            automatic($picks.kind)
            pick("None", symbol: "minus", selected: picks.kind == .chosen(nil)) { picks.kind = .chosen(nil) }
            ForEach(TaskCapture.kinds, id: \.self) { k in
                pick(k.capitalized, symbol: Self.kindSymbol(k), selected: picks.kind == .chosen(k)) { picks.kind = .chosen(k) }
            }
        } label: {
            Chip(symbol: Self.kindSymbol(picks.kind.value), text: picks.kind.isAuto ? "Kind" : picks.kind.value?.capitalized ?? "No kind", auto: picks.kind.isAuto)
        }
        .accessibilityLabel("Kind: \(picks.kind.isAuto ? "automatic" : picks.kind.value ?? "none")")
    }

    private func automatic<V: Equatable & Sendable>(_ choice: Binding<TaskChoice<V>>) -> some View {
        Button { choice.wrappedValue = .auto } label: {
            Label("Automatic", systemImage: choice.wrappedValue.isAuto ? "checkmark" : "sparkles")
        }
    }

    private func pick(_ title: String, symbol: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) { Label(title, systemImage: selected ? "checkmark" : symbol) }
    }

    private var datePicker: some View {
        NavigationStack {
            DatePicker("Due", selection: $dueDate, in: Calendar.current.startOfDay(for: .now)..., displayedComponents: .date)
                .datePickerStyle(.graphical)
                .padding()
                .navigationTitle("Due date")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { pickingDate = false } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Set") {
                            picks.due = .chosen(TaskCapture.dueString(dueDate))
                            pickingDate = false
                        }
                    }
                }
        }
        .presentationDetents([.medium, .large])
    }

    // MARK: Save

    private var saveButton: some View {
        Button { Task { await save() } } label: {
            Group {
                if let saved {
                    Label("Saved #\(saved)", systemImage: "checkmark")
                } else if saving {
                    ProgressView().tint(.white)
                } else {
                    Text("Save")
                }
            }
            .font(.body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 50)
        }
        .buttonStyle(.borderedProminent)
        .buttonBorderShape(.roundedRectangle(radius: 12))
        .disabled(empty || saving || runner == nil || dictation.holdsWords)
        .accessibilityLabel(saved != nil ? "Saved" : saving ? "Saving" : "Save")
    }

    private func save() async {
        guard let backend = model.backend, let runner, !saving, !empty else { return }
        dictation.stop()
        saving = true
        failure = nil
        do {
            let made: PhoneTask
            if autoFill {
                made = try await backend.createTask(runnerId: runner.id, task: TaskCapture.newTask(text, picks: picks))
            } else {
                // An older backend: the rough title, and all of it as details where it takes them.
                let task = TaskCapture.captured(text)
                let details = (model.apiVersion ?? 0) >= BackendCompatibility.saveFollowUpAPIVersion ? task.details : nil
                made = try await backend.createTask(runnerId: runner.id, title: task.title, projectIds: picks.projects.value ?? [],
                                                    details: details, threadId: nil)
            }
            saving = false
            saved = made.number
            try? await Task.sleep(for: .milliseconds(700))
            dismiss()
        } catch {
            failure = error.localizedDescription
            saving = false
        }
    }

    private func addTag(_ tag: String) {
        let clean = tag.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !clean.isEmpty else { return }
        let chosen = picks.tags.value ?? []
        if !chosen.contains(clean) { picks.tags = .chosen(chosen + [clean]) }
    }

    /// The tags the runner's tasks already use, for the Tags menu.
    private func loadTags() async {
        guard let id = runner?.id, let backend = model.backend else { return }
        do {
            for try await list in backend.allTasks(runnerId: id) {
                knownTags = Array(Set(list.flatMap { $0.tags ?? [] })).sorted()
                return
            }
        } catch {}
    }

    // MARK: Looks

    static func prioritySymbol(_ p: String?) -> String {
        switch p {
        case "urgent": "exclamationmark.square.fill"
        case "high": "chart.bar.fill"
        case "medium": "chart.bar"
        case "low": "chart.bar.xaxis"
        default: "flag"
        }
    }

    static func priorityTint(_ p: String?) -> Color? {
        switch p {
        case "urgent": .red
        case "high": .orange
        default: nil
        }
    }

    static func kindSymbol(_ k: String?) -> String {
        switch k {
        case "feature": "sparkle"
        case "bug": "ladybug"
        case "chore": "wrench"
        default: "diamond"
        }
    }

    /// Today, Tomorrow, This weekend (Saturday) and Next week (Monday).
    static func duePresets(now: Date = .now, calendar: Calendar = .current) -> [(String, Date)] {
        let today = calendar.startOfDay(for: now)
        let day = { (n: Int) in calendar.date(byAdding: .day, value: n, to: today)! }
        let weekday = calendar.component(.weekday, from: today) // 1 Sunday ... 7 Saturday
        let toSaturday = (7 - weekday + 7) % 7
        let toMonday = (2 - weekday + 7) % 7 == 0 ? 7 : (2 - weekday + 7) % 7
        var out = [("Today", today), ("Tomorrow", day(1))]
        if toSaturday > 1 { out.append(("This weekend", day(toSaturday))) }
        out.append(("Next week", day(toMonday)))
        return out
    }

    static func dueLabel(_ due: String) -> String {
        let f = DateFormatter()
        f.calendar = .current
        f.dateFormat = "yyyy-MM-dd"
        guard let date = f.date(from: String(due.prefix(10))) else { return due }
        if Calendar.current.isDateInToday(date) { return "Today" }
        if Calendar.current.isDateInTomorrow(date) { return "Tomorrow" }
        return date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))
    }
}

/// A field's chip: blue with "auto" while the runner will fill it in.
private struct Chip: View {
    let symbol: String
    let text: String
    let auto: Bool
    var tint: Color?

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: symbol).font(.caption)
            Text(text).lineLimit(1)
            if auto {
                Text("AUTO")
                    .font(.system(size: 9, weight: .semibold))
                    .opacity(0.85)
            }
        }
        .font(.subheadline)
        .foregroundStyle(auto ? Color.accentColor : tint ?? .primary)
        .padding(.horizontal, 11)
        .padding(.vertical, 7)
        .background(auto ? Color.accentColor.opacity(0.15) : Color(.secondarySystemGroupedBackground), in: Capsule())
        .contentShape(Capsule())
    }
}
