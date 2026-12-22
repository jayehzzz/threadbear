import Foundation

/// A button bottom right of an opened note's box, for what can be done
/// about what the note says, as the Mac's (desktop/gpui/src/rows/note.rs,
/// `note_buttons`). The Mac's Show schedules and Open Usage aren't here:
/// the phone has no screen for either.
public enum NoteButton: String, Sendable, Hashable, CaseIterable, Identifiable {
    /// On a hibernate or schedule note while the thread still sleeps.
    case wakeNow
    /// On a note saying Quiet inbox archived it, while it's still archived.
    case shouldHaveShown
    /// On a note saying a usage limit moved the thread ("Out of Claude: now
    /// on Gemini Neon."): opens the composer's model picker, and a pick
    /// there moves it as the chip's does. No change of its own (`change`
    /// is nil); the thread's page opens the picker.
    case moveTo

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .wakeNow: "Wake now"
        case .shouldHaveShown: "Should've shown me"
        case .moveTo: "Move to…"
        }
    }

    /// What VoiceOver says it does.
    public var hint: String {
        switch self {
        case .wakeNow: "Brings this thread back to the inbox now"
        case .shouldHaveShown: "Brings it back, and teaches Quiet inbox to show threads like this"
        case .moveTo: "Pick a login, pool or model to move this thread to"
        }
    }

    /// What it asks the runner to do (phone:update); nil for one that
    /// opens something on the phone instead (Move to…).
    public var change: ThreadChange? {
        switch self {
        case .wakeNow: .wake
        case .shouldHaveShown: .unarchiveWithVerdict(.shouldHaveShown)
        case .moveTo: nil
        }
    }

    /// The buttons a note's box shows. `note` is the note's row and
    /// `messages` the thread's, in order; `thread` as the phone shows it
    /// now, so a tap here takes its button away at once.
    /// `canSayShouldHaveShown`: the backend takes the verdict
    /// (`BackendCompatibility.shouldHaveShownAPIVersion`). `canMove`: the
    /// thread's model can be changed from here, as the composer's chip.
    public static func buttons(for pill: NotePill, note: PhoneMessage, in messages: [PhoneMessage],
                               thread: PhoneThread, now: Date = .now, canSayShouldHaveShown: Bool,
                               canMove: Bool) -> [NoteButton] {
        var buttons: [NoteButton] = []
        if [.hibernate, .schedule].contains(pill.kind), !pill.warning, sleeps(thread, now: now),
           !messages.contains(where: { $0.seq > note.seq && sleepsOrWakes($0) }) {
            buttons.append(.wakeNow)
        }
        if canSayShouldHaveShown, pill.kind == .archive, pill.headline.contains("Quiet inbox"), thread.archivedAt != nil {
            buttons.append(.shouldHaveShown)
        }
        if canMove, pill.isOutOf {
            buttons.append(.moveTo)
        }
        return buttons
    }

    /// Hibernating now: until a time still to come, or until the runner restarts.
    static func sleeps(_ thread: PhoneThread, now: Date) -> Bool {
        thread.snoozedUntilRestart == true || (thread.snoozedUntil.map { $0 > now } ?? false)
    }

    /// A later note that put the thread to sleep again or woke it, so an
    /// earlier one's Wake now is out of date (the Mac's `later_hibernate`).
    static func sleepsOrWakes(_ message: PhoneMessage) -> Bool {
        guard message.role == .note else { return false }
        if let kind = message.noteCard?.kind, kind == "hibernate" || kind == "wake" { return true }
        let text = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return ["Hibernat", "Moved to Hibernating", "Woke", "Woken"].contains { text.hasPrefix($0) }
    }
}
