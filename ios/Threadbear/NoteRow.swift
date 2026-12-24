import SwiftUI
import ThreadbearKit

/// A system note, the wait before a turn the agent started by itself, or a
/// schedule's message to the thread: a pill on a thin line across the column, with
/// the kind's icon in its colour, a bold headline, a few quieter words and
/// the time. Tapped, the line bends down round a box under the pill holding
/// the whole sentence (a schedule's message as a reply's words) and what it
/// names, side by side. It springs open with
/// a little overshoot, the words fade in after it, and the icon gives a
/// small rock (a warning shakes); Reduce Motion just opens it.
///
/// Mike picked the design for the Mac on 18 Dec 2026
/// (~/dev/me/misc/notes-mockups/l3-facts-row.html); this is the Mac's
/// desktop/gpui/src/rows/note.rs, with the buttons the phone has somewhere
/// to go for (Wake now, Should've shown me, Move to…: `NoteButton`) bottom right of
/// the box. Before, a note was a line of small grey centred words. What
/// the pill says is `NotePill`'s, in ThreadbearKit.
struct NoteRow: View {
    let pill: NotePill
    var at: Date?
    /// The message's seq, for a schedule's: which upload a picture in it means.
    var seq: Int?
    /// Bottom right of the opened box, and what tapping one does.
    var buttons: [NoteButton] = []
    var act: (NoteButton) -> Void = { _ in }
    @Environment(\.pushThread) private var pushThread
    @State private var open = NoteRow.startOpen
    @State private var measured: CGFloat = 0

    /// `-ThreadbearNotesOpen`: every note that opens starts open, for
    /// screenshots.
    private static let startOpen = ProcessInfo.processInfo.arguments.contains("-ThreadbearNotesOpen")

    init(pill: NotePill, at: Date? = nil, seq: Int? = nil) {
        self.pill = pill
        self.at = at
        self.seq = seq
    }

    /// A schedule's message to the thread: "Scheduled message" in blue,
    /// opening into the box with the message in it (the Mac's
    /// `schedule_message_pill`; Mike, 19 Dec 2026, option A of review
    /// 8e97aa7f).
    init(scheduled message: PhoneMessage) {
        self.init(pill: NotePill(scheduled: message), at: message.at, seq: message.seq)
    }

    /// A note row (role `note`): its runner's card, or its sentence read.
    init(note: PhoneMessage) {
        self.init(pill: NotePill(note: note), at: note.at)
    }

    /// A note row with buttons in its box (`NoteButton.buttons`).
    init(note: PhoneMessage, buttons: [NoteButton], act: @escaping (NoteButton) -> Void) {
        self.init(note: note)
        self.buttons = buttons
        self.act = act
    }

    /// "6 min later · Mine the repo finished", at the time it woke.
    init(gap: TurnGap) {
        self.init(pill: NotePill(gap: gap), at: gap.to)
    }

    var body: some View {
        let shown = pill.opens && open
        NoteFrame(pill: pill, seq: seq, time: at.map { NotePill.time($0) }, opens: pill.opens,
                  buttons: buttons, act: act,
                  open: shown, progress: shown ? 1 : 0, measured: measured,
                  measure: { if abs($0 - measured) > 0.5 { measured = $0 } },
                  press: {
                      if let started = pill.startedThreadId { pushThread(started) } else { withAnimation(Juice.note) { open.toggle() } }
                  })
    }
}

/// The note's colours: the kind's tint, the line and the pill's edge.
enum NoteStyle {
    static func tint(_ pill: NotePill) -> Color {
        if pill.warning { return dynamic(0xFFB340, 0xB06D00) }
        return switch pill.kind {
        case .hibernate, .schedule: dynamic(0xA594FF, 0x6B5BD6)
        case .wake: dynamic(0xFFD04D, 0xA57C00)
        // A schedule's message is the inbox's blue, as on the Mac.
        case .inbox, .message: dynamic(0x64B5FF, 0x1F6FD1)
        case .login: dynamic(0x30D158, 0x248A3D)
        // Pink, as the Mac's model and speed notes.
        case .model: dynamic(0xFF6FB5, 0xC2307A)
        case .folder: dynamic(0x4CC9F0, 0x0B7FA3)
        case .outside, .lifted: dynamic(0xFFA36C, 0xB35A1F)
        case .later, .archive, .saved, .other: dynamic(0xA1A1A6, 0x6E6E73)
        }
    }

