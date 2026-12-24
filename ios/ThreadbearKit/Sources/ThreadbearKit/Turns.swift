import Foundation

/// A finished turn's working: the messages and tool lines before its reply.
public struct WorkedTurn: Hashable, Sendable {
    public var items: [ThreadItem]
    /// From the message that started the turn to its reply; nil when the
    /// page starts partway through the turn.
    public var duration: TimeInterval?

    public init(items: [ThreadItem], duration: TimeInterval?) {
        self.items = items
        self.duration = duration
    }

    /// "Worked for 2m 13s", as the Mac says it.
    public var title: String {
        guard let duration, duration >= 1 else { return "Worked" }
        let s = Int(saturating: duration)
        if s < 60 { return "Worked for \(s)s" }
        if s < 3600 { return s % 60 == 0 ? "Worked for \(s / 60)m" : "Worked for \(s / 60)m \(s % 60)s" }
        return (s % 3600) / 60 == 0 ? "Worked for \(s / 3600)h" : "Worked for \(s / 3600)h \((s % 3600) / 60)m"
    }
}

/// A thread as the Mac shows it once its turns are over (docs/protocol/needs-you.md,
/// "Needs you", "The summary"): Mike's message, one line of work, then the
/// reply. The phone has a small screen, so this matters more here.
public enum Turns {
    /// Whether a runner's message is a code-review delivery (structured,
    /// unstructured, or a review/panel put away before finishing), matching
    /// desktop/core's ReviewNote::is_review_message.
    static func isReviewMessage(_ m: PhoneMessage) -> Bool {
        guard m.role == .user, m.origin == "runner" else { return false }
        let text = m.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.hasPrefix("A review panel checked the change you just made")
            || text.hasPrefix("The review of your change (thread ")
            || text.hasPrefix("The review panel's threads (") {
            return true
        }
        let marker = " reviewed the change you just made"
        guard let range = text.range(of: marker) else { return false }
        let who = text[..<range.lowerBound]
        guard !who.isEmpty, who.count <= 60, !who.contains("\n") else { return false }
        var rest = text[range.upperBound...]
        if rest.hasPrefix(" (review round "), let close = rest.firstIndex(of: ")") {
            rest = rest[rest.index(after: close)...]
        }
        return rest.hasPrefix(" (thread ")
    }

    static func isReviewHibernateNote(_ m: PhoneMessage) -> Bool {
        m.role == .note && m.text.hasPrefix("Hibernating until \"Review: ")
    }

    /// Review-hibernation notes followed by a review delivery in the same
    /// finished stretch fold into `Worked for …` instead of staying at top
    /// level (while one still waiting stays visible).
    static func foldedReviewNoteSeqs(_ messages: [PhoneMessage], busy: Bool) -> Set<Int> {
        var stretches: [[PhoneMessage]] = [[]]
        for m in messages {
            if m.role == .user, m.origin != "runner", !(stretches.last?.isEmpty ?? true) { stretches.append([]) }
            stretches[stretches.count - 1].append(m)
        }
        var out: Set<Int> = []
        for (idx, stretch) in stretches.enumerated() {
            if busy && idx == stretches.count - 1 { continue }
            for j in stretch.indices where isReviewHibernateNote(stretch[j]) {
                for k in (j + 1)..<stretch.count {
                    if isReviewMessage(stretch[k]) {
                        out.insert(stretch[j].seq)
                        break
                    }
                    if stretch[k].role == .note { break }
                }
            }
        }
        return out
    }

