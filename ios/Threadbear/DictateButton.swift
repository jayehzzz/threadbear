import SwiftUI

/// The mic, for the new thread sheet and a thread's reply box: tap, talk, tap
/// again, and the words go on the end of what's typed. The first tap asks
/// which engine. Whoever shows it owns the `Dictation`, so it can hold Send
/// while Whisper's still typing out and stop the mic when the box goes away.
struct DictateButton<Idle: View>: View {
    @Binding var text: String
    let dictation: Dictation
    /// Its colour when it isn't listening; the accent if nil.
    var idleTint: Color? = nil
    /// How the button looks when it isn't listening.
    @ViewBuilder var idle: () -> Idle
    @State private var askEngine = false
    private var whisperModel: WhisperModel { .shared }

    var body: some View {
        // While it's hearing, the DictationDrawer at the bottom of the screen
        // shows it and has the Stop; the mic just turns red.
        Button(action: toggle) { idle() }
            .tint(dictation.isListening ? .red : idleTint)
            .disabled(dictation.isTranscribing)
            .confirmationDialog("Dictate with", isPresented: $askEngine, titleVisibility: .visible) {
                Button("Whisper, \(WhisperModel.sizeText) download") { choose(.whisper) }
                Button("Apple's dictation") { choose(.apple) }
            } message: {
                Text("Whisper's more accurate and runs on this phone. Change it in Settings.")
            }
    }

    private func toggle() {
        if dictation.isListening { dictation.finish(); return }
        guard let engine = DictationEngine.chosen else { askEngine = true; return }
        // A download stopped by the app being swiped away picks up again.
        if engine == .whisper, !whisperModel.complete, whisperModel.progress == nil { whisperModel.download() }
        listen()
    }

    private func choose(_ engine: DictationEngine) {
        DictationEngine.chosen = engine
        if engine == .whisper { whisperModel.download() }
        listen()
    }

    /// Adds to what's typed, after a space.
    private func listen() {
        let before = text.isEmpty || text.hasSuffix(" ") || text.hasSuffix("\n") ? text : text + " "
        Task { await dictation.start { text = before + $0 } }
    }
}

/// Why the mic won't start, and Whisper's download, under the mic's box.
struct DictationNotes: View {
    let dictation: Dictation
    private var whisperModel: WhisperModel { .shared }

    var body: some View {
        if let problem = dictation.problem {
            Text(problem).font(.footnote).foregroundStyle(.secondary)
        }
        if DictationEngine.chosen == .whisper, !whisperModel.installed, let progress = whisperModel.progress {
            ProgressView(value: progress) {
                Text("Downloading Whisper. Apple's dictation until then.").font(.footnote).foregroundStyle(.secondary)
            }
        }
    }
}
