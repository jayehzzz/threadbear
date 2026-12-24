import SwiftUI
import ThreadbearKit

/// The email or message that woke a thread, as whoever sent it wrote it:
/// their initials with the app's mark on the corner, their words in a bubble
/// on the left, and its link under it. The Mac's rows/person_wait.rs (Mike's
/// pick A, 22 Dec 2026). "Not it, keep waiting" is only on the Mac
/// (runner/src/parity.ts).
struct WokenByRow: View {
    let message: PhoneMessage
    /// Its agent (Codex) only starts on it once Mike writes.
    let unread: Bool
    @Environment(\.threadLink) private var threadLink

    var body: some View {
        if let by = WokenBy(message.reply) {
            HStack(alignment: .top, spacing: 10) {
                face(by)
                VStack(alignment: .leading, spacing: 6) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(by.from).font(.footnote.weight(.semibold))
                            Text(NotePill.time(WokenBy.time(message.reply?.at) ?? message.at)).font(.caption).foregroundStyle(.secondary)
                        }
                        // Verbatim: a stranger's words are never Markdown.
                        if let subject = by.subject { Text(verbatim: subject).fontWeight(.semibold) }
                        if let text = by.text { Text(verbatim: text) }
                        if by.subject == nil, by.text == nil { Text(WokenBy.noWords).foregroundStyle(.secondary) }
                    }
                    .textSelection(.enabled)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    if let link = by.link {
                        Link(destination: link.url) {
                            Label(link.label, systemImage: "arrow.up.right")
                        }
                        .font(.footnote)
                        .buttonStyle(.plain)
                        .foregroundStyle(Color.accentColor)
                        .environment(\.openURL, OpenURLAction { threadLink($0, nil) })
                        .accessibilityHint(link.url.absoluteString)
                    }
                    if unread {
                        Text("Its agent reads this when you write.").font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 24)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func face(_ by: WokenBy) -> some View {
        // hsl(hue, 48%, 46%), as on the Mac.
        Text(by.initials)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: 32, height: 32)
            .background(Color(hue: Double(by.hue) / 360, saturation: 0.649, brightness: 0.681), in: Circle())
            .overlay(alignment: .bottomTrailing) {
                Image(systemName: symbol(by))
                    .font(.system(size: 8, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 16, height: 16)
                    .background(Color(.systemBackground), in: Circle())
                    .offset(x: 4, y: 4)
            }
            .accessibilityHidden(true)
    }

    private func symbol(_ by: WokenBy) -> String {
        guard let app = by.app else { return "envelope.fill" }
        return app.lowercased() == "slack" ? "number" : "bubble.left.fill"
    }
}