    /// A thread's items, with each login's note (role `note`) where it
    /// happened: after what was on show before it and before the first
    /// reply after it. The notes are taken out first, so a turn folds and
    /// picks its reply as if they weren't there, as the Mac keeps them out
    /// of its line of work. `web/src/turns.ts` does the same.
    /// `keepTurn`: a review turn that needs Mike or failed, whose reply stays
    /// visible rather than folding into `Worked for …`.
    public static func fold(_ messages: [PhoneMessage], busy: Bool, keepTurn: String? = nil) -> [ThreadItem] {
        let foldedNotes = foldedReviewNoteSeqs(messages, busy: busy)
        // The "Woke up" note just before the message that woke it goes, as on
        // the Mac: the message says it better.
        let said = Set(zip(messages, messages.dropFirst()).filter { $0.role == .note && $0.text.hasPrefix("Woke up") && bringsReply($1) }.map(\.0.seq))
        let notes = messages.filter { bringsReply($0) || ($0.role == .note && !foldedNotes.contains($0.seq) && !said.contains($0.seq)) }
        let body = messages.filter { $0.role != .note || foldedNotes.contains($0.seq) }
        guard !notes.isEmpty else { return foldTurns(body, busy: busy, keepTurn: keepTurn) }
        var out = foldTurns(body, busy: busy, keepTurn: keepTurn)
        for note in notes {
            let at = out.firstIndex { ($0.placedSeq ?? .min) > note.seq } ?? out.count
            if bringsReply(note) {
                // The message that started the work goes over it, with the
                // notes from before it, when the work is all from after.
                let above = out[..<at].lastIndex { if case .note = $0 { false } else if case .reply = $0 { false } else { true } }
                if let above, case let .worked(w) = out[above], let first = w.items.first?.placedSeq, first > note.seq {
                    let work = out.remove(at: above)
                    out.insert(contentsOf: [.reply(note), work], at: at - 1)
                    continue
                }
            }
            out.insert(bringsReply(note) ? .reply(note) : .note(note), at: at)
        }
        return out
    }

    /// Whether a row is drawn as the message that woke the thread. Only the
    /// runner says who that was, never a message anyone sent.
    public static func bringsReply(_ m: PhoneMessage) -> Bool {
        (m.role == .note || (m.role == .user && m.origin == "runner")) && WokenBy(m.reply) != nil
    }

    /// Whether the agent hasn't read the message that woke the thread: it
    /// came as a note (Codex), and nothing has been sent since.
    public static func replyUnread(_ m: PhoneMessage, in messages: [PhoneMessage]) -> Bool {
        m.role == .note && !messages.contains { $0.seq > m.seq && ($0.role == .user || bringsReply($0)) }
    }

    /// Which of a done card's rows were started in a new thread, and which
    /// thread each is in, from the notes since the card
    /// (runner/src/runner/new-threads.ts). The Mac's started_note_row: the
    /// runner cuts a long row short with "...", and words that could be
    /// either of two rows name neither.
    public static func startedRows(_ next: [String], messages: [PhoneMessage], card: Int?) -> [Int: String] {
        let opening = "Started a new thread from a follow-up: \"", closing = "\"."
        var out: [Int: String] = [:]
        guard let card else { return out }
        for m in messages where m.role == .note && m.seq > card {
            guard let id = m.startedThreadId, !id.isEmpty, m.text.hasPrefix(opening), m.text.hasSuffix(closing),
                  m.text.count >= opening.count + closing.count else { continue }
            let quoted = String(m.text.dropFirst(opening.count).dropLast(closing.count))
            // One ending in "..." may have been cut, or be a row's own words.
            if quoted.hasSuffix("..."), quoted.count > 3 {
                let start = quoted.dropLast(3)
                let could = next.indices.filter { next[$0].hasPrefix(start) }
                if could.count == 1 { out[could[0]] = id }
            } else if let row = next.firstIndex(of: quoted) {
                out[row] = id
            }
        }
        return out
    }

