package com.mikerosoft.threadbear.kit

import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonObject

/** A note's pill and box (the Mac's note_view.rs tests), the wait line's and a schedule's. */
class NotesTest {
    private fun row(json: String) = PhoneMessage.read(parseJson(json) as JsonObject)

    @Test fun readsTheRunnersCardAndKeepsTheRowWhenItsBad() {
        val m = row(
            """{"seq":4,"role":"note","text":"Hibernating until the \"Recording ready\" check fires, or 11:37 am at the latest.","at":"2026-12-18T01:02:00.000Z",
               "noteCard":{"kind":"hibernate","headline":"Hibernating","detail":"until 11:37 am or the recording check","later":"a field from a newer runner",
                 "facts":[{"label":"Waiting on","value":"Recording ready (every 5 min)"},{"label":"At the latest","value":"Fri 18 Dec, 11:37 am"},{"label":"No value"}]}}""",
        )
        val v = NoteView.of(m)
        assertEquals(NoteKind.HIBERNATE, v.kind)
        assertFalse(v.warning)
        assertEquals("Hibernating", v.headline)
        assertEquals("until 11:37 am or the recording check", v.detail)
        assertEquals(m.text, v.full)
        assertEquals(listOf("Waiting on", "At the latest"), v.facts.map { it.label }, "a fact with no value is left out")
        assertTrue(v.opens)

        val odd = row("""{"seq":5,"role":"note","text":"Woke.","at":"2026-12-18T01:02:00.000Z","noteCard":{"kind":"teleport","warning":true,"headline":"Woke"}}""")
        assertEquals(NoteKind.OTHER, odd.noteCard?.kind, "a kind this app doesn't know yet")
        assertTrue(NoteView.of(odd).warning)
        assertFalse(NoteView.of(odd).opens, "nothing more than the pill")

        val bad = row("""{"seq":6,"role":"note","text":"Saved.","at":"2026-12-18T01:02:00.000Z","noteCard":{"kind":"saved","facts":"not a list"}}""")
        assertNull(bad.noteCard, "no headline: read from the sentence instead")
        assertEquals("Saved", NoteView.of(bad).headline)
        val notObject = row("""{"seq":7,"role":"note","text":"Saved.","at":"2026-12-18T01:02:00.000Z","noteCard":"hibernate"}""")
        assertNull(notObject.noteCard)
    }

    @Test fun aStartedFollowUpsNoteNamesItsThread() {
        val note = """{"seq":8,"role":"note","text":"Started a new thread from a follow-up: \"Run it\".","at":"2026-12-22T01:02:00.000Z""""
        assertEquals("th_new", row("$note,\"startedThreadId\":\"th_new\"}").startedThreadId)
        assertNull(row("$note}").startedThreadId, "from a runner or backend before API 167")
    }

    @Test fun aLiftedHoldIsItsOwnKind() {
        val lifted = row("""{"seq":8,"role":"note","text":"You've written here, so its agent is back.","at":"2026-12-18T01:02:00.000Z","noteCard":{"kind":"outside","headline":"Hold lifted"}}""")
        assertEquals(NoteKind.LIFTED, NoteView.of(lifted).kind)
        val held = row("""{"seq":9,"role":"note","text":"An email started this, so it is read-only.","at":"2026-12-18T01:02:00.000Z","noteCard":{"kind":"outside","headline":"Held after an email"}}""")
        assertEquals(NoteKind.OUTSIDE, NoteView.of(held).kind)
    }

