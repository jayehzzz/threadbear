import SwiftUI
import ThreadbearKit

/// A running council's stage bar at the bottom of its thread
/// (ThreadbearKit's PhoneCouncil): the stage it's at, a line per model, the
/// minutes so far, and Finish now and Stop, which send `/council finish` and
/// `/council stop` as typing them would. A press shows at once and takes no
/// more taps until the row shows it took.
struct CouncilBarView: View {
    let council: PhoneCouncil
    /// Sends the press's message; false when it couldn't go.
    let send: (PhoneCouncil.Press) async -> Bool
    @State private var pressed: (press: PhoneCouncil.Press, startedAt: String)?

    private var standing: PhoneCouncil.Press? {
        guard let pressed, pressed.startedAt == council.startedAt, !PhoneCouncil.taken(pressed.press, by: council) else { return nil }
        return pressed.press
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            steps
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(council.models.enumerated()), id: \.offset) { _, model in
                    HStack(spacing: 6) {
                        Circle()
                            .fill(model.active ? Color.orange : model.out ? Color.red : Color.green)
                            .frame(width: 8, height: 8)
                        Text(model.status).lineLimit(1)
                    }
                }
            }
            .font(.footnote)
            .foregroundStyle(.secondary)
            HStack(spacing: 8) {
                TimelineView(.periodic(from: .now, by: 20)) { context in
                    Text(council.pendingWords(standing) ?? council.soFar(now: context.date))
                        .font(.footnote)
                        .foregroundStyle(.tertiary)
                }
                Spacer(minLength: 0)
                if council.canFinish || standing == .finish {
                    button("Finish now", .finish, hint: PhoneCouncil.finishTip)
                }
                button("Stop", .stop, hint: PhoneCouncil.stopTip)
            }
        }
        .padding(12)
        .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(.quaternary))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Council progress")
    }

    private var steps: some View {
        let marks = council.marks
        return HStack(spacing: 0) {
            ForEach(marks.indices, id: \.self) { i in
                if i > 0 {
                    Rectangle()
                        .fill(marks[i] == .ahead ? AnyShapeStyle(.quaternary) : AnyShapeStyle(Color.green))
                        .frame(height: 2)
                        .frame(minWidth: 6)
                        .padding(.horizontal, 5)
                }
                HStack(spacing: 4) {
                    Circle()
                        .strokeBorder(marks[i] == .ahead ? AnyShapeStyle(.tertiary) : AnyShapeStyle(marks[i] == .now ? Color.orange : Color.green), lineWidth: 2)
                        .background(Circle().fill(marks[i] == .ahead ? Color.clear : marks[i] == .now ? Color.orange : Color.green))
                        .frame(width: 10, height: 10)
                    Text(council.label(i))
                        .fontWeight(marks[i] == .now ? .semibold : .regular)
                        .foregroundStyle(marks[i] == .now ? AnyShapeStyle(.primary) : marks[i] == .done ? AnyShapeStyle(.secondary) : AnyShapeStyle(.tertiary))
                        .lineLimit(1)
                        .fixedSize()
                }
            }
        }
        .font(.caption)
    }

    private func button(_ title: String, _ press: PhoneCouncil.Press, hint: String) -> some View {
        Button(title) {
            pressed = (press, council.startedAt)
            Task {
                if await !send(press) { pressed = nil }
            }
        }
        .font(.footnote)
        .buttonStyle(.bordered)
        .controlSize(.small)
        .disabled(standing != nil)
        .accessibilityHint(hint)
    }
}