    static func foldTurns(_ messages: [PhoneMessage], busy: Bool, keepTurn: String? = nil) -> [ThreadItem] {
        // A turn starts at a message from Mike, the phone, a schedule or
        // another agent; one the runner sent (a restart, a resume) joins the
        // turns before it, as on the Mac.
        var turns: [[PhoneMessage]] = [[]]
        for m in messages {
            if m.role == .user, m.origin != "runner", !(turns.last?.isEmpty ?? true) { turns.append([]) }
            turns[turns.count - 1].append(m)
        }
        var out: [ThreadItem] = []
        for (i, turn) in turns.enumerated() where !turn.isEmpty {
            let starter = turn.first.flatMap { $0.role == .user && $0.origin != "runner" ? $0 : nil }
            let body = starter == nil ? turn : Array(turn.dropFirst())
            if let starter { out.append(.message(starter)) }
            // The turn still going shows its work as it comes.
            if busy && i == turns.count - 1 {
                out += shownWhole(body)
                continue
            }
            // A plan stays out of the fold wherever it is in the turn: it's
            // what Go ahead approves, and a sent-back one is what he asked
            // to change. If the next stretch starts with Mike's answers to an
            // asks card, keep the last turn of this stretch visible too.
            let nextAnswered = (i + 1 < turns.count) && !(turns[i + 1].first?.answers?.isEmpty ?? true)
            var keepTurns: Set<String> = keepTurn.map { [$0] } ?? []
            if nextAnswered, let lastTurn = body.last(where: { $0.turn != nil })?.turn {
                keepTurns.insert(lastTurn)
            }
            let picked = pickReplies(body, keepTurns: keepTurns)
            let replyOnly = picked.shown
            let reply = replyOnly.isEmpty ? [] : Array(Set(replyOnly).union(body.indices.filter { body[$0].plan }))
            if reply.isEmpty {
                out += shownWhole(body)
                continue
            }
            let folded = body.enumerated().filter { !reply.contains($0.offset) }.map(\.element)
            // Nothing to fold (a quick answer, no tools): just the reply.
            let work = ThreadItem.group(folded)
            if !work.isEmpty, folded.contains(where: { $0.role == .tool || $0.role == .assistant || isReviewMessage($0) }) {
                let end = body[(reply + picked.foldedReviewEnds).max()!].at
                let start = starter?.at
                out.append(.worked(WorkedTurn(items: work, duration: start.map { end.timeIntervalSince($0) })))
            } else {
                out += work
            }
            // A wait between two of the replies gets its divider before
            // the reply after it.
            let walls = dividers(body, shown: Set(reply))
            for r in reply.sorted() {
                if let k = walls.keys.filter({ $0 <= r }).max(), let gap = walls[k], !out.contains(.gap(gap)) { out.append(.gap(gap)) }
                out.append(.message(body[r]))
            }
        }
        return out
    }

    /// A stretch shown as it is, every row, with a divider before each
    /// turn the agent woke up for.
    static func shownWhole(_ body: [PhoneMessage]) -> [ThreadItem] {
        let walls = dividers(body, shown: Set(body.indices))
        var out: [ThreadItem] = []
        var start = 0
        for k in walls.keys.sorted() {
            out += ThreadItem.group(Array(body[start..<k]))
            out.append(.gap(walls[k]!))
            start = k
        }
        return out + ThreadItem.group(Array(body[start...]))
    }

    /// The wait before each turn in a stretch the agent started by itself
    /// (no message starts it), or the runner's own message did with its
    /// reason (backend API 98, as the Mac's divider says it), by the index
    /// of its first row: from the row before to that one. Rows from before
    /// API 26 have no turn, so there are none.
    static func waits(_ body: [PhoneMessage]) -> [Int: TurnGap] {
        var out: [Int: TurnGap] = [:]
        var i = 1
        while i < body.count {
            let newTurn = body[i].turn != nil && body[i].turn != body[i - 1].turn
            let why = runnerWake(body[i])
            guard newTurn, body[i].role != .user || why != nil else { i += 1; continue }
            var end = i + 1
            while end < body.count, body[end].turn == body[i].turn, body[end].role != .user { end += 1 }
            let woke = body[i..<end].lazy.compactMap(\.wokeBy).first ?? []
            out[i] = TurnGap(seq: body[i].seq, from: body[i - 1].at, to: body[i].at, wokeBy: woke, runnerWake: why)
            i = end
        }
        return out
    }

    /// Why the runner sent this message of its own, when it says.
    static func runnerWake(_ m: PhoneMessage) -> String? {
        guard m.role == .user, m.origin == "runner" else { return nil }
        let why = m.wakeReason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return why.isEmpty ? nil : why
    }

