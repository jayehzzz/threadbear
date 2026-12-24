import SwiftUI
import ThreadbearKit

// Ask librarian on an open task, as the Mac's (desktop/gpui/src/task_librarian.rs):
// a button at the top of the task, and under it a small box to ask about the
// task or say what to change. Its rules are ThreadbearKit's TaskLibrarian.swift;
// the runner answers (docs/protocol/task-workspace.md, "Asking from the phone
// and the website").

/// The box open on one task, and what's been said in it. Kept by the sheet,
/// so an answer still lands while another of its tasks is showing.
@MainActor @Observable
final class LibrarianSession {
    let taskId: String
    let runnerId: String
    var text = "" { didSet { touched = .now } }
    private(set) var talk = LibrarianTalk()
    /// When something last happened in it.
    @ObservationIgnored var touched = Date.now
    /// Closed: what comes back has no box to go in.
    @ObservationIgnored private(set) var closed = false
    @ObservationIgnored private let backend: any Backend
    /// Says why a press didn't work, once the box has gone.
    @ObservationIgnored private let lost: (String) -> Void

    init(taskId: String, runnerId: String, backend: any Backend, lost: @escaping (String) -> Void) {
        self.taskId = taskId
        self.runnerId = runnerId
        self.backend = backend
        self.lost = lost
    }

    var typed: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    func close() { closed = true }

    func ask() {
        guard let question = talk.ask(text) else { return }
        text = ""
        let (runnerId, taskId) = (runnerId, taskId)
        Task {
            let answer = await LibrarianCall(backend).send { try await $0.askTask(runnerId: runnerId, taskId: taskId, question: question) }
            // Closed since: a change it made shows on the task, and in its activity.
            guard !closed else { return }
            switch answer {
            case let .success(reply): talk.land(reply)
            case let .failure(problem): talk.land(LibrarianReply(reason: problem.why))
            }
            said()
        }
    }

    func press(_ at: Int) {
        if let changes = talk.press(at) { apply(changes, undo: false) }
    }

    func undo() {
        if let changes = talk.undo() { apply(changes, undo: true) }
    }

    func leave() {
        talk.leave()
        touched = .now
    }

    private func apply(_ changes: JSONValue, undo: Bool) {
        touched = .now
        let runnerId = runnerId
        Task {
            let result = await LibrarianCall(backend).send { try await $0.applyTaskChanges(runnerId: runnerId, changes: changes, undo: undo) }
            if closed {
                if case let .failure(problem) = result { lost(problem.why) }
                return
            }
            talk.settle(result)
            said()
        }
    }

    /// Something came back: the minute starts again, and VoiceOver reads it.
    private func said() {
        touched = .now
        guard let turn = talk.turns.last else { return }
        let words = LibrarianTalk.pieces(turn.said).map { piece in
            switch piece {
            case let .words(words): words
            case let .task(_, title): title
            }
        }.joined()
        UIAccessibility.post(notification: .announcement, argument: turn.problem ?? words)
    }
}

/// The button at the top of an open task.
struct LibrarianButton: View {
    let isOpen: Bool
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            // Not a Label: a List spreads its icon and words apart.
            HStack(spacing: 6) {
                Image(systemName: "books.vertical").foregroundStyle(.tint)
                Text("Ask librarian")
            }
            .font(.subheadline.weight(.medium))
            .padding(.horizontal, 12)
            .frame(minHeight: 36)
            .background(Color(.tertiarySystemFill), in: shape)
            .overlay { if isOpen { shape.strokeBorder(Color.accentColor, lineWidth: 1.5) } }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(isOpen ? "Closes the librarian’s box" : "Opens a box to ask about this task, or say what to change")
    }

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 10, style: .continuous) }
}

struct TaskLibrarianBox: View {
    @Bindable var session: LibrarianSession
    let dictation: Dictation
    let reach: LibrarianReach
    /// The task an answer names, as it is now; nil once it's gone.
    let findTask: (String) -> PhoneTask?
    let openTask: (String) -> Void
    let close: () -> Void
    @Environment(\.scenePhase) private var scenePhase
    @FocusState private var focused: Bool
    @State private var turnsHeight: CGFloat = 0
    @ScaledMetric private var turnsMax: CGFloat = 280

