import SwiftUI
import ThreadbearKit

extension AppModel {
    var tasksRunners: [PhoneRunner] { runners.filter { $0.taskWorkspace == true } }
    /// The runner whose tasks show until another's picked: the main Mac, else the first.
    var tasksRunner: PhoneRunner? { tasksRunners.first { $0.main == true } ?? tasksRunners.first }
    var canEditTasks: Bool { isFake || (apiVersion ?? 0) >= BackendCompatibility.taskEditAPIVersion }
}

/// Keeps a store on a runner's tasks and on what the phone knows that goes
/// with them, for the Tasks page and the Inbox. Nothing is read with no runner.
struct TasksFeed: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    let store: TasksStore
    let runner: PhoneRunner?

    /// Read again on a fresh connection too, as the old one's list stops.
    private struct Source: Equatable {
        var runnerId: String?
        var backend: ObjectIdentifier?
    }

    func body(content: Content) -> some View {
        content
            .task(id: Source(runnerId: runner?.id, backend: model.backend.map { ObjectIdentifier($0 as AnyObject) })) {
                guard let id = runner?.id, let backend = model.backend else { return }
                await store.follow(backend, runnerId: id)
            }
            .onChange(of: threadLive, initial: true) { _, live in store.threadLive = live }
            .onChange(of: projectNames, initial: true) { _, names in store.projects = names }
            .onChange(of: model.canEditTasks, initial: true) { _, can in store.canEdit = can }
            .onChange(of: canSettle, initial: true) { _, can in store.canSettle = can }
            .onChange(of: agentFinished, initial: true) { _, finished in store.agentFinished = finished }
            .onChange(of: model.taskViews, initial: true) { _, views in store.savedViews = views }
            .onChange(of: scenePhase) { (_: ScenePhase, phase: ScenePhase) in
                if phase == .active { store.today = TaskDay(date: .now) }
            }
            .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged)) { _ in
                store.today = TaskDay(date: .now)
            }
    }

    private var canSettle: Bool { model.isFake || (model.apiVersion ?? 0) >= BackendCompatibility.agentFinishedAPIVersion }
    private var agentFinished: [String: String] {
        Dictionary((runner?.agentFinished ?? []).map { ($0.taskId, $0.threadId) }, uniquingKeysWith: { first, _ in first })
    }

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
}

/// Why a change was put back, for a few seconds.
struct TaskEditNote: View {
    let store: TasksStore

    var body: some View {
        if let note = store.editNote {
            Label(note, systemImage: "exclamationmark.triangle")
                .font(.footnote)
                .lineLimit(3)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(.regularMaterial, in: Capsule())
                .padding(.horizontal, 20)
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
}
