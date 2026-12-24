package com.mikerosoft.threadbear.kit

import com.mikerosoft.threadbear.kit.Role.ASSISTANT
import com.mikerosoft.threadbear.kit.Role.TOOL
import com.mikerosoft.threadbear.kit.Role.USER
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonObject

class TurnsTest {
    private fun replies(items: List<ThreadItem>) = items.mapNotNull { (it as? ThreadItem.Message)?.message?.seq }

    @Test fun workAfterTheSummaryShowsTheLastThingSaidAndDoesntCrash() {
        val messages = listOf(
            msg(1, USER, "Set up the API", 0.0),
            msg(2, TOOL, "Make the keys", 5.0),
            msg(3, TOOL, "threadbear: end_turn", 10.0),
            msg(4, ASSISTANT, "- Keys made\n- Install the app next", 11.0, summary = true),
            msg(5, TOOL, "Check for the app on the phone", 20.0),
            msg(6, ASSISTANT, "Installing it myself.", 30.0),
            msg(7, TOOL, "Tap Get", 40.0),
            msg(8, TOOL, "threadbear: end_turn", 50.0),
            msg(9, ASSISTANT, "It's installed, sign in and tell me.", 60.0),
        )
        val items = Turns.fold(messages, busy = false)
        assertEquals(9, (items.last() as ThreadItem.Message).message.seq)
        assertEquals(listOf(8), Turns.replyIndexes(messages))
    }

    @Test fun workAfterTheSummaryWithNothingSaidKeepsTheSummary() {
        val body = listOf(msg(1, ASSISTANT, "- Done", 0.0, summary = true), msg(2, TOOL, "One more check", 5.0))
        assertEquals(listOf(0), Turns.replyIndexes(body))
    }

    @Test fun aFinishedTurnFoldsItsWorkAndShowsTheSummary() {
        val items = Turns.fold(listOf(
            msg(1, USER, "Fix it", 0.0),
            msg(2, ASSISTANT, "Looking.", 5.0),
            msg(3, TOOL, "Run the tests", 10.0),
            msg(4, ASSISTANT, "Done.", 120.0),
            msg(5, TOOL, "threadbear: end_turn", 132.0),
            msg(6, ASSISTANT, "- Fixed it\n- Tests pass", 133.0, summary = true),
        ), busy = false)
        assertEquals(3, items.size)
        assertEquals("Worked for 2m 13s", assertIs<ThreadItem.Worked>(items[1]).worked.title)
        assertEquals(6, (items[2] as ThreadItem.Message).message.seq)
        assertEquals(items.size, items.map { it.id }.toSet().size)
    }

    @Test fun aLongerMessageAfterTheLastStepBeatsTheBullets() {
        val items = Turns.fold(listOf(
            msg(1, USER, "Why?", 0.0),
            msg(2, TOOL, "Read x.ts", 1.0),
            msg(3, ASSISTANT, "Because the cache is keyed by folder, so two threads in one folder share a run and the second never starts its own.", 30.0),
            msg(4, TOOL, "threadbear: end_turn", 31.0),
            msg(5, ASSISTANT, "- Explained it", 31.0, summary = true),
        ), busy = false)
        assertEquals(3, (items.last() as ThreadItem.Message).message.seq)
    }

    @Test fun theTurnStillRunningIsNotFoldedAndRunnerMessagesJoinTheTurnBefore() {
        val items = Turns.fold(listOf(
            msg(1, USER, "Go", 0.0),
            msg(2, TOOL, "Build", 1.0),
            msg(3, ASSISTANT, "Built.", 2.0),
            msg(4, USER, "The app restarted", 3.0, origin = "runner"),
            msg(5, TOOL, "Check it", 4.0),
            msg(6, ASSISTANT, "Checked.", 9.0),
            msg(7, USER, "Next", 20.0),
            msg(8, TOOL, "Run", 21.0),
        ), busy = true)
        assertEquals("Worked for 9s", assertIs<ThreadItem.Worked>(items[1]).worked.title)
        assertEquals(listOf(1, 3, 6, 7), replies(items))
        assertEquals(6, items.size)
        assertIs<ThreadItem.Tools>(items[5])
    }

    @Test fun aWakeUpAfterAReplyLeavesTheReplyOnShow() {
        val items = Turns.fold(listOf(
            msg(157, USER, "Generate an image", 0.0, turn = "a"),
            msg(160, TOOL, "Draw it", 16.0, turn = "a"),
            msg(164, TOOL, "threadbear: end_turn", 20.0, turn = "a"),
            msg(166, ASSISTANT, "Here's a test bear", 23.0, turn = "a"),
            msg(170, ASSISTANT, "That wait hit its limit", 56.0, turn = "b"),
            msg(171, TOOL, "threadbear: end_turn", 58.0, turn = "b"),
            msg(173, ASSISTANT, "Still waiting on you.", 60.0, turn = "b"),
        ), busy = false)
        assertEquals(listOf(157, 166, 173), replies(items))
        val worked = assertIs<ThreadItem.Worked>(items[1]).worked
        assertTrue(worked.items.any { (it as? ThreadItem.Message)?.message?.seq == 170 })
    }

