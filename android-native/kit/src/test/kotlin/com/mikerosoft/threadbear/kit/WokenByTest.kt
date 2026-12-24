package com.mikerosoft.threadbear.kit

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.io.File
import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The message that woke a thread, as every app draws it (shared/cases/woken-by.json). */
class WokenByTest {
    @Test fun itFollowsTheSharedCases() {
        val cases = (parseJson(File("../../shared/cases/woken-by.json").readText()) as JsonObject).arr("cases")!!
        assertTrue(cases.size >= 15)
        for (c in cases) {
            val o = c as JsonObject
            val name = o.str("name")
            val by = WokenBy.of(MailReply.read(o.obj("input")!!))
            if (o["expect"] is JsonNull) { assertNull(by, name); continue }
            val want = o.obj("expect")!!
            assertNotNull(by, name)
            assertEquals(want.str("from"), by.from, name)
            assertEquals(want.str("initials"), by.initials, name)
            assertEquals(want.num("hue")!!.toInt(), by.hue, name)
            assertEquals(want.strings("words"), by.words, name)
            assertEquals(want.str("open"), by.link?.label, name)
        }
    }

    @Test fun aNoteIsUnreadUntilSomethingIsSent() {
        val reply = MailReply("r1", "Priya", text = "Here.", at = "2026-11-15T01:30:00.000Z")
        assertEquals(Instant.parse("2026-11-15T01:30:00Z"), reply.sentAt)
        val note = PhoneMessage(4, Role.NOTE, "Priya wrote.", at = Instant.EPOCH, reply = reply)
        assertTrue(Turns.replyUnread(note, listOf(note)))
        assertFalse(Turns.replyUnread(note, listOf(note, PhoneMessage(5, Role.USER, "Go", at = Instant.EPOCH))))
        // Anyone else's message never passes for one.
        assertFalse(Turns.bringsReply(PhoneMessage(6, Role.USER, "x", origin = "phone", at = Instant.EPOCH, reply = reply)))
    }
}