    @Test fun aNoteWithNoCardIsReadFromItsSentence() {
        val moved = NoteView.sentence("Moved to alex@example.org: alex@example.net hit its 5-hour limit, back at 11:30 am.")
        assertEquals(NoteKind.OTHER, moved.kind)
        assertEquals("Moved to alex@example.org", moved.headline)
        assertEquals("alex@example.net hit its 5-hour limit, back at 11:30 am", moved.detail)
        assertTrue(moved.opens, "the box has the whole sentence")

        val short = NoteView.sentence("Woke for mail.")
        assertEquals("Woke for mail", short.headline)
        assertNull(short.detail)
        assertEquals("Woke for mail.", short.full)
        assertFalse(short.opens, "the box would only add a full stop")

        val long = NoteView.sentence("Your stopped message and pictures are saved for your next message, so nothing is lost.")
        assertTrue(long.headline.endsWith("…"))
        assertTrue(long.headline.length <= NoteView.DETAIL_CHARS + 1)
        assertEquals("Your stopped message and pictures are saved for your…", long.headline)
        assertTrue(long.opens)

        val quoted = NoteView.sentence("Hibernating until \"Check: recording\" fires: or 11:37 am.")
        assertNull(quoted.detail, "a clause with a quote in it isn't a headline")
        assertEquals("Hibernating until \"Check: recording\" fires: or 11:37 am", quoted.headline)

        assertTrue(NoteView.sentence("Couldn't make a worktree for this thread: git said no.").warning)
        assertTrue(NoteView.sentence("Didn't run the hook \"x\".").warning)
        assertTrue(NoteView.sentence("Can't reach the API.").warning)
        assertTrue(NoteView.sentence("Won't carry on by itself.").warning)
        assertFalse(NoteView.sentence("Moved to Hibernating on Fri: nothing needs you.").warning)
    }

    @Test fun theWaitLineIsAClockPill() {
        val t0 = Instant.ofEpochSecond(0)
        val restart = TurnGap(1, t0, t0.plusSeconds(480), runnerWake = "The Threadbear app restarted onto f49286a47")
        val v = NoteView.gap(restart)
        assertEquals(NoteKind.LATER, v.kind)
        assertEquals("8 min later", v.headline)
        assertEquals("The Threadbear app restarted onto f49286a47", v.detail)
        assertFalse(v.opens)

        val one = NoteView.gap(TurnGap(1, t0, t0.plusSeconds(360), listOf(WokeTask("agent", "Mine the repo"))))
        assertEquals("Mine the repo finished", one.detail)
        assertFalse(one.opens, "one thing, and it fits")

        val two = NoteView.gap(TurnGap(1, t0, t0.plusSeconds(44), listOf(WokeTask("agent", "Mine the repo"), WokeTask("agent", "Check the docs\nand more"))))
        assertEquals("44s later", two.headline)
        assertEquals("Mine the repo and Check the docs", two.detail)
        assertTrue(two.opens)
        assertEquals(listOf(NoteFact("Sub-agent", "Mine the repo"), NoteFact("Sub-agent", "Check the docs")), two.facts)

        val long = "Run the whole test suite on the check host and report what failed"
        val cut = NoteView.gap(TurnGap(1, t0, t0.plusSeconds(60), listOf(WokeTask("command", long))))
        assertTrue(cut.detail!!.endsWith("…"))
        assertTrue(cut.opens, "the cause didn't fit")
        assertEquals("Background job", cut.facts.single().label)

        val quiet = NoteView.gap(TurnGap(1, t0, t0.plusSeconds(1)))
        assertEquals("Moments later", quiet.headline)
        assertNull(quiet.detail)
        assertFalse(quiet.opens)
    }

    @Test fun aSchedulesMessageSaysWhatItIs() {
        val v = NoteView.schedule("Check librarian icon sweep", "Once, Fri 18 Dec at 18:47", null)
        assertEquals(NoteKind.MESSAGE, v.kind)
        assertFalse(v.warning)
        assertEquals("Scheduled message", v.headline)
        assertEquals("Check librarian icon sweep", v.detail)
        assertTrue(v.opens, "it opens into a note's box")
        assertEquals(
            listOf(NoteFact("Schedule", "Check librarian icon sweep"), NoteFact("Runs", "Once, Fri 18 Dec at 18:47")),
            v.facts,
        )
        // What its check found says more than the name, run to run.
        val found = NoteView.schedule("Email doorbell", "", "2 new replies from Seth")
        assertEquals("2 new replies from Seth", found.detail)
        assertEquals(listOf(NoteFact("Schedule", "Email doorbell")), found.facts, "no Runs when it has no time")
        assertEquals("Email doorbell", NoteView.schedule("Email doorbell", "", " ").detail, "a blank find is no find")
        val untitled = NoteView.schedule(" ", "", null)
        assertEquals("Untitled", untitled.detail)
        assertEquals(listOf(NoteFact("Schedule", "Untitled")), untitled.facts)
        assertEquals("Scheduled message Untitled", untitled.pillText)
        val long = NoteView.schedule("Watch the docs PR until it merges or someone comments on it and then tell me", "Every hour", null)
        assertTrue(long.detail!!.endsWith("…"), "the pill's words are cut")
        assertEquals("Watch the docs PR until it merges or someone comments on it and then tell me", long.facts.first().value, "the box has it whole")
        assertEquals(NoteKind.MESSAGE, NoteKind.of("message"))
    }

