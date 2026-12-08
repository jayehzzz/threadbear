import SwiftUI
import ThreadbearKit

/// What a finished turn needs from Mike (its end_turn asks, backend API 14),
/// under the reply, as the Mac's Needs you card: each ask as one paragraph,
/// its links, and its likely answers as buttons. With one ask a tap sends
/// it; with several he picks, then sends. Add details under the answers goes
/// with the picks, after them, as the Mac's message box does; the composer
/// sends the picks along with what's typed there too.
struct AsksCard: View {
    let asks: [PhoneAsk]
    @Binding var picks: [Int: Int]
    @Binding var note: String
    /// Its answer is on its way: spinning, and nothing more to press.
    var busy: Bool
    var send: () -> Void
    /// Goes up with each pick, for its tick. Not the picks themselves, which a
    /// new card clears.
    @State private var pickTaps = 0
    @State private var sendTaps = 0
    /// The thread's own link handling, so a `thread:<id>` link (an ask whose
    /// step is in another thread) opens that thread rather than nothing.
    @Environment(\.threadLink) private var threadLink

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ForEach(Array(asks.enumerated()), id: \.offset) { index, ask in
                askView(ask, index: index)
            }
            // Under the answers, so a tap on one (a single ask's tap sends) takes it along.
            if asks.contains(where: { $0.ticked != true && !$0.choices.isEmpty }) {
                TextField(asks.count == 1 ? "Add details, then pick an answer" : "Add details", text: $note, axis: .vertical)
                    .lineLimit(1...6)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(Color(.tertiarySystemBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .disabled(busy)
            }
            if asks.count > 1, !picks.isEmpty {
                Button {
                    sendTaps += 1
                    send()
                } label: {
                    Text("Send").frame(maxWidth: .infinity).spinning(busy, tint: .white)
                }
                .buttonStyle(.borderedProminent)
                .allowsHitTesting(!busy)
            }
        }
        .padding()
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .sensoryFeedback(.selection, trigger: pickTaps)
        .sensoryFeedback(.impact(weight: .light), trigger: sendTaps)
    }

