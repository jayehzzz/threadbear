import Foundation
import Testing
@testable import ThreadbearKit

/// Notes, wakes and a schedule's folded message as pills on a line, as the
/// Mac draws them (desktop/core/src/reducer/note_view.rs).
@Suite struct NotePillTests {
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    func note(_ text: String, card: NoteCard? = nil) -> PhoneMessage {
        PhoneMessage(seq: 5, role: .note, text: text, noteCard: card, at: t0)
    }

    @Test func aLiftedHoldIsItsOwnKind() {
        let lifted = NotePill(note: note("You've written here, so its agent is back.", card: NoteCard(kind: "outside", headline: "Hold lifted")))
        #expect(lifted.kind == .lifted)
        let held = NotePill(note: note("An email started this, so it is read-only.", card: NoteCard(kind: "outside", headline: "Held after an email")))
        #expect(held.kind == .outside)
    }

    @Test func aRunnersCardSaysWhatThePillShows() throws {
        let card = NoteCard(kind: "hibernate", headline: "Hibernating", detail: "until 11:37 am",
                            facts: [NoteFact(label: "At the latest", value: "Fri 18 Dec, 11:37 am"), NoteFact(label: "Empty", value: " ")])
        let pill = NotePill(note: note("Hibernating until 11:37 am.", card: card))
        #expect(pill.kind == .hibernate)
        #expect(!pill.warning)
        #expect(pill.headline == "Hibernating")
        #expect(pill.detail == "until 11:37 am")
        #expect(pill.facts == [NoteFact(label: "At the latest", value: "Fri 18 Dec, 11:37 am")])
        #expect(pill.opens)
        // A kind the phone doesn't know yet draws as other.
        #expect(NotePill(note: note("x", card: NoteCard(kind: "worktree", headline: "Worktree"))).kind == .other)
        #expect(NotePill(note: note("x", card: NoteCard(kind: "login", warning: true, headline: "Out of room"))).warning)
    }

    @Test func theCardDecodesWhenThereAndIsLeftOutWhenNot() throws {
        let json = #"{"seq": 5, "role": "note", "text": "Archived by Quiet inbox: nothing for you.", "at": 1800000000000,"#
            + #""noteCard": {"kind": "archive", "headline": "Archived by Quiet inbox", "detail": "nothing for you", "facts": [{"label": "Judged by", "value": "Opus"}]}}"#
        let message = try JSONDecoder().decode(PhoneMessage.self, from: Data(json.utf8))
        #expect(message.noteCard?.kind == "archive")
        #expect(message.noteCard?.facts?.first?.value == "Opus")
        // A card that doesn't parse leaves the row whole.
        let broken = #"{"seq": 5, "role": "note", "text": "Hi.", "at": 1800000000000, "noteCard": {"kind": 3}}"#
        let plain = try JSONDecoder().decode(PhoneMessage.self, from: Data(broken.utf8))
        #expect(plain.noteCard == nil)
        #expect(plain.text == "Hi.")
    }

    /// A follow-up's note opens the thread it was started in, not a box
    /// (API 167); without the id it's the words it was.
    @Test func aStartedFollowUpsNoteLinksToItsThread() throws {
        let json = #"{"seq": 5, "role": "note", "text": "Started a new thread from a follow-up: \"Run the upload end-to-end test\".", "at": 1800000000000,"#
            + #""noteCard": {"kind": "other", "headline": "Started a new thread", "detail": "Run the upload end-to-end test"}, "startedThreadId": "th_new"}"#
        let message = try JSONDecoder().decode(PhoneMessage.self, from: Data(json.utf8))
        let pill = NotePill(note: message)
        #expect(pill.startedThreadId == "th_new")
        #expect(!pill.opens)
        #expect(try JSONDecoder().decode(PhoneMessage.self, from: JSONEncoder().encode(message)).startedThreadId == "th_new")
        var older = message
        older.startedThreadId = nil
        #expect(NotePill(note: older).startedThreadId == nil)
        #expect(NotePill(note: older).opens)
    }

    @Test func aModelNoteIsItsOwnKind() {
        let changed = NotePill(note: note("Model changed by Mike on Mon 21 Dec, 9:17 am.", card: NoteCard(kind: "model", headline: "Model changed", detail: "by Mike")))
        #expect(changed.kind == .model)
        #expect(!changed.isOutOf)
    }

