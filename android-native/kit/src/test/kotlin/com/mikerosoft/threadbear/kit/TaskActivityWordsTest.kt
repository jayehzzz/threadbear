package com.mikerosoft.threadbear.kit

import com.mikerosoft.threadbear.kit.TaskActivityWords.Mark
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** The task activity timeline's words, against the cases the Mac, the iPhone and the website run too. */
class TaskActivityWordsTest {
    private fun shared(path: String): List<JsonObject> = (parseJson(File(path).readText()) as JsonObject).arr("cases")!!.map { it as JsonObject }
        .filter { it.obj("differs")?.containsKey("android") != true }

    @Test fun changesReadAsTheSharedPhrases() {
        val cases = shared("../../shared/cases/task-activity-phrases.json")
        assertTrue(cases.size > 10)
        for (c in cases) {
            val want = c.arr("expect")!!.map { it as JsonObject }.map { TaskActivityWords.Phrase(it.needStr("verb"), it.str("value"), it.str("tone"), it.str("rest")) }
            assertEquals(want, TaskActivityWords.phrases(c.needStr("input")), c.str("name"))
        }
    }

    @Test fun entriesNameTheSharedActor() {
        for (c in shared("../../shared/cases/task-activity-actor.json")) {
            val i = c.obj("input")!!
            assertEquals(c.str("expect"), TaskActivityWords.actor(i.str("by") ?: "", i.str("provider"), i.str("model")), c.str("name"))
        }
    }

    @Test fun entriesGroupIntoTheSharedTurns() {
        for (c in shared("../../shared/cases/task-activity-turns.json")) {
            val items = c.arr("input")!!.mapIndexed { n, row ->
                val (kind, by, at, thread) = (row as JsonArray).map { if (it is JsonNull) null else (it as JsonPrimitive).content }
                PhoneTaskActivity("e$n", "t", kind!!, by!!, "x", at!!, threadId = thread)
            }
            val got = TaskActivityWords.turns(items).map { "[${it.change != null},${it.comment != null}]" }
            assertEquals(c.arr("expect")!!.map { it.toString() }, got, c.str("name"))
        }
    }

    @Test fun activityReadsTheModelAndThread() = runTest {
        val t = FakeTransport()
        t.subscriptions = { _, _ ->
            listOf("""{"items":[{"id":"e","taskId":"t","kind":"updated","by":"agent","createdAt":"2026-12-10T00:00:00Z","body":"To do → Done","threadId":"th","provider":"claude","model":"claude-opus-5-5"},{"id":"odd"}]}""")
        }
        val e = PhoneBackend(t, "tok").taskActivity("mac", "t").first().single()
        assertEquals(listOf("th", "claude", "claude-opus-5-5"), listOf(e.threadId, e.provider, e.model))
    }

    @Test fun aChangesMarkIsWhatItTouchedFirst() {
        assertEquals(Mark.CREATED, TaskActivityWords.mark("created", "Created X"))
        val marks = mapOf(
            "To do → Waiting · Linked thread" to Mark.STATUS, "priority low → high" to Mark.PRIORITY, "due none → 2026-01-05" to Mark.DUE,
            "Unlinked thread" to Mark.LINK, "Changed tags" to Mark.TAGS, "Owner Done → Waiting" to Mark.OTHER,
        )
        for ((body, mark) in marks) assertEquals(mark, TaskActivityWords.mark("updated", body), body)
    }
}