    private func askView(_ ask: PhoneAsk, index: Int) -> some View {
        let ticked = ask.ticked == true
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if ticked {
                    Image(systemName: "checkmark.circle.fill").foregroundStyle(.secondary)
                } else if asks.count > 1 {
                    Text("\(index + 1).").foregroundStyle(.secondary)
                }
                MarkdownText(ask.paragraph)
                    .textSelection(.enabled)
                    .foregroundStyle(ticked ? .secondary : .primary)
            }
            if !ticked, ask.hasNotes {
                // Each answer says what it does: rows, the note under its
                // label, as the Mac draws them; links in a row above.
                if !(ask.links ?? []).isEmpty {
                    FlowLayout(spacing: 8) { links(ask) }.controlSize(.small)
                }
                // One grouped block, as a Settings list: hairlines between
                // rows rather than a capsule each. Capsules on two-line rows
                // came out as fat grey pills (Mike, 16 Nov, picked this one).
                VStack(spacing: 0) {
                    ForEach(Array(ask.choices.enumerated()), id: \.offset) { choice, label in
                        if choice > 0 { Divider().padding(.leading, 14) }
                        choiceRow(label, note: ask.note(choice) ?? "", index: index, choice: choice, suggested: ask.suggestedIndex == choice)
                    }
                }
                .background(Color(.tertiarySystemBackground))
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            } else if !ticked, !(ask.links ?? []).isEmpty || !ask.choices.isEmpty {
                FlowLayout(spacing: 8) {
                    links(ask)
                    ForEach(Array(ask.choices.enumerated()), id: \.offset) { choice, label in
                        choiceButton(label, index: index, choice: choice, suggested: ask.suggestedIndex == choice)
                    }
                }
                .controlSize(.small)
            }
        }
    }

    @ViewBuilder private func links(_ ask: PhoneAsk) -> some View {
        ForEach(ask.links ?? [], id: \.url) { link in
            if let url = URL(string: link.url) {
                // Plain accent text, so it doesn't read as one of the answers.
                Link(destination: url) {
                    Label(link.title, systemImage: "arrow.up.right")
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color.accentColor)
                .environment(\.openURL, OpenURLAction { threadLink($0, nil) })
            }
        }
    }

    /// The muted gold of the Mac's "Recommended" star.
    static let recommendedStar = Color(red: 0.86, green: 0.70, blue: 0.33)

    private func tap(index: Int, choice: Int) {
        guard !busy else { return }
        if asks.count == 1 {
            // The only one, so the tap sends it: it goes blue and spins.
            sendTaps += 1
            picks = [index: choice]
            send()
        } else {
            pickTaps += 1
            picks[index] = picks[index] == choice ? nil : choice
        }
    }

    /// A row of the grouped list: the answer, then what it does, and a
    /// chevron (a spinner while it's on its way). Picked, it fills blue.
    private func choiceRow(_ label: String, note: String, index: Int, choice: Int, suggested: Bool) -> some View {
        let picked = picks[index] == choice
        let sending = picked && busy && asks.count == 1
        return Button {
            tap(index: index, choice: choice)
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 4) {
                        Text(label).fontWeight(.semibold)
                        // The agent's pick: a small gold star and "Recommended", as on the Mac.
                        if suggested && !picked {
                            Image(systemName: "star.fill").font(.system(size: 9)).foregroundStyle(Self.recommendedStar)
                                .padding(.leading, 2)
                            Text("Recommended").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Text(note).font(.footnote).foregroundStyle(picked ? .white.opacity(0.85) : .secondary)
                        .multilineTextAlignment(.leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Group {
                    if sending {
                        ProgressView().controlSize(.small).tint(.white)
                    } else if picked {
                        Image(systemName: "checkmark").fontWeight(.semibold)
                    } else {
                        Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                    }
                }
                .frame(width: 18)
            }
            .foregroundStyle(picked ? Color.white : Color.primary)
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(picked ? Color.accentColor : .clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowPressStyle())
        // A picked one keeps its colour, so it's clear which is on its way;
        // the rest fade.
        .opacity(busy && !picked ? 0.4 : 1)
        .allowsHitTesting(!busy)
        .accessibilityAddTraits(picked ? .isSelected : [])
    }

    /// The short answers (no notes): small chips that wrap.
    private func choiceButton(_ label: String, index: Int, choice: Int, suggested: Bool) -> some View {
        let picked = picks[index] == choice
        return Button {
            tap(index: index, choice: choice)
        } label: {
            HStack(spacing: 4) {
                // The agent's own pick, as the Mac marks it.
                if suggested && !picked { Image(systemName: "star.fill").imageScale(.small).foregroundStyle(Self.recommendedStar).accessibilityLabel("Recommended") }
                Text(label).spinning(picked && busy && asks.count == 1, tint: .white)
            }
        }
        .buttonStyle(picked ? AnyButtonStyle(.borderedProminent) : AnyButtonStyle(.bordered))
        .tint(picked ? .accentColor : .primary)
        // A picked one keeps its colour, so it's clear which is on its way.
        .disabled(busy && !picked)
        .allowsHitTesting(!busy)
    }
}

/// A list row's press: a grey wash while the finger's down, as a Settings
/// row does, instead of the bordered button's dimming.
private struct RowPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .overlay(Color.primary.opacity(configuration.isPressed ? 0.08 : 0))
    }
}