    @Test fun thePillsTimeSaysTheDayOnlyWhenItIsntToday() {
        val zone = java.time.ZoneId.of("Asia/Singapore")
        val now = Instant.parse("2026-12-18T06:00:00Z") // Fri 2 pm there
        assertEquals("9:02 am", NoteTime.label(Instant.parse("2026-12-18T01:02:00Z"), now, zone))
        assertEquals("09:02", NoteTime.label(Instant.parse("2026-12-18T01:02:00Z"), now, zone, clock24 = true))
        assertEquals("12:30 pm", NoteTime.label(Instant.parse("2026-12-18T04:30:00Z"), now, zone))
        assertEquals("Thu 9:02 pm", NoteTime.label(Instant.parse("2026-12-17T13:02:00Z"), now, zone))
        assertEquals("2 Dec", NoteTime.label(Instant.parse("2026-12-02T01:00:00Z"), now, zone))
        assertEquals("2 Dec 2025", NoteTime.label(Instant.parse("2025-12-02T01:00:00Z"), now, zone))
    }

    private fun note(seq: Int, text: String, kind: String, headline: String, warning: Boolean = false) = row(
        """{"seq":$seq,"role":"note","text":"$text","at":"2026-11-03T03:00:00.000Z",
           "noteCard":{"kind":"$kind","warning":$warning,"headline":"$headline","facts":[{"label":"At the latest","value":"11:37 am"}]}}""",
    )

    private fun buttons(m: PhoneMessage, t: PhoneThread, all: List<PhoneMessage> = listOf(m), api: Int = BackendApi.SHOULD_HAVE_SHOWN) =
        NoteButton.of(NoteView.of(m), m.seq, t, NoteButton.lastSleepNote(all), api, NOW)

    @Test fun wakeNowShowsOnTheLatestSleepNoteWhileTheThreadSleeps() {
        val sleeping = note(4, "Hibernating until 11:37 am.", "hibernate", "Hibernating")
        val asleep = thread("a", 1, snoozed = true)
        assertEquals(listOf(NoteButton.WAKE_NOW), buttons(sleeping, asleep))
        assertEquals(listOf(NoteButton.WAKE_NOW), buttons(sleeping, asleep.copy(snoozedUntil = null, snoozedUntilRestart = true)), "until the Mac restarts")
        val schedule = note(5, "Hibernating until the check fires.", "schedule", "Waiting on a check")
        assertEquals(listOf(NoteButton.WAKE_NOW), buttons(schedule, asleep), "a schedule's note too")

        assertEquals(emptyList(), buttons(sleeping, thread("a", 1)), "awake")
        assertEquals(emptyList(), buttons(sleeping, asleep.copy(snoozedUntil = NOW.minusSeconds(60))), "its time has passed")
        val woke = msg(9, Role.NOTE, "Woke for mail.", 1.0)
        assertEquals(emptyList(), buttons(sleeping, asleep, listOf(sleeping, woke)), "a later wake note overtakes it")
        val again = note(10, "Hibernating until 2 pm.", "hibernate", "Hibernating")
        assertEquals(emptyList(), buttons(sleeping, asleep, listOf(sleeping, again)), "and a later hibernate note")
        assertEquals(listOf(NoteButton.WAKE_NOW), buttons(again, asleep, listOf(sleeping, again)), "the newest keeps it")
        assertEquals(listOf(NoteButton.WAKE_NOW), buttons(sleeping, asleep, listOf(sleeping, msg(11, Role.ASSISTANT, "Woke up and found nothing", 2.0))), "a reply isn't a note")

        val warned = note(6, "Couldn't hibernate: no schedule.", "hibernate", "Couldn't hibernate", warning = true)
        assertEquals(emptyList(), buttons(warned, asleep), "not on a warning")
        val archived = note(7, "Archived.", "archive", "Archived")
        assertEquals(emptyList(), buttons(archived, asleep), "not on another kind")
        val bare = row("""{"seq":8,"role":"note","text":"Hibernating.","at":"2026-11-03T03:00:00.000Z","noteCard":{"kind":"hibernate","headline":"Hibernating"}}""")
        assertFalse(NoteView.of(bare).opens)
        assertEquals(emptyList(), buttons(bare, asleep), "a note with no box has nowhere for it")
    }