    /// A usage limit's switch, as the runner sends it
    /// (shared/cases/note-cards.json, "usage limit switches model on the
    /// same Google login"): the box says only the sentence, as the pill
    /// and the facts say the rest.
    @Test func aUsageLimitsSwitchDecodesItsCardAndBoxWords() throws {
        let text = "Out of Claude: now on Gemini Neon.\nYour Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with Gemini Neon on the same login.\nModel: Claude Opus 5.5 → Gemini Neon.\nClaude back: Thu 24 Dec, 2:36 pm."
        let sentence = "Your Google login ran out of its Claude allowance (Google keeps it separate from Gemini's). The pool carried on with Gemini Neon on the same login."
        let row: [String: Any] = [
            "seq": 5, "role": "note", "text": text, "at": 1_800_000_000_000,
            "noteCard": ["kind": "model", "warning": true, "headline": "Out of Claude", "detail": "now on Gemini Neon",
                         "facts": [["label": "From", "value": "Claude Opus 5.5"], ["label": "To", "value": "Gemini Neon"],
                                   ["label": "Claude back", "value": "Thu 24 Dec, 2:36 pm"]],
                         "full": sentence],
        ]
        let message = try JSONDecoder().decode(PhoneMessage.self, from: JSONSerialization.data(withJSONObject: row))
        #expect(message.noteCard?.kind == "model")
        #expect(message.noteCard?.full == sentence)
        let pill = NotePill(note: message)
        #expect(pill.kind == .model)
        #expect(pill.warning)
        #expect(pill.isOutOf)
        #expect(pill.pillText == "Out of Claude now on Gemini Neon")
        #expect(pill.full == sentence)
        #expect(pill.facts.map(\.label) == ["From", "To", "Claude back"])
        #expect(pill.opens)
        // A whole login's: the key, still out of room.
        let login = NotePill(note: note(text, card: NoteCard(kind: "login", warning: true, headline: "Out of room", detail: "now on claude-3")))
        #expect(login.kind == .login && login.isOutOf)
    }

    @Test func theCardsFullIsTheBoxsWords() {
        let text = "Login changed by Mike on Mon 21 Dec, 9:17 am.\nIt had run out."
        let facts = [NoteFact(label: "From", value: "claude-1"), NoteFact(label: "To", value: "claude-3")]
        // Absent: the whole text, as before.
        #expect(NotePill(note: note(text, card: NoteCard(kind: "login", headline: "Login changed", facts: facts))).full == text)
        // Present: just that.
        #expect(NotePill(note: note(text, card: NoteCard(kind: "login", headline: "Login changed", facts: facts, full: "It had run out."))).full == "It had run out.")
        // Empty: no sentence in the box, only its facts, and it still opens for them.
        let bare = NotePill(note: note(text, card: NoteCard(kind: "login", headline: "Login changed", facts: facts, full: "")))
        #expect(bare.full == "")
        #expect(bare.opens)
        // Empty with nothing else to show: nothing to open.
        #expect(!NotePill(note: note(text, card: NoteCard(kind: "login", headline: "Login changed", full: ""))).opens)
        // Left out of the JSON when there's none, so an older phone's row is the same.
        let encoded = try? JSONEncoder().encode(NoteCard(kind: "login", headline: "Login changed"))
        #expect(encoded.map { String(decoding: $0, as: UTF8.self).contains("full") } == false)
    }

    @Test func withoutACardTheSentenceGivesTheHeadline() {
        // A short first clause is the headline, the rest its detail.
        let moved = NotePill(note: note("Moved to claude-3: claude-1 hit its 5-hour limit, back at 6:10 pm."))
        #expect(moved.kind == .other)
        #expect(moved.headline == "Moved to claude-3")
        #expect(moved.detail == "claude-1 hit its 5-hour limit, back at 6:10 pm")
        #expect(moved.full == "Moved to claude-3: claude-1 hit its 5-hour limit, back at 6:10 pm.")
        #expect(moved.opens)
        // Short enough on its own: nothing more to open.
        let short = NotePill(note: note("Session restarted"))
        #expect(short.headline == "Session restarted")
        #expect(short.detail == nil)
        #expect(!short.opens)
        // Long, with no short clause: its first words, cut at a word.
        let long = NotePill(note: note("Something happened to this thread that nobody planned for and it took a while to sort out."))
        #expect(long.headline == "Something happened to this thread that nobody planned…")
        #expect(long.opens)
        // A quote in the first clause isn't a headline.
        #expect(NotePill(note: note("Ran \"npm ci\": done")).headline == "Ran \"npm ci\": done")
    }

    @Test func aNoteThatCouldntWarns() {
        for text in ["Couldn't resume the earlier session.", "Didn't run the worktree's setup (npm ci): its patch changed.",
                     "Can't reach the runner.", "Won't wake: the schedule was deleted."] {
            #expect(NotePill(note: note(text)).warning, "\(text)")
        }
        #expect(!NotePill(note: note("Woke at 9:00.")).warning)
    }

