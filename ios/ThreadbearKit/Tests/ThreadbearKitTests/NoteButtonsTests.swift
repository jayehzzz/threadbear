import Foundation
import Testing
@testable import ThreadbearKit

/// The buttons in an opened note's box, as the Mac's `note_buttons`
/// (desktop/gpui/src/rows/note.rs): which show, and what each sends.
@Suite struct NoteButtonsTests {
    let now = Date(timeIntervalSince1970: 1_800_000_000)

    let hibernate = NoteCard(kind: "hibernate", headline: "Hibernating", detail: "until 11:37 am")
    let quiet = NoteCard(kind: "archive", headline: "Archived by Quiet inbox", detail: "nothing for you")

    func note(_ seq: Int, _ text: String, card: NoteCard? = nil) -> PhoneMessage {
        PhoneMessage(seq: seq, role: .note, text: text, noteCard: card, at: now)
    }

    func thread(snoozedUntil: Date? = nil, untilRestart: Bool? = nil, archived: Bool = false) -> PhoneThread {
        PhoneThread(threadId: "t", title: "T", cwd: "~/x", preview: "", lastActivityAt: now,
                    snoozedUntil: snoozedUntil, snoozedUntilRestart: untilRestart, archivedAt: archived ? now : nil)
    }

    func buttons(_ note: PhoneMessage, in messages: [PhoneMessage]? = nil, _ thread: PhoneThread, newBackend: Bool = true,
                 canMove: Bool = true) -> [NoteButton] {
        NoteButton.buttons(for: NotePill(note: note), note: note, in: messages ?? [note], thread: thread,
                           now: now, canSayShouldHaveShown: newBackend, canMove: canMove)
    }

    @Test func wakeNowWhileItSleeps() {
        let sleeping = note(4, "Hibernating until 11:37 am.", card: hibernate)
        #expect(buttons(sleeping, thread(snoozedUntil: now.addingTimeInterval(600))) == [.wakeNow])
        #expect(buttons(sleeping, thread(untilRestart: true)) == [.wakeNow])
        // Awake, or its time already past: nothing to wake.
        #expect(buttons(sleeping, thread()).isEmpty)
        #expect(buttons(sleeping, thread(snoozedUntil: now.addingTimeInterval(-60))).isEmpty)
        // A schedule's note too, but not a warning.
        let scheduled = note(4, "Scheduled to wake at 9 am.", card: NoteCard(kind: "schedule", headline: "Waking at 9 am"))
        #expect(buttons(scheduled, thread(untilRestart: true)) == [.wakeNow])
        let warned = note(4, "Couldn't hibernate.", card: NoteCard(kind: "hibernate", warning: true, headline: "Couldn't hibernate"))
        #expect(buttons(warned, thread(untilRestart: true)).isEmpty)
        // Other kinds never get it.
        let login = note(4, "Moved to claude-3: claude-1 hit its limit.", card: NoteCard(kind: "login", headline: "Switched login"))
        #expect(buttons(login, thread(untilRestart: true)).isEmpty)
    }

    @Test func aLaterHibernateOrWakeNoteTakesItAway() {
        let first = note(4, "Hibernating until 11:37 am.", card: hibernate)
        let asleep = thread(snoozedUntil: now.addingTimeInterval(600))
        let reply = PhoneMessage(seq: 5, role: .assistant, text: "Hibernating is fine.", at: now)
        let login = note(6, "Moved to claude-3: claude-1 hit its limit.")
        // Only notes below it count, and only those that slept or woke.
        #expect(buttons(first, in: [first, reply, login], asleep) == [.wakeNow])
        for later in [note(7, "Hibernating until noon.", card: hibernate), note(7, "Hibernating until noon."),
                      note(7, "Moved to Hibernating by Mike."), note(7, "Woke: the check fired."), note(7, "Woken by Mike."),
                      note(7, "Back.", card: NoteCard(kind: "wake", headline: "Woke"))] {
            #expect(buttons(first, in: [first, reply, later], asleep).isEmpty)
        }
        // A note above it doesn't.
        let earlier = note(2, "Woke: the check fired.")
        #expect(buttons(first, in: [earlier, first], asleep) == [.wakeNow])
    }

    @Test func shouldveShownMeOnAQuietInboxArchiveWhileArchived() {
        let archivedNote = note(9, "Archived by Quiet inbox: nothing for you.", card: quiet)
        #expect(buttons(archivedNote, thread(archived: true)) == [.shouldHaveShown])
        // Back in the inbox, or an older backend that can't take the verdict.
        #expect(buttons(archivedNote, thread()).isEmpty)
        #expect(buttons(archivedNote, thread(archived: true), newBackend: false).isEmpty)
        // Archived some other way: not Quiet inbox's to learn from.
        let byMike = note(9, "Archived by Mike.", card: NoteCard(kind: "archive", headline: "Archived"))
        #expect(buttons(byMike, thread(archived: true)).isEmpty)
    }

