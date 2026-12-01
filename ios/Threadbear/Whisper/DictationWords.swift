import Foundation
import Observation

/// Names Whisper should spell right, given to it as a prompt the way Voice
/// Type on the Mac does ("Convex, Tailscale, Sammy Cam."): on Mike's own
/// recordings that fixed most misheard names, and kept capitals and
/// punctuation on short dictations. Starts with words anyone running coding
/// agents says; Settings › Dictation › Words changes them.
@MainActor @Observable
final class DictationWords {
    static let shared = DictationWords()
    private static let key = "dictation.words"

    static let defaults = ["Threadbear", "Claude", "Codex", "Convex", "GitHub", "PR", "worktrees",
                           "Tailscale", "Slack", "Notion", "Cloudflare", "Vercel", "Whisper"]

    private(set) var words: [String]
    /// Called when the user edits the word list on this phone: `(before, after)` for Convex sync & rollback.
    var onUserChange: ((_ before: [String], _ after: [String]) -> Void)?

    private init() {
        words = UserDefaults.standard.stringArray(forKey: Self.key) ?? Self.defaults
        // `-ThreadbearAddWords "A, B"` at launch adds to the list and keeps
        // them: how a Mac's own words get onto a phone without typing them.
        if let extra = UserDefaults.standard.string(forKey: "ThreadbearAddWords") {
            add(extra.split(separator: ",").map(String.init))
        }
    }

    /// Whether the user has explicitly customized words on this phone before sync existed.
    var hasCustomSavedWords: Bool {
        UserDefaults.standard.stringArray(forKey: Self.key) != nil
    }

    func applySynced(_ synced: [String]) {
        if words != synced { words = synced }
        saveLocal()
    }

    /// Clears saved words when unpairing so one deployment's private words never seed another.
    func resetForUnpair() {
        UserDefaults.standard.removeObject(forKey: Self.key)
        words = Self.defaults
    }

    func add(_ new: [String]) {
        let before = words
        var seen = Set(words.map { $0.lowercased() })
        for word in new.map({ $0.trimmingCharacters(in: .whitespaces) }) where !word.isEmpty {
            if seen.insert(word.lowercased()).inserted { words.append(word) }
        }
        saveAndNotify(before: before)
    }

    func remove(at offsets: IndexSet) {
        let before = words
        words.remove(atOffsets: offsets)
        saveAndNotify(before: before)
    }

    func restoreDefaults() {
        let before = words
        words = Self.defaults
        saveAndNotify(before: before)
    }

    /// Whisper's prompt: "A, B, C." (nil for none).
    var prompt: String? { words.isEmpty ? nil : words.joined(separator: ", ") + "." }

    private func saveLocal() { UserDefaults.standard.set(words, forKey: Self.key) }

    private func saveAndNotify(before: [String]) {
        saveLocal()
        onUserChange?(before, words)
    }
}