    /// The waits that get a divider, as the Mac picks them (TranscriptReducer,
    /// dividers(in:)): only one with something shown above and below it.
    /// Waits with nothing shown between them are one divider, from the
    /// first one's start to the last one's end.
    static func dividers(_ body: [PhoneMessage], shown: Set<Int>) -> [Int: TurnGap] {
        let gaps = waits(body)
        var out: [Int: TurnGap] = [:]
        var shownBefore = false
        var waiting: (k: Int, gap: TurnGap)?
        for k in body.indices {
            if let gap = gaps[k], shownBefore {
                if let earlier = waiting?.gap {
                    waiting = (k, TurnGap(seq: gap.seq, from: earlier.from, to: gap.to, wokeBy: earlier.wokeBy + gap.wokeBy, runnerWake: gap.runnerWake ?? earlier.runnerWake))
                } else {
                    waiting = (k, gap)
                }
            }
            guard shown.contains(k), body[k].role != .user else { continue }
            if let w = waiting { out[w.k] = w.gap }
            waiting = nil
            shownBefore = true
        }
        return out
    }

    /// Which of a finished stretch's messages are its replies, as the Mac
    /// picks them (TranscriptReducer, stretch_folds): each turn has its own, so
    /// one the runner or the CLI started doesn't fold away the answer before
    /// it, unless a summary covers them. A summary from a turn the runner's
    /// message started does, as its end_turn is told to. One from a wake-up
    /// doesn't: nobody told it to, and it's usually "nothing's changed".
    /// Quiet code-review rounds fold into `Worked for …` behind the reply
    /// they reviewed (Mike, 30 Nov 2026).
    static func replies(_ body: [PhoneMessage], keepTurn: String? = nil) -> [Int] {
        pickReplies(body, keepTurns: keepTurn.map { [$0] } ?? []).shown
    }

    static func pickReplies(_ body: [PhoneMessage], keepTurns: Set<String> = []) -> (shown: [Int], foldedReviewEnds: [Int]) {
        var turns: [Range<Int>] = []
        var start = 0
        for i in body.indices.dropFirst() {
            let newTurn = body[i].turn != nil && body[i].turn != body[i - 1].turn
            if body[i].role == .user || newTurn {
                turns.append(start..<i)
                start = i
            }
        }
        if !body.isEmpty { turns.append(start..<body.count) }
        func isFoldedReview(_ turn: Range<Int>) -> Bool {
            guard isReviewMessage(body[turn.lowerBound]) else { return false }
            let slice = body[turn]
            if slice.contains(where: \.plan) { return false }
            if !keepTurns.isEmpty, slice.contains(where: { $0.turn.map(keepTurns.contains) ?? false }) { return false }
            return true
        }
        func run(_ subset: [Range<Int>]) -> [Int] {
            let covers = subset.lastIndex { turn in
                let wakeUp = turn.lowerBound > 0 && body[turn.lowerBound].role != .user
                return !wakeUp && body[turn].contains { $0.role == .assistant && $0.summary }
            }
            return subset[(covers ?? 0)...].flatMap { turn in
                replyIndexes(Array(body[turn])).map { $0 + turn.lowerBound }
            }
        }
        let kept = turns.filter { !isFoldedReview($0) }
        let folded = turns.filter(isFoldedReview)
        if !folded.isEmpty {
            let shown = run(kept)
            if !shown.isEmpty {
                let ends = folded.flatMap { turn in
                    replyIndexes(Array(body[turn])).map { $0 + turn.lowerBound }
                }
                return (shown, ends)
            }
        }
        return (run(turns), [])
    }

    /// Which of a finished turn's messages are its reply, as the Mac picks
    /// it: the messages after its last step (and before the summary) when
    /// they say more than the summary's bullets; else the bullets; else the
    /// last thing the agent wrote.
    static func replyIndexes(_ body: [PhoneMessage]) -> [Int] {
        let summary = body.lastIndex(where: { $0.role == .assistant && $0.summary })
        let lastStep = body.lastIndex(where: isStep) ?? -1
        // An agent can carry on working after end_turn's bullets, and rows
        // from before API 26 have no turn to split that off by. Those bullets
        // are out of date then, so they fall through to the last thing it
        // wrote. It has to be a check: a range from the last step to a summary
        // before it traps, which crashed the phone on opening such a thread.
        if let summary, lastStep < summary {
            let after = (lastStep + 1)..<summary
            let words = after.filter { body[$0].role == .assistant && !body[$0].summary }
            let tail = ((summary + 1)..<body.count).filter { body[$0].role == .assistant && !body[$0].summary }
            let length = words.reduce(0) { $0 + body[$1].text.count }
            let base = length > body[summary].text.count ? words : [summary]
            return base + tail
        }
        if let last = body.lastIndex(where: { $0.role == .assistant }) { return [last] }
        return []
    }