    /// A usage limit's switch ("Out of Claude: now on Gemini Neon."), as
    /// the runner's card for it (shared/cases/note-cards.json).
    func outOf(kind: String = "model", headline: String = "Out of Claude", warning: Bool = true) -> PhoneMessage {
        note(6, "Out of Claude: now on Gemini Neon.\nYour Google login ran out of its Claude allowance. The pool carried on with Gemini Neon.\nModel: Claude Opus 5.5 → Gemini Neon.",
             card: NoteCard(kind: kind, warning: warning, headline: headline, detail: "now on Gemini Neon",
                            facts: [NoteFact(label: "From", value: "Claude Opus 5.5"), NoteFact(label: "To", value: "Gemini Neon")],
                            full: "Your Google login ran out of its Claude allowance. The pool carried on with Gemini Neon."))
    }

    @Test func moveToOnAUsageLimitsSwitch() {
        // A model's allowance or a whole login's, asleep or not.
        #expect(buttons(outOf(), thread()) == [.moveTo])
        #expect(buttons(outOf(kind: "login"), thread()) == [.moveTo])
        #expect(buttons(outOf(kind: "login", headline: "Out of room"), thread(archived: true)) == [.moveTo])
        // Not where the composer's chip can't change the model.
        #expect(buttons(outOf(), thread(), canMove: false).isEmpty)
        // Not a switch someone made, a plain login move, or a note that only
        // starts the same.
        let changed = note(6, "Model changed by Mike on Mon 21 Dec, 9:17 am.\nModel: Opus → Gemini Neon.",
                           card: NoteCard(kind: "model", headline: "Model changed", detail: "by Mike", full: ""))
        #expect(buttons(changed, thread()).isEmpty)
        let moved = note(6, "Moved to claude-3: claude-1 hit its limit.", card: NoteCard(kind: "login", headline: "Moved to claude-3"))
        #expect(buttons(moved, thread()).isEmpty)
        #expect(buttons(outOf(warning: false), thread()).isEmpty)
        #expect(buttons(outOf(kind: "other"), thread()).isEmpty)
        #expect(buttons(outOf(kind: "folder"), thread()).isEmpty)
        // A runner before the card: its sentence alone reads as other.
        #expect(buttons(note(6, "Out of Claude: now on Gemini Neon."), thread()).isEmpty)
    }

    @Test func eachButtonSendsItsChange() {
        #expect(NoteButton.wakeNow.change == .wake)
        #expect(NoteButton.wakeNow.change?.json == ["wake": true])
        #expect(NoteButton.shouldHaveShown.change == .unarchiveWithVerdict(.shouldHaveShown))
        #expect(NoteButton.shouldHaveShown.change?.json == ["unarchive": true, "verdict": "shouldHaveShown"])
        // Move to… opens the model picker instead, whose pick sends the change.
        #expect(NoteButton.moveTo.change == nil)
        #expect(NoteButton.moveTo.label == "Move to…")
        #expect(BackendCompatibility.shouldHaveShownAPIVersion == 156)
        // Plain words for VoiceOver, no em dashes.
        for button in NoteButton.allCases {
            #expect(!button.label.isEmpty && !button.hint.isEmpty)
            #expect(!(button.label + button.hint).contains("\u{2014}"))
        }
    }

    func detail(_ fake: FakeBackend, _ id: String) async throws -> ThreadDetail? {
        for try await detail in fake.thread(id) { return detail }
        return nil
    }

    /// The `-ThreadbearNotes` samples: the hibernating one's note has Wake
    /// now, the usage limit's switch Move to… and the Quiet inbox one
    /// Should've shown me, and each tap does what it says.
    @Test func theSamplesShowThemAndTheFakeTakesThem() async throws {
        let fake = FakeBackend(now: now, turnDelay: .zero, notes: true)
        for (id, shows) in [("nap", [NoteButton.wakeNow]), ("notes", [.moveTo, .shouldHaveShown])] {
            let d = try #require(try await detail(fake, id))
            let shown = d.messages.filter { $0.role == .note }.flatMap {
                NoteButton.buttons(for: NotePill(note: $0), note: $0, in: d.messages, thread: d.thread, now: now,
                                   canSayShouldHaveShown: true, canMove: true)
            }
            #expect(shown == shows)
            for change in shows.compactMap(\.change) {
                _ = try await fake.update(threadId: id, change: change)
            }
        }
        #expect(try await detail(fake, "nap")?.thread.snoozedUntil == nil)
        #expect(try await detail(fake, "notes")?.thread.archivedAt == nil)
    }
}
