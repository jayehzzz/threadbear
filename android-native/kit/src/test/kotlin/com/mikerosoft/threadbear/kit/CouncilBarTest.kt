package com.mikerosoft.threadbear.kit

import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject

/** A running council's stage bar, read from the thread row (Mike, 20 Dec 2026). */
class CouncilBarTest {
    private val row = Json.parseToJsonElement(
        """{"stage":"measuring","startedAt":"2026-12-20T10:00:00.000Z","canFinish":true,"models":[{"name":"Grok","status":"Grok running Evidence 1","active":true},{"name":"Codex","status":"Codex dropped out","out":true},7],"later":1}""",
    ).jsonObject

    @Test fun readsLenientlyAndLightsTheStage() {
        val bar = PhoneCouncil.read(row)!!
        assertEquals(listOf(PhoneCouncil.Mark.DONE, PhoneCouncil.Mark.NOW, PhoneCouncil.Mark.AHEAD, PhoneCouncil.Mark.AHEAD), bar.marks)
        assertEquals(listOf("Grok running Evidence 1", "Codex dropped out"), bar.models.map { it.status })
        assertTrue(bar.models[0].active && bar.models[1].out)
        assertTrue(PhoneCouncil("answer", "").marks.all { it == PhoneCouncil.Mark.AHEAD })
        assertEquals("Attacks (round 3)", PhoneCouncil("attacks", "", round = 3).label(2))
    }

    @Test fun minutesSoFarAndPresses() {
        val bar = PhoneCouncil.read(row)!!
        val start = Instant.parse("2026-12-20T10:00:00Z")
        assertEquals("1 min so far", bar.soFar(start.plusSeconds(5)))
        assertEquals("16 min so far", bar.soFar(start.plusSeconds(16 * 60)))
        assertEquals("1 h 15 min so far", bar.soFar(start.plusSeconds(75 * 60)))
        assertEquals("Stopping…", bar.pendingWords(PhoneCouncil.Press.STOP))
        assertNull(bar.pendingWords(null))
        assertFalse(PhoneCouncil.taken(PhoneCouncil.Press.FINISH, bar))
        assertTrue(PhoneCouncil.taken(PhoneCouncil.Press.FINISH, bar.copy(finishing = true)))
        assertTrue(PhoneCouncil.taken(PhoneCouncil.Press.STOP, null))
        assertEquals("/council finish", PhoneCouncil.Press.FINISH.command)
    }
}
