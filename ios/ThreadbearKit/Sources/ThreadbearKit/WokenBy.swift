import Foundation

/// The email or message that woke a thread, as the runner hands it on
/// (`reply`, docs/protocol/hibernation.md, "The reply that woke it").
public struct MailReply: Codable, Sendable, Hashable {
    public var id: String
    public var from: String
    public var app: String?
    public var subject: String?
    public var text: String?
    public var at: String?
    public var url: String?

    public init(id: String, from: String, app: String? = nil, subject: String? = nil, text: String? = nil, at: String? = nil, url: String? = nil) {
        self.id = id
        self.from = from
        self.app = app
        self.subject = subject
        self.text = text
        self.at = at
        self.url = url
    }
}

/// That message as the Mac draws it (desktop/core's person_wait.rs, WokenBy).
/// A stranger wrote it: its words are only ever plain text, and its link is
/// one of two kinds or none. The apps' copies run the same cases
/// (shared/cases/woken-by.json).
public struct WokenBy: Equatable, Sendable {
    public struct Link: Equatable, Sendable {
        public var url: URL
        /// "Open in Slack", "Open the email".
        public var label: String
    }

    /// For a message that's only a picture, a file or a link.
    public static let noWords = "No words in this one, only a file, picture or link."

    public let from: String
    /// Up to two letters for the face, and its colour in degrees: the same
    /// person keeps the same one.
    public let initials: String
    public let hue: Int
    public let subject: String?
    public let text: String?
    public let app: String?
    public let link: Link?

    public init?(_ reply: MailReply?) {
        guard let reply else { return nil }
        let from = Self.oneLine(reply.from, 60)
        guard !from.isEmpty else { return nil }
        let app = Self.oneLine(reply.app, 24), subject = Self.oneLine(reply.subject, 200)
        let text = Self.capped(Self.shown(reply.text ?? ""), Self.textScalars).trimmingCharacters(in: .whitespacesAndNewlines)
        self.from = from
        self.app = app.isEmpty ? nil : app
        self.subject = subject.isEmpty ? nil : subject
        self.text = text.isEmpty ? nil : text
        let letters = from.split(separator: " ").compactMap { word in word.unicodeScalars.first { $0.properties.isAlphabetic || $0.properties.numericType != nil } }
        let picked = letters.count > 1 ? [letters[0], letters[letters.count - 1]] : letters
        initials = picked.isEmpty ? "?" : picked.map { String($0).uppercased() }.joined()
        hue = Int(from.utf8.reduce(UInt32(7)) { $0 &* 31 &+ UInt32($1) } % 360)
        // Only one the gate would open: a tap on it is never refused.
        if let host = Self.linkHost(reply.url), let url = reply.url.flatMap({ URL(string: $0) }), LinkCheck.kind(of: url) != .refuse {
            link = Link(url: url, label: Self.label(app: app, host: host))
        } else {
            link = nil
        }
    }

    /// Its words, the subject first; one line saying so when there are none.
    public var words: [String] {
        let said = [subject, text].compactMap { $0 }
        return said.isEmpty ? [Self.noWords] : said
    }

    /// The runner's ISO time it was sent at.
    public static func time(_ at: String?) -> Date? {
        guard let at else { return nil }
        return (try? Date(at, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) ?? (try? Date(at, strategy: .iso8601))
    }

    /// The runner sends about 2,000 of a message; more than this isn't drawn.
    private static let textScalars = 4000

    /// Without what hides or reorders the words around it (controls, bidi
    /// overrides, zero-width characters). The joiners stay: some emoji and
    /// scripts need them.
    private static func shown(_ s: String) -> String {
        var out = String.UnicodeScalarView()
        for c in s.unicodeScalars where ["\n", "\t", "\u{200c}", "\u{200d}"].contains(c) || !LinkCheck.hides(c) { out.append(c) }
        return String(out)
    }

    private static func capped(_ s: String, _ max: Int) -> String {
        String(String.UnicodeScalarView(s.unicodeScalars.prefix(max)))
    }

    /// One line, trimmed and capped.
    private static func oneLine(_ s: String?, _ max: Int) -> String {
        let words = shown((s ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ")).trimmingCharacters(in: .whitespacesAndNewlines)
        guard words.unicodeScalars.count > max else { return words }
        return capped(words, max).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }

    private static let slackApp = "slack:"

    /// Where the link goes: an https:// one to a plain host (no name or
    /// password before it, which can pass for one), or a slack:// one. None
    /// for the rest.
    private static func linkHost(_ url: String?) -> String? {
        guard let url, url.utf8.count <= 2048, url.utf8.allSatisfy({ (0x21...0x7e).contains($0) }), !url.contains("\\") else { return nil }
        if url.lowercased().hasPrefix("slack://") {
            // One that asks first is opened only up to its own cap.
            return url.utf8.count <= LinkCheck.maxAskLink ? slackApp : nil
        }
        let plain = /https:\/\/([A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*)(?::([0-9]{1,5}))?(?:[\/?#].*)?/
        guard let to = url.wholeMatch(of: plain.ignoresCase()) else { return nil }
        if let port = to.2, !(1...65535).contains(Int(port) ?? 0) { return nil }
        return to.1.lowercased()
    }

    private static let own: [String: [String]] = [
        "": ["mail.google.com", "outlook.live.com", "outlook.cloud.microsoft", "outlook.office.com", "outlook.office365.com", "mail.yahoo.com", "app.fastmail.com", "www.icloud.com"],
        "slack": ["slack.com"],
        "messenger": ["messenger.com", "facebook.com"],
        "whatsapp": ["whatsapp.com", "wa.me"],
        "instagram": ["instagram.com"],
        "telegram": ["telegram.org", "t.me"],
        "discord": ["discord.com"],
    ]

    /// The site's name when it isn't that app's own, so the words never say
    /// one place and open another.
    private static func label(app: String, host: String) -> String {
        if host == slackApp { return "Open in Slack" }
        guard (own[app.lowercased()] ?? []).contains(where: { host == $0 || host.hasSuffix("." + $0) }) else { return "Open on \(host)" }
        return app.isEmpty ? "Open the email" : "Open in \(app)"
    }
}