/// Under a finished turn that needs nothing, as the Mac's Done card:
/// Done and Archive on one line, then the agent's suggested follow-ups
/// (end_turn's `next`) under "Or carry on". A tap ticks one (again
/// unticks it), so he can pick several, as on the Mac (30 Oct); Send on
/// the card sends them, and the composer's Send takes them with what's
/// typed. What the runner found still open (loose ends) goes between,
/// under "Still open", or "Coming back" when it's only booked check-ins,
/// as on the Mac: plain lines, and a thread one opens that thread.
struct DoneCard: View {
    let next: [String]
    var nextPick: String? = nil
    var nextSuggested: Int? = nil
    var looseEnds: [PhoneLooseEnd] = []
    var openThread: @MainActor (String) -> Void = { _ in }
    @Binding var picked: Set<Int>
    /// The ticked ones are on their way: Send spins, and nothing more to press.
    var busy: Bool
    /// An archived thread's card offers the way back instead of Archive.
    var archived = false
    var send: () -> Void
    var archive: () -> Void
    @State private var tickTaps = 0
    @State private var sendTaps = 0

    private var pickOne: Bool { nextPick == "one" && next.count > 1 }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Done", systemImage: "checkmark.circle")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.secondary)
                Spacer()
                Button(action: archive) {
                    Image(systemName: archived ? "tray.and.arrow.up" : "archivebox")
                }
                .buttonStyle(.bordered)
                .tint(.secondary)
                .controlSize(.small)
                .accessibilityLabel(archived ? "Back to the inbox" : "Archive")
            }
            if !looseEnds.isEmpty { looseEndsList }
            if !next.isEmpty {
                Text(pickOne ? "Or pick one" : "Or carry on").font(.footnote).foregroundStyle(.secondary)
                ForEach(Array(next.enumerated()), id: \.offset) { index, step in
                    let ticked = picked.contains(index)
                    let suggested = pickOne && nextSuggested == index
                    Button {
                        tickTaps += 1
                        if ticked {
                            picked.remove(index)
                        } else if pickOne {
                            picked = [index]
                        } else {
                            picked.insert(index)
                        }
                    } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Image(systemName: ticked ? (pickOne ? "largecircle.fill.circle" : "checkmark.circle.fill") : "circle")
                                .foregroundStyle(ticked ? Color.accentColor : .secondary)
                                .contentTransition(.symbolEffect(.replace))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(step).multilineTextAlignment(.leading)
                                if suggested {
                                    HStack(spacing: 3) {
                                        Image(systemName: "star.fill").font(.system(size: 9)).foregroundStyle(AsksCard.recommendedStar)
                                        Text("Recommended").font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                    .accessibilityAddTraits(ticked ? .isSelected : [])
                }
                if !picked.isEmpty {
                    Button {
                        sendTaps += 1
                        send()
                    } label: {
                        Text("Send").frame(maxWidth: .infinity).spinning(busy, tint: .white)
                    }
                    .buttonStyle(.borderedProminent)
                    .allowsHitTesting(!busy)
                }
            }
        }
        .padding(12)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .sensoryFeedback(.selection, trigger: tickTaps)
        .sensoryFeedback(.impact(weight: .light), trigger: sendTaps)
    }

    /// Open ones first, then the check-ins, each with its time.
    private var looseEndsList: some View {
        let ordered = looseEnds.filter { !$0.isBooked } + looseEnds.filter(\.isBooked)
        return VStack(alignment: .leading, spacing: 6) {
            Text(looseEnds.contains { !$0.isBooked } ? "Still open" : "Coming back")
                .font(.footnote).foregroundStyle(.secondary)
            ForEach(Array(ordered.enumerated()), id: \.offset) { _, end in
                let row = HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Image(systemName: end.isBooked ? "clock" : "exclamationmark.circle")
                        .foregroundStyle(end.isBooked ? Color.secondary : Color.orange)
                        .accessibilityLabel(end.isBooked ? "Booked" : "Still open")
                    Text(Self.line(end)).multilineTextAlignment(.leading)
                        .foregroundStyle(end.threadId != nil ? Color.accentColor : Color.primary)
                    Spacer(minLength: 0)
                }
                if let id = end.threadId {
                    Button { openThread(id) } label: { row.contentShape(Rectangle()) }
                        .buttonStyle(.plain)
                } else {
                    row
                }
            }
        }
    }

    /// "Fri 13 Nov, 9:30 am: the check-in" for a booked one, else its text.
    static func line(_ end: PhoneLooseEnd) -> String {
        guard end.isBooked, let at = end.at, let when = ISO8601DateFormatter.fractional.date(from: at) ?? ISO8601DateFormatter().date(from: at) else { return end.text }
        return "\(when.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated).hour().minute())): \(end.text)"
    }
}

