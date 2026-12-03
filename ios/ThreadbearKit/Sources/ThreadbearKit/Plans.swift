import Foundation

/// A Plan first plan on the phone (backend API 72): its title, the card it
/// waits on, and the file it's shared as.
public enum Plans {
    /// The tool Claude puts its plan to Mike with. Its approval is the plan's
    /// Go ahead (allow) and Send back (deny).
    public static let toolName = "ExitPlanMode"

    /// Whether a thread's open card is a plan waiting for Go ahead.
    public static func waiting(_ pending: PendingApproval?) -> Bool {
        if case let .approval(_, name, _, _, _, _, _) = pending { return name == toolName }
        return false
    }

    /// The plan a waiting card is for: the row its planSeq names, never just
    /// the newest plan, as the card can go up before its plan's row and an
    /// older plan's Go ahead would approve this one (Codex review, 11 Nov).
    /// Nil until that row is here, and for a card from an older runner.
    /// Whether this plan can be sent back from its sheet: it's the newest
    /// here, and no waiting card names a different one (whose row hasn't
    /// come yet: a message now would send that one back, Codex review, 11 Nov).
    public static func canSendBack(_ plan: PhoneMessage, pending: PendingApproval?, in messages: [PhoneMessage]) -> Bool {
        guard latest(in: messages)?.seq == plan.seq else { return false }
        if waiting(pending), case let .approval(_, _, _, _, _, planSeq?, _) = pending { return planSeq == plan.seq }
        return true
    }

    public static func plan(for pending: PendingApproval?, in messages: [PhoneMessage]) -> PhoneMessage? {
        guard waiting(pending), case let .approval(_, _, _, _, _, planSeq?, _) = pending else { return nil }
        return messages.last { $0.plan && $0.seq == planSeq }
    }

    /// Whether that card's Go ahead can be given from the phone: the runner
    /// offers only Deny there when the line it shows isn't all of it.
    public static func canGoAhead(_ pending: PendingApproval?) -> Bool {
        if waiting(pending), case let .approval(_, _, _, options, _, _, _) = pending { return options.contains(.allow) }
        return false
    }

    /// The newest plan in a thread's messages.
    public static func latest(in messages: [PhoneMessage]) -> PhoneMessage? {
        messages.last { $0.plan }
    }

    /// The plan's first heading, else its first line, without Markdown marks.
    public static func title(of text: String) -> String {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: true).map { $0.trimmingCharacters(in: .whitespaces) }
        let line = lines.first { $0.hasPrefix("#") } ?? lines.first { !$0.isEmpty } ?? ""
        let bare = line.drop { $0 == "#" }.trimmingCharacters(in: .whitespaces)
            .replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: "")
        return bare.isEmpty ? "Plan" : String(bare.prefix(120))
    }

    /// The plan without its title line, for the card's few lines under it.
    public static func body(of text: String) -> String {
        var lines = text.components(separatedBy: "\n")
        if let first = lines.firstIndex(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty }),
           lines[first].trimmingCharacters(in: .whitespaces).hasPrefix("#") {
            lines.removeSubrange(...first)
        }
        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The card's few lines under the title: up to six, a line each, with
    /// steps kept as a numbered list and bullets as dots, as the Mac and the
    /// website draw them; headings lose their marks, tables and rules go,
    /// and a code block ends it.
    public static func preview(of body: String) -> String {
        var out: [String] = []
        for raw in body.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") { break }
            if line.isEmpty || line.hasPrefix("|") || line == "---" { continue }
            var l = Substring(line)
            if l.first == "#" {
                while l.first == "#" { l = l.dropFirst() }
            } else if let bullet = l.firstMatch(of: /^[-*+]\s+/) {
                l = "• " + l[bullet.range.upperBound...]
            }
            out.append(l.trimmingCharacters(in: .whitespaces))
            if out.count == 6 { break }
        }
        return out.joined(separator: "\n")
    }

    /// What became of a plan (`planDecision`, backend API 76), as its card
    /// marks it on the Mac: nil while it waits.
    public static func decisionLabel(_ decision: String?) -> String? {
        switch decision {
        case "go": "Approved"
        case "revise": "Sent back"
        default: nil
        }
    }

    /// A file name for sharing: the title in lowercase words, `plan.md` if
    /// there are none.
    public static func fileName(for text: String) -> String {
        let words = title(of: text).lowercased().components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
        let slug = words.prefix(8).joined(separator: "-")
        return (slug.isEmpty ? "plan" : slug) + ".md"
    }
}