    /// The last message the thread view shows: a row for one of
    /// Threadbear's own tools (end_turn above all) or ToolSearch isn't one.
    /// An agent that writes its reply and then calls end_turn ends on that
    /// tool's row, and the done card went by the very last row, so it never
    /// showed there while the Mac and the website did (the parity run, 9 Nov).
    /// The row the done card belongs to: the last but a runner's note, so a
    /// note arriving under the card (Start it in a new thread's "Started a
    /// new thread from a follow-up") keeps what's ticked on it.
    public static func doneCardSeq(_ messages: [PhoneMessage]) -> Int? {
        messages.last { $0.role != .note }?.seq
    }

    public static func lastShown(_ messages: [PhoneMessage]) -> PhoneMessage? {
        // Nor a login's note: it's the runner's line, after the reply.
        messages.last { $0.role != .note && ($0.role != .tool || isStep($0)) }
    }

    /// When the turn still going started, for "Bear with me · 12s": its
    /// first row, back past its own messages and Mike's steers (rows of one
    /// turn share its `turn`), stopping at Mike's message that started it.
    /// Nil when the last row (past a login's or hibernation's note) is a
    /// reply (a turn the agent started by itself that has written nothing
    /// yet) or the time can't be right, so the line counts from when the
    /// phone saw it. It counted only that way till 9 Dec, so opening a thread
    /// long into a turn said "14s". Only the live page (phone:messages) will
    /// do: phone:thread's rows have no `summary` or `turn`.
    public static func liveStart(_ messages: [PhoneMessage], now: Date = .now) -> Date? {
        guard var i = messages.lastIndex(where: { $0.role != .note }), !messages[i].summary else { return nil }
        while i > 0 {
            let cur = messages[i], prev = messages[i - 1]
            if let a = cur.turn, let b = prev.turn {
                if a != b { break }
            } else if (cur.role == .user && cur.origin != "runner") || prev.summary {
                break
            }
            i -= 1
        }
        let start = messages[i].at
        // Not a week old, as the Mac's juice::turn_start, nor ahead of this
        // phone's clock (a runner's ahead would hold the count at 0s).
        guard start <= now, start >= now.addingTimeInterval(-7 * 24 * 3600) else { return nil }
        return start
    }

    /// A step of work: a tool call outside Threadbear's own tools and
    /// ToolSearch (which say nothing Mike has to read), or a message sent
    /// into the turn.
    static func isStep(_ m: PhoneMessage) -> Bool {
        switch m.role {
        case .user: true
        case .assistant, .note: false
        case .tool: !(m.text.hasPrefix("threadbear: ") || m.text.hasPrefix("Find tools: "))
        }
    }
}

/// One thing a turn needs from Mike, from its end_turn (backend API 14).
public struct PhoneAsk: Codable, Sendable, Hashable {
    public var action: String
    public var why: String?
    /// The words the agent wants back once it's done ("done").
    public var reply: String?
    public var options: [String]?
    /// What each option does, one per option (backend API 61), as the Mac
    /// draws under each answer. The parity run found the phone drawing bare
    /// chips without them (9 Nov).
    public var optionNotes: [String]?
    /// The agent's own pick, an index into options (a Convex number).
    public var suggested: Double?
    /// Web pages to go to; files on the Mac never come to the phone.
    public var links: [PhoneAskLink]?
    public var ticked: Bool?

