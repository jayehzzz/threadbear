import Foundation

/// A message from a schedule or another thread's agent folds to one line
/// until it's tapped open: the schedule's name or the sending thread, then
/// its gist (Mike, 3 Dec 2026: email doorbell checks and threads briefing
/// each other each ran a card tall). Follows `UserMessage::folds` and
/// `UserMessage::gist` in ThreadbearCore (desktop/core/src/reducer/row.rs).
extension PhoneMessage {
    /// A schedule's message or another thread's agent's. A move's note,
    /// the runner's own messages and Mike's don't fold.
    public var folds: Bool {
        isFromSchedule || agentHeader.map { $0.movedTo == nil } ?? false
    }

    /// The folded line's words: what a schedule's check found when it found
    /// something (the brief is the same every run), or else the message's
    /// first sentence, without its Markdown.
    public var gist: String {
        let body = if isFromSchedule, let header = ScheduledHeader(text) {
            header.body
        } else if let header = agentHeader {
            header.body
        } else {
            text
        }
        if let at = body.range(of: FoldedMessage.found, options: .backwards) {
            return FoldedMessage.checkFound(String(body[at.upperBound...]))
                ?? FoldedMessage.firstSentence(String(body[..<at.lowerBound]))
        }
        return FoldedMessage.firstSentence(body)
    }

    /// What a schedule's check found, when it found something: the first
    /// line after "Its check found this:", clipped as the gist is (the
    /// Mac's `UserMessage::check_found`).
    public var checkFound: String? {
        guard isFromSchedule, let body = ScheduledHeader(text)?.body,
              let at = body.range(of: FoldedMessage.found, options: .backwards) else { return nil }
        return FoldedMessage.checkFound(String(body[at.upperBound...]))
    }
}

public enum FoldedMessage {
    static let found = "Its check found this:"

    /// The first line of words in what follows "Its check found this:".
    static func checkFound(_ after: String) -> String? {
        firstLine(words(after)).map { clip(foundWords($0)) }
    }

    /// The message the thread started with, once the transcript reaches back
    /// that far: a schedule's or another thread's message there sets the
    /// thread up, so it stays open where later ones fold
    /// (`TranscriptModel::opening_message` on the Mac).
    public static func openingSeq(_ messages: [PhoneMessage], atStart: Bool) -> Int? {
        atStart ? messages.first { $0.role == .user }?.seq : nil
    }

    /// A check's line as words: a check that prints tab-separated fields
    /// after its words ("PR #65178 changed: OPEN\t2\t2\t893d05f9…") keeps
    /// only the words, as the fields drew as wide gaps and a commit's whole
    /// hash on the folded line (Mike, 18 Dec 2026); the whole output is in
    /// the opened message. Runs of spaces close up too (`found_words`).
    static func foundWords(_ line: String) -> String {
        var words = Substring(line)
        if let tab = line.firstIndex(of: "\t"), !line[..<tab].trimmingCharacters(in: .whitespaces).isEmpty {
            words = line[..<tab]
        }
        return words.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    /// Its first line of words, up to the first full stop, question or
    /// exclamation mark followed by a space.
    static func firstSentence(_ markdown: String) -> String {
        guard let line = firstLine(words(markdown)) else { return "" }
        let end = [". ", "? ", "! "]
            .compactMap { line.range(of: $0)?.lowerBound }
            .min()
            .map { line.index(after: $0) } ?? line.endIndex
        return clip(String(line[..<end]))
    }

    /// At most 300 characters: the line truncates long before that, and a
    /// whole paragraph needn't be laid out to be cut.
    static func clip(_ line: String) -> String {
        line.count > 300 ? String(line.prefix(300)) + "…" : line
    }

    static func firstLine(_ words: String) -> String? {
        words.split(separator: "\n", omittingEmptySubsequences: false)
            .lazy
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first { !$0.isEmpty }
    }

    /// Markdown as its plain words, a line per line of text: code blocks'
    /// content counts, pictures and rules don't (`markdown_words` on the Mac).
    static func words(_ markdown: String) -> String {
        lines(MarkdownBlock.parse(markdown)).joined(separator: "\n")
    }

    private static func lines(_ blocks: [MarkdownBlock]) -> [String] {
        blocks.flatMap { block -> [String] in
            switch block {
            case let .paragraph(text), let .heading(_, text), let .listItem(text, _, _, _):
                text.split(separator: "\n", omittingEmptySubsequences: false).map { inline(String($0)) }
            case let .code(source, _), let .rich(_, source):
                source.components(separatedBy: "\n")
            case let .draft(draft):
                draft.source.components(separatedBy: "\n")
            case let .quote(inner):
                lines(inner)
            case let .table(header, _, rows):
                ([header] + rows).map { $0.map(inline).joined(separator: "\t") }
            case .rule, .image:
                []
            }
        }
    }

    /// One line's inline Markdown (bold, code, links) as its words.
    private static func inline(_ line: String) -> String {
        guard let parsed = try? AttributedString(markdown: line, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) else {
            return PreviewText.plain(line)
        }
        return String(parsed.characters)
    }
}