    static func symbol(_ pill: NotePill) -> String {
        // A warning keeps its own icon in amber; only one with nothing more
        // specific gets the triangle (as on the Mac).
        if pill.warning && pill.kind == .other { return "exclamationmark.triangle" }
        return switch pill.kind {
        case .hibernate: "moon.zzz"
        case .schedule: "calendar.badge.clock"
        case .wake: "sun.max"
        case .later: "clock"
        case .archive: "archivebox"
        case .inbox: "tray"
        case .message: "envelope"
        case .login: "key"
        case .folder: "folder"
        case .outside: "exclamationmark.shield"
        case .lifted: "lock.open"
        case .saved: "bookmark"
        case .model: "cpu"
        case .other: "info.circle"
        }
    }

    /// The line across the column, and the box's edge before it takes the tint.
    static let hairline = Color.primary.opacity(0.1)
    /// The closed pill's fill and edge, over the page.
    static let chip = Color.primary.opacity(0.06)
    static let chipEdge = Color.primary.opacity(0.12)

    private static func dynamic(_ dark: UInt32, _ light: UInt32) -> Color {
        func ui(_ hex: UInt32) -> UIColor {
            UIColor(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
        }
        return Color(UIColor { $0.userInterfaceStyle == .dark ? ui(dark) : ui(light) })
    }
}

/// The pill and its box at one point of the spring: `progress` runs 0
/// (closed) to 1 (open), past 1 a little as it overshoots, and SwiftUI
/// hands it every frame's value, so the box, the line's colour, the
/// icon's rock and the words' fade all move together, as on the Mac.
private struct NoteFrame: View, Animatable {
    let pill: NotePill
    let seq: Int?
    let time: String?
    let opens: Bool
    let buttons: [NoteButton]
    let act: (NoteButton) -> Void
    let open: Bool
    var progress: Double
    let measured: CGFloat
    let measure: (CGFloat) -> Void
    let press: () -> Void
    @Environment(\.displayScale) private var displayScale

    nonisolated var animatableData: Double {
        get { progress }
        set { progress = newValue }
    }

    static let pillHeight: CGFloat = 26
    static let boxRadius: CGFloat = 14

    var body: some View {
        let shown = max(progress, 0), settled = min(shown, 1)
        let tint = NoteStyle.tint(pill)
        let edge = NoteStyle.hairline.mix(with: tint.opacity(0.32), by: settled)
        let shape = RoundedRectangle(cornerRadius: Self.boxRadius * settled, style: .continuous)
        ZStack(alignment: .top) {
            // The line across the column while it's closed (a box with no
            // height draws no edge), handing over to the box's top edge. It
            // draws in from each end as the box's corners round, or a
            // straight stub pokes out past each curve while it opens (the
            // Mac's fix for Mike, 19 Dec 2026).
            Rectangle()
                .fill(NoteStyle.hairline)
                .frame(height: 1 / displayScale)
                .padding(.horizontal, Self.boxRadius * settled)
                .padding(.top, Self.pillHeight / 2)
                .opacity(1 - settled)
            // The box: the line across the column is its top edge, and its
            // sides and bottom come down as it opens.
            VStack(spacing: 0) {
                if opens {
                    NoteBox(pill: pill, seq: seq, time: time, buttons: buttons, act: act, shown: shown)
                        .fixedSize(horizontal: false, vertical: true)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measure($0) }
                        .frame(height: measured * shown, alignment: .top)
                        .clipped()
                        .accessibilityHidden(!open)
                        // Shut, its buttons are out of reach too.
                        .allowsHitTesting(open)
                }
            }
            .frame(maxWidth: .infinity)
            .background(tint.opacity(0.045 * settled), in: shape)
            .overlay { shape.stroke(edge, lineWidth: 1 / displayScale) }
            .padding(.top, Self.pillHeight / 2)
            // Nearly the column's width, so a long note keeps more of its
            // words (Mike's pick, 20 Dec 2026): just a stub of line shows
            // at each end.
            HStack(spacing: 0) {
                Spacer(minLength: 4)
                pillButton(tint: tint, settled: settled)
                Spacer(minLength: 4)
            }
            .frame(height: Self.pillHeight)
        }
        .padding(.top, 4)
        .padding(.bottom, 4 + 6 * settled)
    }

    @ViewBuilder private func pillButton(tint: Color, settled: Double) -> some View {
        let words = [pill.pillText, time].compactMap { $0 }.joined(separator: ", ")
        if pill.startedThreadId != nil {
            Button(action: press) { pillFace(tint: tint, settled: settled) }
                .buttonStyle(.plain)
                .accessibilityLabel([pill.full, time].compactMap { $0 }.joined(separator: ", "))
                .accessibilityHint("Opens the new thread")
        } else if opens {
            Button(action: press) { pillFace(tint: tint, settled: settled) }
                .buttonStyle(.plain)
                .accessibilityLabel(words)
                .accessibilityValue(open ? "Expanded" : "Collapsed")
                .accessibilityHint(open ? "Hides the details" : "Shows the details")
        } else {
            pillFace(tint: tint, settled: settled)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(words)
        }
    }