    @Test fun shouldHaveShownMeShowsOnQuietInboxsArchiveNoteFromApi156() {
        val quiet = note(4, "Archived by Quiet inbox: it finished with nothing for you.", "archive", "Archived by Quiet inbox")
        val archived = thread("a", 1).copy(archivedAt = NOW.minusSeconds(60))
        assertEquals(listOf(NoteButton.SHOULD_HAVE_SHOWN), buttons(quiet, archived))
        assertEquals(emptyList(), buttons(quiet, archived, api = BackendApi.SHOULD_HAVE_SHOWN - 1), "an older backend")
        assertEquals(emptyList(), buttons(quiet, thread("a", 1)), "already back")
        val byHand = note(5, "Archived.", "archive", "Archived")
        assertEquals(emptyList(), buttons(byHand, archived), "archived by hand")
        assertEquals(
            """{"unarchive":true,"verdict":"shouldHaveShown"}""",
            NoteButton.SHOULD_HAVE_SHOWN.change?.json.toString(),
        )
        assertEquals("""{"wake":true}""", NoteButton.WAKE_NOW.change?.json.toString())
    }

    private val outOf = "Out of Claude: now on Gemini Neon.\nYour Google login ran out of its Claude allowance. The pool carried on with Gemini Neon on the same login.\nModel: Claude Opus 5.5 → Gemini Neon.\nClaude back: Thu 24 Dec, 2:36 pm."

    private fun outOfNote(seq: Int = 4, kind: String = "model") = row(
        """{"seq":$seq,"role":"note","text":"${outOf.replace("\n", "\\n")}","at":"2026-12-21T01:17:00.000Z",
           "noteCard":{"kind":"$kind","warning":true,"headline":"Out of Claude","detail":"now on Gemini Neon",
             "facts":[{"label":"From","value":"Claude Opus 5.5"},{"label":"To","value":"Gemini Neon"},{"label":"Claude back","value":"Thu 24 Dec, 2:36 pm"}],
             "full":"Your Google login ran out of its Claude allowance. The pool carried on with Gemini Neon on the same login."}}""",
    )

    @Test fun anOutOfNoteIsAModelWarningWhoseBoxSaysOnlyItsSentence() {
        val m = outOfNote()
        assertEquals("Your Google login ran out of its Claude allowance. The pool carried on with Gemini Neon on the same login.", m.noteCard?.full)
        val v = NoteView.of(m)
        assertEquals(NoteKind.MODEL, v.kind)
        assertTrue(v.warning)
        assertEquals("Out of Claude", v.headline)
        assertEquals("now on Gemini Neon", v.detail)
        assertEquals(m.noteCard?.full, v.full, "the box's sentence, not the whole note")
        assertEquals(listOf("From", "To", "Claude back"), v.facts.map { it.label })
        assertTrue(v.opens)
        assertEquals(NoteKind.LOGIN, NoteView.of(outOfNote(kind = "login")).kind)
    }