    private var hearing: Bool { dictation.isListening || dictation.isTranscribing }
    private var canAsk: Bool { session.typed && !session.talk.isBusy && !hearing && reach == .yes && !tooLong }
    private var tooLong: Bool { session.text.utf16.count > LibrarianTalk.textMax }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !session.talk.turns.isEmpty { turns }
            HStack(alignment: .bottom, spacing: 2) {
                field
                Button(action: close) {
                    Image(systemName: "xmark")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Color.secondary)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Close the librarian’s box")
            }
            if let why = reach.why { problem(why) }
            if tooLong { problem("Keep it to 1,000 characters or fewer.") }
            DictationNotes(dictation: dictation)
        }
        .buttonStyle(.borderless)
        .padding(.leading, 12)
        .padding(.trailing, 2)
        .padding(.vertical, 8)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .onAppear {
            Dictation.prepare()
            if session.talk.turns.isEmpty, reach == .yes { focused = true }
        }
        .onDisappear { dictation.close() }
        .task { await closeOnceQuiet() }
    }

    private var turns: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                ForEach(Array(session.talk.turns.enumerated()), id: \.offset) { ix, turn in
                    LibrarianTurnView(turn: turn, newest: ix == session.talk.turns.count - 1, session: session, canPress: reach == .yes, findTask: findTask)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { turnsHeight = $0 }
        }
        .defaultScrollAnchor(.bottom)
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: min(turnsHeight, turnsMax))
        .padding(.top, 4)
        .padding(.trailing, 10)
        .environment(\.openURL, OpenURLAction { url in
            guard url.scheme == "task" else { return LinkGate.shared.decide(url) }
            openTask(String(url.absoluteString.dropFirst("task:".count)))
            return .handled
        })
    }

    private var field: some View {
        HStack(alignment: .bottom, spacing: 0) {
            TextField("Ask, or say what to change", text: $session.text, axis: .vertical)
                .lineLimit(1...5)
                .focused($focused)
                .font(.body)
                .padding(.leading, 12)
                .padding(.vertical, 11)
                .accessibilityLabel("Ask about this task, or say what to change")
            if session.typed, !hearing {
                Button {
                    focused = false
                    session.ask()
                } label: {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.title2)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .disabled(!canAsk)
                .accessibilityLabel("Ask the librarian")
            } else {
                DictateButton(text: $session.text, dictation: dictation) {
                    Image(systemName: "mic")
                        .font(.body)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(dictation.isListening ? "Stop dictating" : "Dictate")
            }
        }
        .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func problem(_ why: String) -> some View { LibrarianProblemLine(why: why).padding(.trailing, 10) }

    /// Looked at every 5 seconds, as the Mac does. Away from the app isn't
    /// quiet, so the minute starts again on coming back; nor is VoiceOver,
    /// which may still be reading it.
    private func closeOnceQuiet() async {
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled else { return }
            let inFront = scenePhase == .active && !UIAccessibility.isVoiceOverRunning
            if !inFront || hearing { session.touched = .now }
            if session.talk.closesItself(typed: session.typed || hearing, inFront: inFront, quietFor: Date.now.timeIntervalSince(session.touched)) {
                close()
                return
            }
        }
    }
}

private struct LibrarianProblemLine: View {
    let why: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "exclamationmark.triangle").foregroundStyle(Look.needsYou).accessibilityHidden(true)
            Text(why).fixedSize(horizontal: false, vertical: true)
        }
        .font(.subheadline)
    }
}

/// One question and its answer. `newest`: its buttons can be pressed.
private struct LibrarianTurnView: View {
    let turn: LibrarianTalk.Turn
    let newest: Bool
    let session: LibrarianSession
    let canPress: Bool
    let findTask: (String) -> PhoneTask?

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(turn.asked).foregroundStyle(.secondary)
            if !turn.said.isEmpty { Text(answer).textSelection(.enabled) }
            if let why = turn.problem { LibrarianProblemLine(why: why) }
            if newest { presses }
        }
        .font(.subheadline)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Its words, with each task it names as a link that opens it.
    private var answer: AttributedString {
        LibrarianTalk.pieces(turn.said).reduce(into: AttributedString()) { out, piece in
            switch piece {
            case let .words(words): out += AttributedString(words)
            case let .task(id, title):
                let task = findTask(id)
                var part = AttributedString(task.map { "#\($0.number) \($0.title)" } ?? title)
                if task != nil {
                    part.link = URL(string: "task:\(id)")
                    part.font = .subheadline.weight(.medium)
                }
                out += part
            }
        }
    }

    @ViewBuilder private var presses: some View {
        switch turn.step {
        case .said: EmptyView()
        case .asking: working("Looking…")
        case .puttingBack: working("Putting it back…")
        case .changed:
            button("Undo") { session.undo() }
                .accessibilityHint("Puts it back as it was")
        case let .offering(offers): choices(offers, going: nil)
        case let .making(offers, at): choices(offers, going: at)
        }
    }

    private func choices(_ offers: [LibrarianOffer], going: Int?) -> some View {
        FlowLayout(spacing: 8) {
            ForEach(Array(offers.enumerated()), id: \.offset) { at, offer in
                button(offer.label, going: going == at) { session.press(at) }.disabled(going != nil)
            }
            if going == nil {
                Button { session.leave() } label: {
                    Text("Leave it").foregroundStyle(Color.secondary).padding(.horizontal, 10).frame(minHeight: 44).contentShape(Rectangle())
                }
                .accessibilityHint("Leaves everything as it is")
            }
        }
    }

    private func button(_ title: String, going: Bool = false, press: @escaping () -> Void) -> some View {
        Button(action: press) {
            HStack(spacing: 6) {
                Text(title).fontWeight(.medium)
                if going { ProgressView().controlSize(.small) }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .disabled(!canPress)
    }

    private func working(_ words: String) -> some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(words).foregroundStyle(.secondary)
        }
        .frame(minHeight: 30)
        .accessibilityElement(children: .combine)
    }
}
