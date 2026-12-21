package com.mikerosoft.threadbear.kit

import java.io.File
import java.time.Instant
import kotlinx.serialization.json.JsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The Mac's testSchedulesAndOtherThreadsFoldToTheirGist (row_text_tests.rs), and ScheduledHeaderTests.swift. */
class FoldedMessageTest {
    private fun user(text: String, origin: String? = null, seq: Int = 1) =
        PhoneMessage(seq = seq, role = Role.USER, text = text, origin = origin, at = Instant.ofEpochSecond(0))

    private fun scheduled(text: String) = user(text, origin = "schedule")

    @Test fun schedulesAndOtherThreadsFoldToTheirGist() {
        val check = scheduled(
            "[Scheduled: \"Email doorbell\", Every 5 minutes]\nThe live runner now runs it. Delete this schedule first.\n\nIts check found this:\n\n```\n\nThe live runner (5ce84b969) now has the doorbell.\nMore output\n```",
        )
        assertTrue(FoldedMessage.folds(check))
        assertEquals("The live runner (5ce84b969) now has the doorbell.", FoldedMessage.gist(check))
        val inline = scheduled("[Scheduled: \"T\", Every hour]\nBrief.\n\nIts check found this: the news")
        assertEquals("the news", FoldedMessage.gist(inline), "a check's words on its own line")
        val plain = scheduled("[Scheduled: \"T\", Every hour]\n**Check** the `doorbell` is live. Then report.")
        assertEquals("Check the doorbell is live.", FoldedMessage.gist(plain))

        val agent = user("[Sent by the agent in the thread \"Email inbox\" (a5be0d95)]\n\nFrom thread a5be0d95, replying to your note. Thanks!\n\n1. One\n2. Two")
        assertTrue(FoldedMessage.folds(agent))
        assertEquals("From thread a5be0d95, replying to your note.", FoldedMessage.gist(agent))
        val subject = user("[Sent by the agent in the thread \"T\" (12345678)]\n\n**Doorbell is live. Shipped**\n\nThe rest.")
        assertEquals("Doorbell is live.", FoldedMessage.gist(subject), "send_message's subject leads, bold on its own line")
        val oneLine = user("[Sent by the agent in the thread \"T\" (12345678)]\n\nNo full stop here")
        assertEquals("No full stop here", FoldedMessage.gist(oneLine))
        val long = user("[Sent by the agent in the thread \"T\" (12345678)]\n\n${"word ".repeat(100)}")
        assertEquals(301, FoldedMessage.gist(long).length, "cut at 300 with an ellipsis")
        assertTrue(FoldedMessage.gist(long).endsWith("…"))

        assertFalse(FoldedMessage.folds(user("[Sent by the agent before moving to /tmp]\n\nGo.")), "a move's note stays a card")
        assertFalse(FoldedMessage.folds(user("Woke for mail", origin = "runner")))
        assertFalse(FoldedMessage.folds(user("Mike's own words")))
        assertFalse(FoldedMessage.folds(user("[Sent by the agent in the thread \"x\" (abc)]\n\nHi.", origin = "phone")), "Mike typing the header is still Mike")
    }

    @Test fun aSchedulesCheckFoundIsItsFirstLine() {
        val check = scheduled(
            "[Scheduled: \"Watch PR\", Every hour]\nSay if it changed.\n\nIts check found this:\n\n```\nPR #65178 changed: OPEN\t2\t893d05f9\nMore\n```",
        )
        assertEquals("PR #65178 changed: OPEN", FoldedMessage.checkFound(check), "up to the first tab")
        assertNull(FoldedMessage.checkFound(scheduled("[Scheduled: \"T\", Every hour]\nJust the brief.")), "nothing found")
        assertNull(FoldedMessage.checkFound(scheduled("[Scheduled: \"T\", Every hour]\nBrief.\n\nIts check found this:\n\n")), "found nothing to say")
        assertNull(FoldedMessage.checkFound(user("[Sent by the agent in the thread \"T\" (12345678)]\n\nIts check found this: x")), "only a schedule's")
    }

    @Test fun theOpeningMessageIsKnownOnceTheStartIsLoaded() {
        val reply = PhoneMessage(seq = 14, role = Role.ASSISTANT, text = "b", at = Instant.ofEpochSecond(0))
        val messages = listOf(user("a", seq = 13), reply, user("c", seq = 15))
        assertNull(FoldedMessage.opening(messages, hasEarlier = true), "older messages may hold it")
        assertEquals(13, FoldedMessage.opening(messages, hasEarlier = false))
        assertNull(FoldedMessage.opening(listOf(reply), hasEarlier = false))
    }

    @Test fun readsTheScheduledLine() {
        val header = ScheduledHeader.parse("[Scheduled: \"Check \"prod\", again\", Once, Tue 28 Oct at 15:30]\nIs it up?\nSay so.")
        assertEquals(ScheduledHeader("Check \"prod\", again", "Once, Tue 28 Oct at 15:30", "Is it up?\nSay so."), header)
        assertNull(ScheduledHeader.parse("Just a message"))
        assertNull(ScheduledHeader.parse("[Scheduled: no quotes]"))
        assertEquals("", ScheduledHeader.parse("[Scheduled: \"T\", Every hour]")?.body)
        assertEquals("Go.\n```\nx\n```", ScheduledHeader.parse("[Scheduled: \"T\", Every hour]\n\nGo.\n```\nx\n```")?.body)
    }

    /** The cases the desktop app runs too (shared/cases/folded-gist.json). */
    @Test fun gistsFollowTheSharedCases() {
        val cases = (parseJson(File("../../shared/cases/folded-gist.json").readText()) as JsonObject).arr("cases")!!
        assertTrue(cases.size >= 5)
        for (c in cases) {
            val o = c as JsonObject
            if (o.obj("differs")?.str("android") != null) continue
            val input = o.obj("input")!!
            assertEquals(o.str("expect"), FoldedMessage.gist(user(input.str("text")!!, origin = input.str("origin"))), o.str("name"))
        }
    }

    @Test fun onlyAScheduleGetsTheCard() {
        val text = "[Scheduled: \"T\", Every 5 minutes]\n\nGo."
        assertEquals("T · Every 5 minutes" to "Go.", scheduled(text).scheduledCard)
        assertNull(user(text, origin = "phone").scheduledCard)
        assertEquals("Sent by a schedule", scheduled("Go.").scheduledCard?.first)
    }
}
