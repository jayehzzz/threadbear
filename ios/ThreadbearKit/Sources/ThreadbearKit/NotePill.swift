import Foundation

/// What a note row's pill says, as the runner works it out (a message row's
/// `noteCard`): its kind, whether it's a warning, the bold headline, quieter
/// detail and the facts its box lists. Optional: a row from a runner before
/// it has none, and the phone reads the sentence itself (`NotePill`).
public struct NoteCard: Codable, Sendable, Hashable {
    /// "hibernate", "wake", "archive", "inbox", "schedule", "login",
    /// "folder", "outside", "saved", "model" or "other"; one the phone
    /// doesn't know draws as "other". (A runner before API 165 sends a
    /// model note as "other".)
    public var kind: String
    public var warning: Bool?
    public var headline: String
    public var detail: String?
    public var facts: [NoteFact]?
    /// What the opened box says when it isn't the note's whole text: a
    /// usage limit's switch sends only its sentence, as the pill and the
    /// facts say the rest; "" is no sentence at all. Absent, the box says
    /// the whole text (API 165).
    public var full: String?

    public init(kind: String, warning: Bool? = nil, headline: String, detail: String? = nil, facts: [NoteFact]? = nil, full: String? = nil) {
        self.kind = kind
        self.warning = warning
        self.headline = headline
        self.detail = detail
        self.facts = facts
        self.full = full
    }
}

/// One thing a note names, a small label over its value in the opened box.
public struct NoteFact: Codable, Sendable, Hashable {
    public var label: String
    public var value: String

    public init(label: String, value: String) {
        self.label = label
        self.value = value
    }
}

/// A system note, a wake between turns or a schedule's message as a
/// pill on a line across the column, which opens into a box with the whole
/// sentence and its facts. Mike picked the design on 18 Dec 2026, from
/// ~/dev/me/misc/notes-mockups/l3-facts-row.html; the Mac's is
/// desktop/core/src/reducer/note_view.rs and desktop/gpui/src/rows/note.rs.
public struct NotePill: Sendable, Hashable {
    public enum Kind: String, Sendable, Hashable, CaseIterable {
        /// `message`: a schedule's message to the thread, not a change to it.
        /// `model`: the thread's model changed, or a usage limit moved it
        /// to another (a cpu, as the Mac's `NoteKind::Model`).
        case hibernate, wake, later, archive, inbox, schedule, message, login, folder, outside, lifted, saved, model, other
    }

    public var kind: Kind
    public var warning: Bool
    /// The bold words: "Hibernating", "6 min later".
    public var headline: String
    /// The quieter words after them: "until 11:37 am".
    public var detail: String?
    /// The whole sentence, for the box (or the card's `full`); empty, the
    /// box has no sentence.
    public var full: String
    /// What the sentence names, label over value in the box.
    public var facts: [NoteFact]
    /// A schedule's message, as Markdown: the box draws it like a reply's
    /// words in place of `full`.
    public var message: String?
    /// The thread a follow-up was started in: the pill opens it, in place
    /// of a box (the Mac's note_pill `link`).
    public var startedThreadId: String?