    public init(action: String, why: String? = nil, reply: String? = nil, options: [String]? = nil, optionNotes: [String]? = nil, suggested: Double? = nil, links: [PhoneAskLink]? = nil, ticked: Bool? = nil) {
        self.action = action
        self.why = why
        self.reply = reply
        self.options = options
        self.optionNotes = optionNotes
        self.suggested = suggested
        self.links = links
        self.ticked = ticked
    }

    /// The paragraph the Mac shows (Decisions.paragraph): the action on one
    /// line, a full stop if it doesn't end a sentence, then the why with
    /// its own line breaks, so a list in it stays a list.
    public var paragraph: String {
        // Split by hand: `\s*\n\s*` tried every space as a start, quadratic
        // on a long run of them.
        let action = self.action.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "\n" || $0 == "\r\n" })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: " ")
        let why = (self.why ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !why.isEmpty else { return action }
        let ends = action.last(where: { !"\"'”’)]*_`".contains($0) }).map { ".?!…:".contains($0) } ?? false
        return (ends ? action : action + ".") + " " + why
    }

    /// What to pick from: its options, else the reply it wants ("done").
    /// He can always write his own in the composer.
    public var choices: [String] {
        if let options, !options.isEmpty { return options }
        if let reply = reply?.trimmingCharacters(in: .whitespacesAndNewlines), !reply.isEmpty { return [reply] }
        return []
    }

    /// What choosing `choice` does, when the agent said: only for its
    /// options, and only when there's a note for each.
    public func note(_ choice: Int) -> String? {
        guard let options, !options.isEmpty, let notes = optionNotes, notes.count == options.count, notes.indices.contains(choice) else { return nil }
        let note = notes[choice].trimmingCharacters(in: .whitespacesAndNewlines)
        return note.isEmpty ? nil : note
    }

    /// The agent's pick, as a Convex number: one that isn't a whole index
    /// is none (Int(_:) of 1e100 traps).
    public var suggestedIndex: Int? { suggested.flatMap { $0.wholeCount() } }
}

public struct PhoneAskLink: Codable, Sendable, Hashable {
    public var title: String
    public var url: String
    public init(title: String, url: String) {
        self.title = title
        self.url = url
    }
}

/// An ask answered, as threads.send takes it, so the transcript shows it as
/// an answer.
public struct AskAnswer: Codable, Sendable, Hashable {
    public var action: String
    public var answer: String
    public init(action: String, answer: String) {
        self.action = action
        self.answer = answer
    }

    /// The message the Mac sends (Decisions.message): each picked ask's
    /// question then its answer, numbered by its place on the card when
    /// there are several, the answer indented under it, then anything else
    /// he wrote. Picks are ask index to choice index.
    public static func message(asks: [PhoneAsk], picks: [Int: Int], extra: String = "") -> String {
        var parts = answers(asks: asks, picks: picks).map { i, answer in
            asks.count == 1 ? "\(answer.action)\n\(answer.answer)"
                : "\(i + 1). \(answer.action)\n   " + answer.answer.replacingOccurrences(of: "\n", with: "\n   ")
        }
        let more = extra.trimmingCharacters(in: .whitespacesAndNewlines)
        if !more.isEmpty { parts.append(more) }
        return parts.joined(separator: "\n\n")
    }