    /// Icon, headline, a few words and a chevron. A note that opens shows
    /// its time in the box instead, leaving the grey words more room; one
    /// that doesn't keeps it here.
    private func pillFace(tint: Color, settled: Double) -> some View {
        HStack(spacing: 6) {
            Image(systemName: NoteStyle.symbol(pill))
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(tint)
                // Rocks (a warning shakes) as the box moves, and sits still
                // at either end.
                .rotationEffect(.radians(pill.warning ? 0 : -0.35 * sin(settled * .pi)))
                .offset(x: pill.warning ? sin(settled * 3 * .pi) * 2 : 0)
            Text(pill.headline)
                .fontWeight(.semibold)
                .foregroundStyle(pill.warning ? tint : .primary)
                .lineLimit(1)
                .layoutPriority(2)
            if let detail = pill.detail {
                Text(detail)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            if let time, !opens {
                Text("· \(time)")
                    .foregroundStyle(Look.faint)
                    .lineLimit(1)
                    .fixedSize()
            }
            if opens {
                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(Look.faint)
                    .rotationEffect(.degrees(90 * settled))
            }
            if pill.startedThreadId != nil {
                Image(systemName: "arrow.up.forward")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(Look.faint)
            }
        }
        .font(.caption)
        .padding(.horizontal, 11)
        .frame(height: Self.pillHeight)
        .background {
            // Over the page, so the line stops at its edges.
            Capsule().fill(Color(.systemBackground))
            Capsule().fill(pill.warning ? tint.opacity(0.1) : NoteStyle.chip)
        }
        .overlay {
            Capsule().strokeBorder((pill.warning ? tint.opacity(0.35) : NoteStyle.chipEdge).mix(with: tint.opacity(0.4), by: settled),
                                   lineWidth: 1 / displayScale)
        }
        .contentShape(Capsule())
    }
}

/// What the opened box holds, left-aligned: the whole sentence (or a
/// schedule's message, as a reply's words), then what it names side by
/// side, wrapping, fading in behind the spring.
private struct NoteBox: View {
    let pill: NotePill
    let seq: Int?
    let time: String?
    let buttons: [NoteButton]
    let act: (NoteButton) -> Void
    let shown: Double

    var body: some View {
        let words = min(max((shown - 0.2) / 0.8, 0), 1)
        let below = min(max((shown - 0.35) / 0.65, 0), 1)
        VStack(alignment: .leading, spacing: 10) {
            if let message = pill.message, !message.isEmpty {
                MarkdownText(message, seq: seq)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .opacity(words)
                    .offset(y: -4 * (1 - words))
            } else if !pill.full.isEmpty {
                Text(pill.full)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .opacity(words)
                    .offset(y: -4 * (1 - words))
            }
            if !pill.facts.isEmpty {
                FlowLayout(spacing: 20, lineSpacing: 8) {
                    ForEach(Array(pill.facts.enumerated()), id: \.offset) { _, fact in
                        VStack(alignment: .leading, spacing: 1) {
                            Text(fact.label)
                                .font(.system(size: 10.5))
                                .foregroundStyle(Look.faint)
                            Text(fact.value)
                                .font(.caption)
                                .foregroundStyle(.primary.opacity(0.78))
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .opacity(below)
                .offset(y: -4 * (1 - below))
            }
            if time != nil || !buttons.isEmpty {
                // The time bottom left (the closed pill leaves it out), and
                // the buttons bottom right, the first in the kind's tint (the
                // Mac's note_box). Their own taps: the pill's button is above
                // the box, so these don't open or close it.
                HStack(spacing: 6) {
                    if let time {
                        Text(time)
                            .font(.system(size: 10.5))
                            .foregroundStyle(Look.faint)
                            .lineLimit(1)
                            .fixedSize()
                    }
                    Spacer(minLength: 0)
                    ForEach(Array(buttons.enumerated()), id: \.element) { i, button in
                        Button { act(button) } label: {
                            Text(button.label)
                                .font(.caption)
                                .foregroundStyle(.primary.opacity(0.88))
                                .padding(.horizontal, 11)
                                .padding(.vertical, 5)
                                .background(i == 0 ? NoteStyle.tint(pill).opacity(0.22) : Color.primary.opacity(0.08),
                                            in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                                // A finger's worth to hit, round the small face.
                                .padding(.vertical, 6)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .padding(.vertical, -6)
                        .accessibilityLabel(button.label)
                        .accessibilityHint(button.hint)
                        .accessibilityAddTraits(.isButton)
                    }
                }
                .opacity(below)
                .offset(y: -4 * (1 - below))
            }
        }
        .textSelection(.enabled)
        .padding(.top, NoteFrame.pillHeight / 2 + 10)
        .padding(.horizontal, 16)
        .padding(.bottom, 14)
    }
}