    public init(kind: Kind, warning: Bool = false, headline: String, detail: String? = nil, full: String, facts: [NoteFact] = []) {
        self.kind = kind
        self.warning = warning
        self.headline = headline
        self.detail = detail.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        self.full = full
        self.facts = facts.filter { !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    /// The pill's words as one line, for VoiceOver and tests.
    public var pillText: String {
        detail.map { "\(headline) \($0)" } ?? headline
    }

    /// Whether opening it shows anything the pill doesn't.
    public var opens: Bool {
        startedThreadId == nil && (!facts.isEmpty || (!full.isEmpty && full != pillText))
    }

    /// A usage limit moved the thread to another model or login ("Out of
    /// Claude: now on Gemini Neon."), so its box offers Move to… (the
    /// Mac's `is_out_of_note`).
    public var isOutOf: Bool {
        warning && (kind == .model || kind == .login) && headline.hasPrefix("Out of ")
    }

    /// The longest detail a pill shows before "…" (the Mac's DETAIL_CHARS).
    static let detailChars = 56
    /// A first clause longer than this isn't a headline (HEADLINE_CHARS).
    static let headlineChars = 36

    /// A note row: its `noteCard` when the runner sent one, or else read
    /// from its sentence.
    public init(note message: PhoneMessage) {
        let full = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let card = message.noteCard, !card.headline.trimmingCharacters(in: .whitespaces).isEmpty {
            // The runner sends a lifted hold as "outside" too; it gets an open lock.
            let known = Kind(rawValue: card.kind) ?? .other
            let lifted = known == .outside && card.headline.trimmingCharacters(in: .whitespaces) == "Hold lifted"
            // The card's `full` when it sent one: just the sentence, the
            // rest being the pill and the facts.
            let box = card.full.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) } ?? full
            self.init(kind: lifted ? .lifted : known, warning: card.warning ?? false,
                      headline: card.headline, detail: card.detail, full: box, facts: card.facts ?? [])
        } else {
            self = Self.fallback(full)
        }
        startedThreadId = message.startedThreadId.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// A sentence with no card: its first clause as the headline when
    /// that's short ("Moved to claude-3: …"), or else its first words
    /// (the Mac's `other`). "Couldn't", "Didn't", "Can't" and "Won't" warn.
    static func fallback(_ text: String) -> NotePill {
        let line = firstLine(text)
        let warning = ["Couldn't", "Didn't", "Can't", "Won't"].contains { line.hasPrefix($0) }
        if let colon = line.range(of: ": ") {
            let head = String(line[..<colon.lowerBound])
            if head.count <= headlineChars, !head.contains("\"") {
                return NotePill(kind: .other, warning: warning, headline: head,
                                detail: clip(String(line[colon.upperBound...]), detailChars), full: text)
            }
        }
        let plain = trimDot(line)
        if plain.count <= headlineChars {
            return NotePill(kind: .other, warning: warning, headline: plain, full: text)
        }
        return NotePill(kind: .other, warning: warning, headline: clip(plain, detailChars), full: text)
    }

    /// The line between replies when the agent picked up again by itself
    /// ("6 min later · Mine the repo finished"): a clock, how long
    /// it waited, then what woke it. It opens only when there's more than
    /// the pill shows: several things finished, or what finished was cut
    /// (the Mac's `gap_view`).
    public init(gap: TurnGap) {
        let later = TurnGap.later(max(0, gap.to.timeIntervalSince(gap.from)))
        let label = gap.label
        let cause = label.range(of: " · ").map { Self.firstLine(String(label[$0.upperBound...])) }
        let detail = cause.map { Self.clip($0, Self.detailChars) }
        var pill = NotePill(kind: .later, headline: later, detail: detail, full: "")
        let finished = gap.wokeBy
            .filter { !$0.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .prefix(4)
            .map { NoteFact(label: $0.kind == "agent" ? "Sub-agent" : "Background job",
                            value: Self.clip(Self.firstLine($0.description), 120)) }
        let cut = detail != cause.map(Self.trimDot) || label.contains("\n")
        if gap.runnerWake == nil, finished.count > 1 || cut {
            pill.full = label
            pill.facts = Array(finished)
        } else {
            pill.full = pill.pillText
        }
        self = pill
    }

    /// A schedule's message to the thread, as a pill like a note's but blue
    /// with an envelope, saying what it is: "Scheduled message", then the
    /// schedule's name, or what its check found when it found something. It
    /// opens into the same box as a note: the message as a reply's words,
    /// then the schedule and when it runs (the Mac's `schedule_view`). Mike
    /// picked this on 19 Dec 2026 (option A of review 8e97aa7f): before, it
    /// was a calendar pill that read like a change to the thread, and
    /// opened into the old message card.
    public init(schedule title: String, when: String, found: String?, message: String) {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = title.isEmpty ? "Untitled" : title
        let found = found.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        self.init(kind: .message, headline: "Scheduled message",
                  detail: Self.clip(found ?? name, Self.detailChars), full: "",
                  facts: [NoteFact(label: "Schedule", value: name),
                          NoteFact(label: "Runs", value: when.trimmingCharacters(in: .whitespacesAndNewlines))])
        self.message = message.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A schedule's message row: its header's name and time, what its
    /// check found, and the message under the header. One with no header
    /// is "Untitled", the whole text its message.
    public init(scheduled message: PhoneMessage) {
        let header = ScheduledHeader(message.text)
        self.init(schedule: header?.title ?? "", when: header?.whenText ?? "",
                  found: message.checkFound, message: header?.body ?? message.text)
    }

    /// Cut to `chars` with "…", back to the last whole word when there's
    /// one not too far back, without a closing full stop (the Mac's `clip`).
    static func clip(_ text: String, _ chars: Int) -> String {
        let text = trimDot(text)
        guard text.count > chars else { return text }
        var cut = String(text.prefix(chars))
        if let space = cut.lastIndex(of: " "), cut.distance(from: cut.startIndex, to: space) > chars / 2 {
            cut = String(cut[..<space])
        }
        while let last = cut.last, [",", ";", ":", " "].contains(last) { cut.removeLast() }
        return cut + "…"
    }

    static func trimDot(_ text: String) -> String {
        var t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        while t.hasSuffix(".") { t.removeLast() }
        return t.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func firstLine(_ text: String) -> String {
        let line = text.split(separator: "\n", omittingEmptySubsequences: false)
            .first { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        return (line.map(String.init) ?? text).trimmingCharacters(in: .whitespaces)
    }
}

extension NotePill {
    /// The time on a pill: "9:02 am" today, "Thu 9:02 am" this week,
    /// "12 Dec" before that, as the Mac's.
    public static func time(_ at: Date, now: Date = .now, calendar: Calendar = .current, locale: Locale = .current) -> String {
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: at), to: calendar.startOfDay(for: now)).day ?? 0
        var style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone)
        if days == 0 {
            style = style.hour().minute()
        } else if (1..<7).contains(days) {
            style = style.weekday(.abbreviated).hour().minute()
        } else if calendar.component(.year, from: at) == calendar.component(.year, from: now) {
            style = style.day().month(.abbreviated)
        } else {
            style = style.day().month(.abbreviated).year()
        }
        return at.formatted(style)
    }
}