private extension ISO8601DateFormatter {
    /// The runner's ISO times, with milliseconds.
    static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}

/// A finished turn's work, folded into one line that opens to it, as the
/// Mac shows it. The reply sits under it, outside the fold.
struct WorkedView: View {
    let worked: WorkedTurn

    var body: some View {
        DisclosureGroup {
            WorkedItems(worked: worked)
                .padding(.top, 6)
        } label: {
            Text(worked.title)
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
        .tint(.secondary)
    }
}

/// "6 min later · Mine the repo finished": a thin rule with the wait in the
/// middle, before a turn the agent started by itself (TurnGap). Quiet, like
/// a chat app's day divider, as on the Mac.
/// "Moved to alex@example.org: mike@example.net hit its 5-hour limit, back
/// at 11:30 am.": the runner's line when a thread's login ran out and it
/// moved to another or is waiting for room. Quiet and centred, as on the
/// Mac, and on as many lines as it needs.
struct LoginNoteView: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.caption)
            .foregroundStyle(.tertiary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 2)
    }
}

struct GapView: View {
    let gap: TurnGap

    var body: some View {
        HStack(spacing: 10) {
            rule
            Text(gap.label)
                .font(.caption)
                .foregroundStyle(.tertiary)
                .lineLimit(1)
                .truncationMode(.tail)
                .layoutPriority(1)
            rule
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private var rule: some View {
        Rectangle()
            .fill(.quaternary)
            .frame(height: 1 / UIScreen.main.scale)
            .frame(minWidth: 24)
    }
}

/// What a turn's working is made of, in its fold or a work: link's sheet.
struct WorkedItems: View {
    let worked: WorkedTurn

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(worked.items) { item in
                switch item {
                case let .message(message):
                    if message.role == .assistant {
                        MarkdownText(message.text, seq: message.seq)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .step(message.seq)
                    } else {
                        MessageView(message: message, folds: message.folds)
                    }
                case let .tools(run): ToolRunView(items: run)
                case let .worked(inner): WorkedView(worked: inner)
                case let .gap(gap): GapView(gap: gap)
                case let .note(note): LoginNoteView(text: note.text)
                }
            }
        }
    }
}

/// Buttons that wrap onto the next line when they don't fit.
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(proposal.width ?? .infinity, subviews)
        let width = rows.map { $0.width }.max() ?? 0
        let height = rows.reduce(0) { $0 + $1.height } + spacing * CGFloat(max(0, rows.count - 1))
        return CGSize(width: proposal.width ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(bounds.width, subviews) {
            var x = bounds.minX
            for i in row.indexes {
                let size = subviews[i].sizeThatFits(.init(width: bounds.width, height: nil))
                subviews[i].place(at: CGPoint(x: x, y: y), proposal: .init(width: min(size.width, bounds.width), height: size.height))
                x += min(size.width, bounds.width) + spacing
            }
            y += row.height + spacing
        }
    }

    private struct Row { var indexes: [Int] = []; var width: CGFloat = 0; var height: CGFloat = 0 }

    private func arrange(_ maxWidth: CGFloat, _ subviews: Subviews) -> [Row] {
        var rows: [Row] = []
        var row = Row()
        for (i, view) in subviews.enumerated() {
            let size = view.sizeThatFits(.init(width: maxWidth, height: nil))
            let width = min(size.width, maxWidth)
            if !row.indexes.isEmpty, row.width + spacing + width > maxWidth {
                rows.append(row)
                row = Row()
            }
            row.width += (row.indexes.isEmpty ? 0 : spacing) + width
            row.height = max(row.height, size.height)
            row.indexes.append(i)
        }
        if !row.indexes.isEmpty { rows.append(row) }
        return rows
    }
}