    @Test func aWaitIsAClockPill() {
        let one = TurnGap(seq: 4, from: t0, to: t0.addingTimeInterval(360), wokeBy: [WokeTask(kind: "agent", description: "Mine the repo")])
        let pill = NotePill(gap: one)
        #expect(pill.kind == .later)
        #expect(pill.headline == "6 min later")
        #expect(pill.detail == "Mine the repo finished")
        #expect(!pill.opens)

        let two = TurnGap(seq: 4, from: t0, to: t0.addingTimeInterval(44), wokeBy: [
            WokeTask(kind: "agent", description: "Mine the repo"),
            WokeTask(kind: "shell", description: "npm test\nand more"),
        ])
        let both = NotePill(gap: two)
        #expect(both.headline == "44s later")
        #expect(both.opens)
        #expect(both.facts == [NoteFact(label: "Sub-agent", value: "Mine the repo"), NoteFact(label: "Background job", value: "npm test")])

        // A cause cut short opens to show it whole.
        let long = TurnGap(seq: 4, from: t0, to: t0.addingTimeInterval(60), wokeBy: [WokeTask(kind: "shell", description: "git commit -m \"Fix the thing\"\n\nWith a body")])
        #expect(NotePill(gap: long).opens)

        // The runner's own reason: never opens.
        let runner = TurnGap(seq: 4, from: t0, to: t0.addingTimeInterval(480), wokeBy: two.wokeBy, runnerWake: "Codex answered")
        let woke = NotePill(gap: runner)
        #expect(woke.headline == "8 min later")
        #expect(woke.detail == "Codex answered")
        #expect(!woke.opens)
    }

    /// The Mac's `a_schedules_message_says_what_it_is`.
    @Test func aSchedulesMessageSaysWhatItIs() {
        let pill = NotePill(schedule: "Check librarian icon sweep", when: "Once, Fri 18 Dec at 18:47", found: nil, message: "\nLook at the sweep.\n")
        #expect(pill.kind == .message)
        #expect(pill.headline == "Scheduled message")
        #expect(pill.detail == "Check librarian icon sweep")
        #expect(pill.opens)
        #expect(pill.full == "")
        #expect(pill.message == "Look at the sweep.")
        #expect(pill.facts == [NoteFact(label: "Schedule", value: "Check librarian icon sweep"),
                               NoteFact(label: "Runs", value: "Once, Fri 18 Dec at 18:47")])
        // What its check found says more than the name, run to run.
        let found = NotePill(schedule: "Email doorbell", when: "", found: "2 new replies from Seth", message: "")
        #expect(found.detail == "2 new replies from Seth")
        #expect(found.facts == [NoteFact(label: "Schedule", value: "Email doorbell")])
        #expect(NotePill(schedule: " ", when: "", found: nil, message: "").detail == "Untitled")
        #expect(NotePill(schedule: "T", when: "", found: " ", message: "").detail == "T")
        // A long name is cut on the pill, whole in the box.
        let long = NotePill(schedule: "Watch the docs PR for changes to the review state and say when it merges", when: "", found: nil, message: "")
        #expect(long.detail == "Watch the docs PR for changes to the review state and…")
        #expect(long.facts.first?.value == "Watch the docs PR for changes to the review state and say when it merges")
    }

    @Test func aSchedulesMessageRowReadsItsHeader() {
        let check = PhoneMessage(seq: 5, role: .user, text: "[Scheduled: \"Release build ready\", Every 5 minutes]\n\nCheck the release build.\n\nIts check found this:\n\n```\nBuild 1490 changed: PASSED\t2\t2\t893d05f9\n```", origin: "schedule", at: .now)
        #expect(check.checkFound == "Build 1490 changed: PASSED")
        let pill = NotePill(scheduled: check)
        #expect(pill.detail == "Build 1490 changed: PASSED")
        #expect(pill.facts == [NoteFact(label: "Schedule", value: "Release build ready"),
                               NoteFact(label: "Runs", value: "Every 5 minutes")])
        #expect(pill.message?.hasPrefix("Check the release build.") == true)
        #expect(pill.message?.contains("[Scheduled:") == false)

        let brief = PhoneMessage(seq: 5, role: .user, text: "[Scheduled: \"Nightly\", Every day at 8:00]\nLook at the build.", origin: "schedule", at: .now)
        #expect(brief.checkFound == nil)
        #expect(NotePill(scheduled: brief).detail == "Nightly")
        // Mike's own words with "Its check found this:" in them aren't a schedule's.
        #expect(PhoneMessage(seq: 5, role: .user, text: "[Scheduled: \"T\", Every hour]\nIts check found this: x", at: .now).checkFound == nil)

        let bare = NotePill(scheduled: PhoneMessage(seq: 5, role: .user, text: "No header here.", origin: "schedule", at: .now))
        #expect(bare.detail == "Untitled")
        #expect(bare.message == "No header here.")
    }

    @Test func thePillsTimeIsShortForToday() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/London")!
        let locale = Locale(identifier: "en_GB")
        let now = t0
        #expect(NotePill.time(now.addingTimeInterval(-60), now: now, calendar: calendar, locale: locale).contains(":"))
        let lastWeek = NotePill.time(now.addingTimeInterval(-3 * 86400), now: now, calendar: calendar, locale: locale)
        #expect(lastWeek.contains(":") && lastWeek.count > 6)
        let longAgo = NotePill.time(now.addingTimeInterval(-30 * 86400), now: now, calendar: calendar, locale: locale)
        #expect(!longAgo.contains(":"))
    }
}