    @Test fun aWakeUpsSummaryDoesntTakeTheReplysPlace() {
        val wake = listOf(
            msg(1, USER, "Fix it", 0.0, turn = "a"),
            msg(2, TOOL, "Build", 1.0, turn = "a"),
            msg(3, ASSISTANT, "- Fixed it", 2.0, summary = true, turn = "a"),
            msg(4, ASSISTANT, "- Nothing changed", 9.0, summary = true, turn = "b"),
        )
        assertEquals(listOf(1, 3, 4), replies(Turns.fold(wake, busy = false)))
        val restart = listOf(
            msg(1, USER, "Fix it", 0.0, turn = "a"),
            msg(2, TOOL, "Build", 1.0, turn = "a"),
            msg(3, ASSISTANT, "- Fixed it", 2.0, summary = true, turn = "a"),
            msg(4, USER, "The app restarted", 3.0, origin = "runner", turn = "c"),
            msg(5, ASSISTANT, "- Fixed and checked", 9.0, summary = true, turn = "c"),
        )
        assertEquals(listOf(1, 5), replies(Turns.fold(restart, busy = false)))
    }

    @Test fun rowsWithoutATurnAreOneTurn() {
        val items = Turns.fold(listOf(msg(1, USER, "Go", 0.0), msg(2, ASSISTANT, "One.", 1.0), msg(3, ASSISTANT, "Two.", 2.0)), busy = false)
        assertEquals(listOf(1, 3), replies(items))
    }

    @Test fun aQuickAnswerHasNothingToFold() {
        assertEquals(2, Turns.fold(listOf(msg(1, USER, "Hi", 0.0), msg(2, ASSISTANT, "Hello", 2.0)), busy = false).size)
    }

    @Test fun theLastShownSkipsThreadbearsOwnTools() {
        val messages = listOf(msg(1, ASSISTANT, "Done", 0.0), msg(2, TOOL, "threadbear: end_turn", 1.0))
        assertEquals(1, Turns.lastShown(messages)?.seq)
    }

    /** A note (a follow-up started in a new thread) after the reply keeps the done card, and its ticks, as they were. */
    @Test fun theDoneCardIsKeyedPastNotes() {
        val reply = listOf(msg(1, USER, "Go", 0.0), msg(2, ASSISTANT, "Done", 1.0))
        assertEquals(2, Turns.doneCardSeq(reply))
        assertEquals(2, Turns.doneCardSeq(reply + msg(3, Role.NOTE, "Started a new thread from a follow-up", 2.0)))
        assertEquals(4, Turns.doneCardSeq(reply + msg(3, Role.NOTE, "n", 2.0) + msg(4, USER, "More", 3.0)))
        assertEquals(null, Turns.doneCardSeq(emptyList()))
    }

    @Test fun gapsSayHowLongAndWhy() {
        assertEquals("Moments later", TurnGap.later(1.0))
        assertEquals("6 min later", TurnGap.later(360.0))
        assertEquals("2 h 5 min later", TurnGap.later(125 * 60.0))
        assertEquals("A day later", TurnGap.later(25 * 3600.0))
        assertEquals("Mine the repo finished", TurnGap.cause(listOf(WokeTask("agent", "Mine the repo"), WokeTask("shell", "npm test"))))
        assertEquals("2 background jobs finished", TurnGap.cause(listOf(WokeTask("shell", ""), WokeTask("shell", " "))))
    }

    private fun shown(item: ThreadItem): String = when (item) {
        is ThreadItem.Message -> "m${item.message.seq}"
        is ThreadItem.Tools -> "tools " + item.items.joinToString(" ") { it.seq.toString() }
        is ThreadItem.Gap -> "gap " + item.gap.label
        is ThreadItem.Note -> "note ${item.message.seq}"
        is ThreadItem.Reply -> "reply ${item.message.seq}"
        is ThreadItem.Worked -> item.worked.title + ": " + item.worked.items.joinToString(", ") { shown(it) }
    }