    @Test fun aSwitchNotesEmptyFullLeavesTheBoxNoSentence() {
        val switched = row(
            """{"seq":4,"role":"note","text":"Model changed by this thread’s agent on Mon 21 Dec, 8:15 am: Opus → Sonnet.","at":"2026-12-21T01:17:00.000Z",
               "noteCard":{"kind":"model","headline":"Model changed","detail":"by an agent","facts":[{"label":"From","value":"Opus"},{"label":"To","value":"Sonnet"}],"full":""}}""",
        )
        val v = NoteView.of(switched)
        assertEquals(NoteKind.MODEL, v.kind)
        assertFalse(v.warning)
        assertEquals("", v.full)
        assertTrue(v.opens, "its facts")
        val bare = row("""{"seq":5,"role":"note","text":"Model changed.","at":"2026-12-21T01:17:00.000Z","noteCard":{"kind":"model","headline":"Model changed","full":""}}""")
        assertFalse(NoteView.of(bare).opens, "nothing in the box")
        val older = row("""{"seq":6,"role":"note","text":"Model changed by the pool: Opus → Sonnet.","at":"2026-12-21T01:17:00.000Z","noteCard":{"kind":"other","headline":"Model changed"}}""")
        assertNull(older.noteCard?.full)
        assertEquals(older.text, NoteView.of(older).full, "an older runner's card: the whole note")
    }

    @Test fun moveToShowsOnAnOutOfNoteWhenThePhoneCanPickAModel() {
        val awake = thread("a", 1)
        fun move(m: PhoneMessage, can: Boolean = true) =
            NoteButton.of(NoteView.of(m), m.seq, awake, null, BackendApi.SHOULD_HAVE_SHOWN, NOW, canPickModel = can)
        assertEquals(listOf(NoteButton.MOVE_TO), move(outOfNote()))
        assertEquals(listOf(NoteButton.MOVE_TO), move(outOfNote(kind = "login")), "a login move too")
        assertEquals(emptyList(), move(outOfNote(), can = false), "not while the composer's chip can't change it")
        assertEquals(emptyList(), buttons(outOfNote(), awake), "off unless asked")
        assertEquals(emptyList(), move(note(5, "Model changed by the pool.", "model", "Model changed")), "a switch isn't a limit")
        assertEquals(emptyList(), move(note(6, "Couldn't switch login.", "login", "Couldn't switch login", warning = true)), "another warning")
        assertEquals(emptyList(), move(note(7, "Out of room.", "other", "Out of room", warning = true)), "a kind with no model to pick")
        assertNull(NoteButton.MOVE_TO.change, "it opens the picker, which sends the change")
        assertEquals("Move to…", NoteButton.MOVE_TO.label)
    }

    /**
     * Every card the runner sends for shared/cases/note-cards.json reads
     * back to the kind, headline and box the runner meant, and only an amber
     * Out of note offers Move to….
     */
    @Test fun theSharedNoteCardsReadBack() {
        val cases = (parseJson(java.io.File("../../shared/cases/note-cards.json").readText()) as JsonObject).arr("cases")!!.map { it as JsonObject }
        assertTrue(cases.isNotEmpty())
        for (c in cases) {
            val name = c.str("name")!!
            val input = c.str("input")!!
            val expect = c.obj("expect")!!
            val m = PhoneMessage.read(
                kotlinx.serialization.json.buildJsonObject {
                    put("seq", kotlinx.serialization.json.JsonPrimitive(1))
                    put("role", kotlinx.serialization.json.JsonPrimitive("note"))
                    put("text", kotlinx.serialization.json.JsonPrimitive(input))
                    put("at", kotlinx.serialization.json.JsonPrimitive("2026-12-21T01:17:00.000Z"))
                    put("noteCard", expect)
                },
            )
            val card = m.noteCard ?: error("$name: no card")
            assertEquals(NoteKind.of(expect.str("kind")), card.kind, name)
            assertEquals(expect.str("headline"), card.headline, name)
            val v = NoteView.of(m)
            assertEquals(expect.str("full") ?: input.trim(), v.full, name)
            val offered = NoteButton.of(v, 1, thread("a", 1), null, BackendApi.SHOULD_HAVE_SHOWN, NOW, canPickModel = true)
            // A usage limit's card is amber; "Out of disk space: ..." isn't one.
            val outOf = input.startsWith("Out of ") && expect.bool("warning") == true
            assertEquals(outOf, NoteButton.MOVE_TO in offered, name)
        }
    }
}
