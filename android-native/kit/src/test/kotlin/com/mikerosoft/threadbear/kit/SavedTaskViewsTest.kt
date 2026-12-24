package com.mikerosoft.threadbear.kit

import java.io.File
import java.time.OffsetDateTime
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

class SavedTaskViewsTest {
    /** The cases the Mac's task_views.rs is held to, and the iPhone's, the website's and the runner's copies run. */
    @Test fun theSharedCases() {
        val cases = (parseJson(File("../../shared/cases/task-views.json").readText()) as JsonObject).arr("cases")!!.map { it as JsonObject }
            .filter { it.obj("differs")?.containsKey("android") != true }
        assertTrue(cases.size >= 200)
        for (c in cases) {
            val name = c.str("name")
            val view = SavedTaskView.read(c.obj("view")!!)!!
            val task = c.obj("task")
            if (task == null) {
                val want = c.obj("expect")!!
                assertEquals(want.bool("showsClosed") to want.bool("showsAgentAdded"), view.showsClosed to view.showsAgentAdded, name)
                continue
            }
            val at = OffsetDateTime.parse(c.needStr("now"))
            val status = TaskStatus.entries.first { it.word == c.needStr("status") }
            val pair = TaskPair(PhoneTask.read(task), status, c.bool("needsYou") == true)
            assertEquals((c["expect"] as JsonPrimitive).booleanOrNull, view.matches(pair, TaskClock(at.toInstant(), at.offset)), name)
        }
    }

    @Test fun aListDropsOnlyTheViewsItCannotReadAndKeepsThemAsTheyCame() {
        val views = SavedTaskView.listViews(
            parseJson(
                """[
                  { "id": "v_aaaaaa", "name": "A", "filter": { "all": [] } },
                  { "name": 4 },
                  { "id": "v_bbbbbb", "name": "B", "prompt": 7 },
                  { "id": "v_cccccc", "name": "C", "filter": { "all": "x" } },
                  { "id": "v_dddddd", "name": "D", "prompt": null, "color": "red", "sort": "random", "group": "status", "filter": { "all": [], "mode": "x" } },
                  { "id": "v_eeeeee", "name": "E" },
                  { "id": "v_ffffff", "name": "F", "filter": { "all": "x", "any": [{ "field": "status", "op": "is", "values": ["done"] }] } },
                  { "id": "v_gggggg", "name": "G", "filter": { "all": "x", "any": [] } }
                ]""",
            ),
        )
        assertEquals(listOf("v_aaaaaa", "v_dddddd", "v_eeeeee", "v_ffffff"), views.map { it.id })
        // An unknown sort is left out, as on the Mac.
        assertEquals(null to TaskGroup.STATUS, views[1].sort to views[1].group)
        assertEquals("red", views[1].json.str("color"))
        assertTrue(views[3].showsClosed, "the or filter, not the all beside it, is what it asks for")
    }
}