    /** The cases the iPhone and the website run too (shared/cases/turns.json). */
    @Test fun foldingFollowsTheSharedCases() {
        val cases = (parseJson(File("../../shared/cases/turns.json").readText()) as JsonObject).arr("cases")!!
        assertTrue(cases.size >= 20)
        for (c in cases) {
            val o = c as JsonObject
            if (o.obj("differs")?.str("android") != null) continue
            val input = o.obj("input")!!
            val rows = input.arr("messages")!!.map { r ->
                val m = r as JsonObject
                val role = when (m.str("role")) {
                    "user" -> USER
                    "assistant" -> ASSISTANT
                    "note" -> Role.NOTE
                    else -> TOOL
                }
                PhoneMessage(
                    seq = m.num("seq")!!.toInt(),
                    role = role,
                    text = m.str("text")!!,
                    origin = m.str("origin"),
                    toolKind = if (role == TOOL) "command" else null,
                    summary = m.bool("summary") ?: false,
                    turn = m.str("turn"),
                    wokeBy = m.arr("wokeBy")?.map { w -> (w as JsonObject).let { WokeTask(it.str("kind")!!, it.str("description")!!) } },
                    at = T0.plusMillis((m.num("at")!! * 1000).toLong()),
                    plan = m.bool("plan") ?: false,
                    wakeReason = m.str("wakeReason"),
                    reply = m.obj("reply")?.let { MailReply.read(it) },
                )
            }
            assertEquals(o.strings("expect"), Turns.fold(rows, input.bool("busy")!!).map { shown(it) }, o.str("name"))
        }
    }

    /** Which done card rows were started in a new thread, as the iPhone and the website read it (shared/cases/started-rows.json). */
    @Test fun startedRowsFollowTheSharedCases() {
        val cases = (parseJson(File("../../shared/cases/started-rows.json").readText()) as JsonObject).arr("cases")!!
        assertTrue(cases.isNotEmpty())
        for (c in cases) {
            val o = c as JsonObject
            val input = o.obj("input")!!
            val notes = input.arr("notes")!!.map { n ->
                val m = n as JsonObject
                PhoneMessage(m.num("seq")!!.toInt(), Role.NOTE, m.str("text")!!, at = T0, startedThreadId = m.str("startedThreadId"))
            }
            val want = o.obj("expect")!!.let { e -> e.keys.associate { it.toInt() to e.str(it)!! } }
            assertEquals(want, Turns.startedRows(input.strings("next")!!, notes, input.num("card")!!.toInt()), o.str("name"))
        }
    }

    /** A start on its way is never covered by an older note, and one the Mac didn't name takes the note's thread. */
    @Test fun aNoteNamesTheThreadARowIsIn() {
        val row = CarryOnRow(2, 0, "Ship it")
        assertEquals(CarryOnOffer.Open("a"), CarryOnOffer.of(row, emptySet(), emptyMap(), "a"))
        assertEquals(CarryOnOffer.Open("a"), CarryOnOffer.of(row, emptySet(), mapOf(row to null), "a"))
        assertEquals(CarryOnOffer.Starting, CarryOnOffer.of(row, setOf(row), emptyMap(), "a"))
        assertEquals(CarryOnOffer.Start, CarryOnOffer.of(row, emptySet(), emptyMap()))
    }

    /** Opened 5 minutes into a turn, the working line counts from the turn's start, not from opening it (9 Dec). */
    @Test fun theLiveTurnStartsAtTheMessageThatStartedIt() {
        val now = T0.plusSeconds(400)
        val rows = listOf(
            msg(1, USER, "Make an event", 0.0, turn = "a"),
            msg(2, TOOL, "Read Slack", 5.0, turn = "a"),
            msg(3, ASSISTANT, "- Made it", 60.0, summary = true, turn = "a"),
            msg(4, USER, "Maybe 3pm?", 100.0, turn = "b"),
            msg(5, TOOL, "List events", 110.0, turn = "b"),
            msg(6, USER, "or 10:15", 200.0, turn = "b"),
            msg(7, TOOL, "Check calendars", 210.0, turn = "b"),
        )
        assertEquals(T0.plusSeconds(100), Turns.liveStart(rows, now))
        // Rows from before turn ids: Mike's last message starts it.
        assertEquals(T0.plusSeconds(200), Turns.liveStart(rows.map { it.copy(turn = null) }, now))
        // A turn the agent started that has written nothing yet: the phone's own count.
        assertEquals(null, Turns.liveStart(rows.take(3), now))
        // A week-old start is no start.
        assertEquals(null, Turns.liveStart(rows, T0.plusSeconds(8L * 24 * 3600)))
        // Nor does a hibernation note after the reply start one.
        val noted = rows.take(3) + msg(8, Role.NOTE, "Hibernating until 9am", 3600.0)
        assertEquals(null, Turns.liveStart(noted, T0.plusSeconds(7200)))
        // A runner clock ahead of the phone's: the phone's own count, not 0s.
        assertEquals(null, Turns.liveStart(rows, T0.plusSeconds(50)))
        // The runner's own word for it: a message into the turn doesn't move it.
        val row = PhoneThread(threadId = "t", title = "t", status = ThreadStatus.RUNNING, lastActivityAt = T0.plusSeconds(3600), turnStartedAt = T0)
        val later = T0.plusSeconds(7200)
        assertEquals(T0, row.turnStart(later))
        assertEquals(T0, row.workingSince(later))
        val wrong = row.copy(turnStartedAt = T0.minusSeconds(9L * 24 * 3600))
        assertEquals(null, wrong.turnStart(later))
        assertEquals(wrong.lastActivityAt, wrong.workingSince(later))
    }
}