    /// What he wrote himself in a message that answered asks
    /// (Decisions.extra, the Mac's `answers_extra`): the text after the
    /// answers `message` put first, empty when he wrote nothing, or nil when
    /// the text doesn't start with them, so the bubble shows it as it is.
    public static func extra(text: String, answers: [AskAnswer]) -> String? {
        guard !answers.isEmpty else { return nil }
        var rest = Substring(text)
        for answer in answers {
            // Numbered or not, as `message` wrote it.
            var number: Int?
            if let dot = rest.firstIndex(of: "."), let n = Int(rest[..<dot]), rest[rest.index(after: dot)...].hasPrefix(" ") { number = n }
            let block = number.map { "\($0). \(answer.action)\n   " + answer.answer.replacingOccurrences(of: "\n", with: "\n   ") }
                ?? "\(answer.action)\n\(answer.answer)"
            guard rest.hasPrefix(block) else { return nil }
            rest = rest.dropFirst(block.count)
            if rest.hasPrefix("\n\n") { rest = rest.dropFirst(2) } else if !rest.isEmpty { return nil }
        }
        return rest.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The message for follow-ups ticked on the done card, as the Mac
    /// sends it (desktop/core/src/composer.rs follow_up_message): the one on
    /// its own, or several as a list; then the rows he asked about with Ask
    /// what this means, as a question; then anything else he wrote.
    public static func followUpMessage(_ followUps: [String], explain: [String] = [], extra: String = "") -> String {
        var body = followUps.count == 1 ? followUps[0] : followUps.map { "- \($0)" }.joined(separator: "\n")
        if !explain.isEmpty {
            let question = explain.count == 1
                ? "What do you mean by \"\(explain[0])\"? Please explain."
                : "What do you mean by these? Please explain.\n" + explain.map { "- \($0)" }.joined(separator: "\n")
            body += (body.isEmpty ? "" : "\n\n") + question
        }
        let more = extra.trimmingCharacters(in: .whitespacesAndNewlines)
        if !more.isEmpty { body += (body.isEmpty ? "" : "\n\n") + more }
        return body
    }

    /// A follow-up row as its words: each Markdown link as its words (the
    /// Mac draws a PR, thread or task link as a chip), never the raw
    /// `[words](address)`. Escaped brackets in the words come back.
    public static func linkWords(_ text: String) -> String {
        guard text.contains("](") else { return text }
        let link = /!?\[((?:\\.|[^\]\\\n])*)\]\([^)\s]*\)/
        return text.replacing(link) { match in
            String(match.1).replacing("\\[", with: "[").replacing("\\]", with: "]")
        }
    }

    /// The picked asks as answers, in the card's order.
    public static func answers(asks: [PhoneAsk], picks: [Int: Int]) -> [(index: Int, answer: AskAnswer)] {
        asks.enumerated().compactMap { i, ask in
            guard let n = picks[i], ask.choices.indices.contains(n) else { return nil }
            return (i, AskAnswer(action: ask.action, answer: ask.choices[n]))
        }
    }
}

extension ThreadItem {
    /// Where an item sits among the thread's rows, for placing a note. A
    /// turn's folded work has no place of its own: its line goes above the
    /// turn's replies whichever rows it holds, so a login that ran out
    /// before doing anything put the note above the limit's own words, by
    /// the work that came after (Codex's review, 13 Nov). The note goes by
    /// the messages instead. A divider goes with the row after it.
    var placedSeq: Int? {
        switch self {
        case let .message(m), let .note(m), let .reply(m): m.seq
        case let .tools(items): items.first?.seq
        case .worked: nil
        case let .gap(g): g.seq
        }
    }
}

/// A done card row going off in a new thread (Start it in a new thread):
/// off the next message, ticked or asked about, from the moment it's sent,
/// so two agents never both do it; back on only if the start fails. The
/// other rows stay as they are.
public struct CarryOnTaken: Equatable, Sendable {
    public let index: Int
    public let ticked: Bool
    public let explained: Bool

    /// Takes the row off: what it had, for `restore`.
    public static func take(_ index: Int, picked: inout Set<Int>, explained: inout Set<Int>) -> CarryOnTaken {
        let taken = CarryOnTaken(index: index, ticked: picked.contains(index), explained: explained.contains(index))
        picked.remove(index)
        explained.remove(index)
        return taken
    }

    /// Whether a start's card is older than one of `cards` (each a reply's
    /// seq, Turns.doneCardSeq): what it made is no longer worth keeping,
    /// and must never replace a newer card's.
    public static func isLate(_ card: Int?, after cards: [Int?]) -> Bool {
        cards.contains { ($0 ?? .min) > (card ?? .min) }
    }

    /// The start failed: the row back as it was. On a pick-one card a row
    /// picked meanwhile keeps it, as only one can be.
    public func restore(picked: inout Set<Int>, explained: inout Set<Int>, pickOne: Bool) {
        if ticked, !(pickOne && !picked.isEmpty) { picked.insert(index) }
        if self.explained { explained.insert(index) }
    }
}
