import SwiftUI

/// What takes the bottom of the screen while dictating, in a thread's reply
/// box and the new thread sheet alike: a tall waveform with the time so far,
/// and under it a Stop the full width of the screen, so a thumb can't miss it
/// (Mike picked this over a tall card and a recording sheet, 18 Dec; the old
/// 40pt bar squeezed the stop off to the side). Once stopped, Whisper typing
/// it out in its place.
struct DictationDrawer: View {
    let dictation: Dictation
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AccessibilityFocusState private var stopFocused: Bool

    var body: some View {
        VStack(spacing: 12) {
            if dictation.isTranscribing {
                // Not a disabled Stop: that dims it past reading.
                HStack(spacing: 12) {
                    ProgressView()
                    Text(WhisperModel.shared.loading ? "Getting Whisper ready" : "Typing it out")
                        .font(.headline).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, minHeight: 56 + 12 + 56)
                .accessibilityElement(children: .combine)
            } else {
                TimelineView(.periodic(from: .now, by: 1.0 / 15)) { context in
                    HStack(spacing: 12) {
                        Waveform(levels: dictation.level.shown, animated: !reduceMotion)
                            .accessibilityHidden(true)
                        Text(elapsed(at: context.date))
                            .font(.headline)
                            .monospacedDigit()
                            .accessibilityLabel("Dictating, \(elapsed(at: context.date))")
                    }
                }
                .foregroundStyle(.red)
                .frame(minHeight: 56)

                Button { dictation.finish() } label: {
                    Label("Stop", systemImage: "stop.fill")
                        .font(.title3.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 56)
                        .foregroundStyle(.white)
                        .background(Color.red, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Stop dictating")
                .accessibilityFocused($stopFocused)
            }
        }
        .padding(14)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .onAppear {
            // Talking, not typing: the keyboard would push the drawer up the
            // screen and leave little room for the words.
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            stopFocused = true
        }
    }

    private func elapsed(at now: Date) -> String {
        let seconds = Int(now.timeIntervalSince(dictation.startedAt ?? now))
        return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }
}

/// The mic's last moments as bars spread across the width they're given.
private struct Waveform: View {
    let levels: [Float]
    var animated = true

    var body: some View {
        HStack(alignment: .center, spacing: 0) {
            ForEach(Array(levels.enumerated()), id: \.offset) { index, value in
                if index > 0 { Spacer(minLength: 3) }
                Capsule().frame(width: 4, height: 4 + CGFloat(value) * 50)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 56)
        .animation(animated ? .linear(duration: 1.0 / 15) : nil, value: levels)
    }
}
