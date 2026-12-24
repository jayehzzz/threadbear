import Foundation

/// A GitHub pull request's repo and number, from a link to it.
public struct PRRef: Hashable, Sendable {
    public var owner: String
    public var repo: String
    public var number: Int

    /// The PR a link opens, whatever comes after its number, or nil.
    public init?(_ address: String) {
        let link = /https:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.][A-Za-z0-9_.\-]*)\/([A-Za-z0-9_.][A-Za-z0-9_.\-]*)\/pull\/([0-9]{1,10})(?:[\/?#].*)?/
            .ignoresCase().dotMatchesNewlines()
        guard let match = address.trimmingCharacters(in: .whitespacesAndNewlines).wholeMatch(of: link),
              let number = Int(match.output.3), number > 0 else { return nil }
        owner = String(match.output.1)
        repo = String(match.output.2)
        self.number = number
    }

    /// Its own page: the one address its title and state are kept under.
    public var url: String { "https://github.com/\(owner)/\(repo)/pull/\(number)" }
}

/// What a pull request's pill says, for a link whose words name the PR
/// ("#72", "PR #72", "Timer confirmation #72"). One whose words are part of a
/// sentence stays a link. The Mac's rules (PrName in
/// desktop/core/src/pull_requests.rs), kept the same by
/// shared/cases/pr-names.json.
public struct PRName: Equatable, Sendable {
    /// "#72", or "app#72" when the link's words named the repo.
    public var label: String
    /// The link's own name for it, else GitHub's title, cut short.
    public var words: String?

    /// Nil when the link stays a link. `title`: GitHub's, once it's known.
    public init?(words written: String, pr: PRRef, title: String? = nil) {
        guard let name = Self.name(written.trimmingCharacters(in: .whitespacesAndNewlines), pr) else { return nil }
        label = name.label
        words = name.words ?? title.flatMap { $0.isEmpty ? nil : Self.short($0) }
    }

    /// The name for a PR's chip in a message, whatever its link says: a long
    /// title is cut to its first few words.
    public init(chip title: String, pr: PRRef) {
        if let name = PRName(words: title, pr: pr) { self = name; return }
        let number = "#\(pr.number)"
        var rest = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if rest.hasPrefix(number + " ") { rest.removeFirst(number.count) } else if rest.hasSuffix(number) { rest.removeLast(number.count) }
        rest = rest.trimmingCharacters(in: .whitespaces)
        label = number
        words = rest.isEmpty ? nil : Self.short(rest)
    }

    private static func name(_ words: String, _ pr: PRRef) -> (label: String, words: String?)? {
        let number = "#\(pr.number)"
        if (PRRef(words) ?? PRRef("https://\(words)")) == pr { return ("\(pr.repo)\(number)", nil) }
        if let said = words.wholeMatch(of: /(?:pull request|pr) (.*)/.ignoresCase()) {
            let rest = said.output.1.trimmingCharacters(in: .whitespaces)
            if rest == number || rest == String(pr.number) { return (number, nil) }
        }
        guard words.hasSuffix(number) else { return nil }
        let before = String(words.dropLast(number.count))
        if before.isEmpty { return (number, nil) }
        if [pr.repo, "\(pr.owner)/\(pr.repo)"].contains(where: { $0.lowercased() == before.lowercased() }) { return (words, nil) }
        guard before.hasSuffix(" ") else { return nil }
        let name = before.trimmingCharacters(in: .whitespaces)
        let last = name.split(separator: " ").last?.lowercased() ?? ""
        guard name.contains(" "), name.count <= nameRoom, !leadsToANumber.contains(last),
              let end = last.last, !":,(-\u{2013}\u{2014}".contains(end) else { return nil }
        return (number, name)
    }

    /// The first few words of a title, with an ellipsis when some are left off.
    static func short(_ title: String) -> String {
        let room = 22
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if title.count <= room { return title }
        var out = ""
        for word in title.split(whereSeparator: \.isWhitespace) {
            let more = out.isEmpty ? String(word) : "\(out) \(word)"
            if more.count > room { break }
            out = more
        }
        return (out.isEmpty ? String(title.prefix(room)) : out) + "…"
    }

    /// The longest name of a link's own a pill shows; a longer one stays a link.
    private static let nameRoom = 40
    /// Words that lead up to a PR's number in a sentence, so the words before
    /// it aren't its name: "fixed in #72", "the open PR #72".
    private static let leadsToANumber: Set<String> = [
        "a", "after", "and", "as", "at", "before", "by", "for", "from", "in", "into", "is", "of", "on",
        "or", "per", "pr", "prs", "pull", "request", "see", "than", "the", "to", "via", "was", "with",
    ]
}

/// A PR's title and state as its thread's runner knows them (phone:prStates,
/// backend API 175).
public struct PRFact: Codable, Hashable, Sendable {
    public enum State: String, Codable, Sendable { case open, draft, merged, closed }
    public var url: String
    public var state: State
    public var title: String?

    public init(url: String, state: State, title: String? = nil) {
        self.url = url
        self.state = state
        self.title = title
    }
}

/// A line of a message in pieces: its words, and the links drawn as pills.
public enum PRPiece: Equatable, Sendable {
    case words(AttributedString)
    /// `link` is the link's own address (`/files`), `written` its words.
    case pill(PRRef, link: URL, written: String)

    public static func pieces(_ text: AttributedString) -> [PRPiece] {
        var out: [PRPiece] = []
        for (link, range) in text.runs[\.link] {
            let part = AttributedString(text[range])
            let written = String(part.characters)
            if let link, let pr = PRRef(link.absoluteString), PRName(words: written, pr: pr) != nil {
                out.append(.pill(pr, link: link, written: written))
            } else if case let .words(before) = out.last {
                out[out.count - 1] = .words(before + part)
            } else {
                out.append(.words(part))
            }
        }
        return out
    }
}
