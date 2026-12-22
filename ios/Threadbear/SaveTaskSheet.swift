import SwiftUI
import ThreadbearKit

// Save as task on a Done card's follow-up row, as the Mac's
// (desktop/gpui/src/task_capture.rs capture_follow_up): a sheet filled in
// from the row, and Save adds it to that runner's Backlog with
// phone:createTask (backend API 147, with the whole row and its why as its details and
// this thread on its created activity). Nothing is sent to the thread.
// docs/protocol/task-workspace.md, "Follow-up suggestions".

extension AppModel {
    /// The Done card offers Save as task on this thread's rows: its runner
    /// has Tasks on, on a backend that takes a follow-up's details and thread.
    func canSaveFollowUps(_ thread: PhoneThread) -> Bool {
        guard isFake || (apiVersion ?? 0) >= BackendCompatibility.saveFollowUpAPIVersion else { return false }
        return runners.contains { $0.id == thread.runnerId && $0.taskWorkspace == true }
    }
}

/// The row whose sheet is open.
struct FollowUpToSave: Identifiable {
    let index: Int
    /// The reply the card is under, so a newer card's rows aren't marked.
    let seq: Int?
    let text: String
    /// Why the agent suggested it (`nextNotes`), for the task's details.
    var why: String? = nil
    var id: String { "\(seq ?? -1)/\(index)" }
}

struct SaveTaskSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let thread: PhoneThread
    let followUp: FollowUpToSave
    /// The task's number and project's name, once it's saved.
    var saved: (_ number: Int, _ project: String?) -> Void

    @State private var title: String
    @State private var details: String
    @State private var project: String
    @State private var saving = false
    @State private var failure: String?

    init(thread: PhoneThread, followUp: FollowUpToSave, projects: [PhoneProject], saved: @escaping (Int, String?) -> Void) {
        self.thread = thread
        self.followUp = followUp
        self.saved = saved
        _title = State(initialValue: FollowUpTask.title(followUp.text))
        _details = State(initialValue: FollowUpTask.details(followUp.text, why: followUp.why))
        // The thread's project when it's one of the runner's, else none.
        let first = thread.projects?.first?.id
        _project = State(initialValue: projects.contains { $0.id == first } ? first ?? "" : "")
    }

    /// The runner's projects to choose from (an older backend's carry no runner).
    private var projects: [PhoneProject] {
        model.projectList.filter { $0.runnerId == thread.runnerId || $0.runnerId == nil }
    }

    private var cleanTitle: String { title.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
    private var tooLong: Bool { cleanTitle.utf16.count > FollowUpTask.titleMax || details.utf16.count > FollowUpTask.detailsMax }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledField(label: "Title") {
                        TextField("Title", text: $title, axis: .vertical)
                            .onChange(of: title) { _, now in
                                // One line, as the server keeps it: Return doesn't add one.
                                if now.contains("\n") { title = now.replacingOccurrences(of: "\n", with: " ") }
                            }
                    }
                }
                Section {
                    LabeledField(label: "Details") {
                        TextField("Details", text: $details, axis: .vertical)
                            .lineLimit(2...8)
                            .foregroundStyle(.secondary)
                    }
                }
                Section {
                    Picker("Project", selection: $project) {
                        Text("No project").tag("")
                        ForEach(projects) { Text($0.title).tag($0.id) }
                    }
                    .pickerStyle(.navigationLink)
                } footer: {
                    if let failure {
                        Text(failure).foregroundStyle(.red)
                    } else if cleanTitle.utf16.count > FollowUpTask.titleMax {
                        Text("Keep the title to \(FollowUpTask.titleMax) characters or fewer.")
                    } else if details.utf16.count > FollowUpTask.detailsMax {
                        Text("Keep the details to 2,000 characters or fewer.")
                    } else {
                        Text("Goes to Backlog. Links back to this thread.")
                    }
                }
            }
            .listSectionSpacing(.compact)
            .disabled(saving)
            .navigationTitle("Save as task")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button { Task { await save() } } label: {
                        if saving { ProgressView() } else { Text("Save").bold() }
                    }
                    .disabled(saving || cleanTitle.isEmpty || tooLong)
                    .accessibilityLabel(saving ? "Saving" : "Save")
                }
            }
            .interactiveDismissDisabled(saving)
        }
        .presentationDetents([.medium, .large])
    }

    private func save() async {
        guard let backend = model.backend, !saving else { return }
        saving = true
        failure = nil
        let ids = project.isEmpty ? [] : [project]
        do {
            let detail = details.trimmingCharacters(in: .whitespacesAndNewlines)
            let made = try await backend.createTask(runnerId: thread.runnerId, title: cleanTitle, projectIds: ids,
                                                    details: detail.isEmpty ? nil : detail, threadId: thread.threadId)
            saved(made.number, projects.first { $0.id == project }?.title)
            dismiss()
        } catch {
            failure = error.localizedDescription
            saving = false
        }
    }
}

/// A field with its name small above it, as the mockup's.
private struct LabeledField<Content: View>: View {
    let label: String
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            content
        }
    }
}
