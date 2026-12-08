import SwiftUI
import ThreadbearKit

/// Another lab's review as a quiet row over its turn's reply, as the Mac
/// draws it (desktop/gpui/src/rows/lab_review.rs) and the website does: who
/// reviewed and how it came out, folded to that one line until tapped, then
/// each finding with what was done about it and a line to the review's
/// thread. A review with no findings doesn't open: its line goes straight to
/// the review's thread. Folded since 28 Nov 2026, open findings too: nine
/// unanswered ones ran a screen tall over the reply. The words are LabReviewText's.
struct ReviewRow: View {
    let review: PhoneLabReview
    let openThread: (String) -> Void
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if review.findings.isEmpty {
                Button {
                    openThread(review.threadId)
                } label: {
                    heading
                }
                .buttonStyle(.plain)
                .disabled(review.threadId.isEmpty)
                .accessibilityHint("Opens the review's thread")
            } else {
                Button {
                    withAnimation(.snappy(duration: 0.2)) { open.toggle() }
                } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 3) {
                        heading
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(open ? 90 : 0))
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint(open ? "Hides the findings" : "Shows every finding")
            }
            if open {
                ForEach(review.findings) { finding in
                    let (kind, _) = LabReviewText.outcome(finding)
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: symbol(kind))
                            .font(.footnote)
                            .foregroundStyle(color(kind))
                            .frame(width: 16)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(finding.claim)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                            Text(LabReviewText.detail(finding))
                                .font(.caption)
                                .foregroundStyle(.tertiary)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
                if !review.threadId.isEmpty {
                    Button("Open the review's thread") { openThread(review.threadId) }
                        .buttonStyle(.plain)
                        .font(.footnote)
                        .foregroundStyle(.tertiary)
                        .padding(.leading, 24)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 2)
    }

    private var heading: some View {
        Text(LabReviewText.heading(review))
            .font(.footnote)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.leading)
    }

    // The Mac's marks, in SF Symbols.
    private func symbol(_ kind: LabReviewText.Outcome) -> String {
        switch kind {
        case .fixed: "checkmark.circle"
        case .disputed: "exclamationmark.bubble"
        case .left: "person.crop.circle"
        case .parked: "minus.circle"
        case .none: "circle"
        }
    }

    private func color(_ kind: LabReviewText.Outcome) -> Color {
        switch kind {
        case .fixed: .green
        case .disputed: .orange
        case .left: .accentColor
        case .parked, .none: .secondary
        }
    }
}
