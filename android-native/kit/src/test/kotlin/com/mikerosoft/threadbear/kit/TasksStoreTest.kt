package com.mikerosoft.threadbear.kit

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement

@OptIn(ExperimentalCoroutinesApi::class)
class TasksStoreTest {
    /** A backend whose task lists arrive, and whose changes are answered, when the test says. */
    private class Server : ConvexTransport {
        class Call(val name: String, val args: Map<String, JsonElement>, val answer: CompletableDeferred<String> = CompletableDeferred())
        val lists = HashMap<String, MutableStateFlow<String?>>()
        val calls = ArrayList<Call>()
        var refuseLists: TransportError? = null
        override val connected = MutableStateFlow(true)
        override suspend fun query(name: String, args: Map<String, JsonElement>) = "null"
        override suspend fun action(name: String, args: Map<String, JsonElement>) = "null"
        override suspend fun mutation(name: String, args: Map<String, JsonElement>): String = Call(name, args).also { calls += it }.answer.await()
        override fun subscribe(name: String, args: Map<String, JsonElement>): Flow<String> = flow {
            refuseLists?.let { throw it }
            emitAll(list(args["runnerId"].toString().trim('"')).filterNotNull())
        }
        fun list(runner: String) = lists.getOrPut(runner) { MutableStateFlow(null) }
        fun revs() = calls.map { it.args["rev"].toString().toInt() }
    }

    private class Page(val test: TestScope, choices: TaskChoices = TaskChoices(), input: TasksInput = TasksInput(canEdit = true, canSettle = true)) {
        val server = Server()
        val backend = PhoneBackend(server, "tok")
        var saved: TaskChoices? = null
        var at: Instant = Instant.parse("2026-12-19T12:00:00Z")
        val store = TasksStore(test.backgroundScope, choices, { backend }, { saved = it }, { ZoneOffset.UTC }, { at })
        val state get() = store.state.value

        init { store.give(input) }

        fun follow(runner: String = "mac") = test.backgroundScope.launch { store.follow(backend, runner) }.also { test.runCurrent() }

        fun send(vararg tasks: PhoneTask, runner: String = "mac") {
            server.list(runner).value = tasks.joinToString(",", "[", "]") { t ->
                val due = t.due?.let { ""","due":"$it"""" } ?: ""
                val priority = t.priority?.let { ""","priority":"$it"""" } ?: ""
                """{"id":"${t.id}","number":${t.number},"projectId":"p1","type":"task","title":"${t.title}","state":"${t.state.wire}","threadIds":[],"order":1,"rev":${t.rev}$due$priority}"""
            }
            test.runCurrent()
        }

        fun answer(call: Int, text: String) { server.calls[call].answer.complete(text); test.runCurrent() }
        fun shown(n: Int) = assertNotNull(state.tasks["k$n"]).task
        fun listed() = state.sections.flatMap { it.rows }.map { (it as TaskViewRow.Task).line.task.number }
    }

    @Test fun aChangeShowsAtOnceAndStaysUntilTheListHasIt() = runTest {
        val p = Page(this)
        assertFalse(p.state.loaded)
        p.follow()
        p.send(task(1, rev = 3))
        assertTrue(p.state.loaded)
        p.store.change(p.shown(1), listOf(TaskEdit.Due("2026-12-24")))
        assertEquals("2026-12-24", p.shown(1).due)
        runCurrent()
        assertEquals(listOf(3), p.server.revs())
        p.answer(0, """{"rev":4}""")
        assertEquals("2026-12-24", p.shown(1).due, "landed, but the list hasn't come yet")
        p.send(task(1, rev = 4, due = "2026-12-24"))
        // The list has it: the next one from elsewhere shows as it is.
        p.send(task(1, rev = 5, due = "2026-12-30"))
        assertEquals("2026-12-30", p.shown(1).due)
        assertNull(p.state.editNote)
    }

    @Test fun changesToOneTaskGoOneAfterAnotherEachFromTheRevTheLastMade() = runTest {
        val p = Page(this)
        p.follow()
        p.send(task(1, rev = 3))
        val shown = p.shown(1)
        p.store.change(shown, listOf(TaskEdit.Priority("high")))
        p.store.change(shown, listOf(TaskEdit.Due("2026-12-24")))
        runCurrent()
        assertEquals(listOf(3), p.server.revs(), "the second waits")
        p.answer(0, """{"rev":4}""")
        assertEquals(listOf(3, 4), p.server.revs())
        // The list has the first and not the second: both still show.
        p.send(task(1, rev = 4, priority = "high"))
        assertEquals("high" to "2026-12-24", p.shown(1).let { it.priority to it.due })
    }

    @Test fun aChangeMadeOnACopyAnotherDeviceHasSinceChangedIsRefusedNotWrittenOverIt() = runTest {
        val p = Page(this)
        p.follow()
        p.send(task(1, rev = 3))
        val stale = p.shown(1) // a sheet left open
        p.send(task(1, rev = 4, due = "2026-12-30"))
        p.store.change(stale, listOf(TaskEdit.Due(null)))
        p.store.change(stale, listOf(TaskEdit.Priority("low")))
        runCurrent()
        assertEquals(listOf(3), p.server.revs(), "from the rev it was made on, not the newest")
        p.answer(0, "null")
        assertEquals("That task changed on another device. Here's how it is now.", p.state.editNote)
        assertEquals("2026-12-30" to null, p.shown(1).let { it.due to it.priority })
        assertEquals(1, p.server.calls.size, "the change made on top of it goes too")
        p.store.clearEditNote()
        assertNull(p.state.editNote)
    }

    @Test fun aFailedChangeIsPutBackWithTheReason() = runTest {
        val p = Page(this)
        p.follow()
        p.send(task(1, rev = 3))
        p.store.change(p.shown(1), listOf(TaskEdit.Priority("high")))
        runCurrent()
        p.server.calls[0].answer.completeExceptionally(TransportError.Server("Too many task changes"))
        runCurrent()
        assertEquals("Too many task changes" to null, p.state.editNote to p.shown(1).priority)
    }

    @Test fun aTickedTaskStaysInItsPlaceAMomentThenGoes() = runTest {
        val p = Page(this)
        p.follow()
        p.send(task(1), task(2))
        p.store.tick(p.shown(1))
        assertEquals(PhoneTask.State.DONE, p.shown(1).state)
        assertEquals(setOf(1, 2), p.listed().toSet())
        advanceTimeBy(1500)
        assertEquals(listOf(2), p.listed())
        assertEquals(1 to 1, p.state.hiddenClosedCount to p.state.openCount)
        // Ticked while done tasks show, it stays, ticked.
        p.store.choose(p.state.choices.copy(show = TaskShow(closed = true)))
        assertEquals(setOf(1, 2), p.listed().toSet())
    }

    @Test fun anOlderBackendOnlyTicks() = runTest {
        val p = Page(this, input = TasksInput(canEdit = false))
        p.follow()
        p.send(task(1, rev = 3))
        p.store.change(p.shown(1), listOf(TaskEdit.Priority("high")))
        p.store.tick(p.shown(1))
        runCurrent()
        assertEquals(listOf("phone:setTaskState"), p.server.calls.map { it.name })
        assertEquals("\"done\"", p.server.calls[0].args["state"].toString())
    }

    @Test fun agentFinishedGoesWithANewStatusOrBySayingItIsnt() = runTest {
        val given = TasksInput(canEdit = true, canSettle = true, agentFinished = mapOf("k1" to "th1", "k2" to "th2"))
        val p = Page(this, input = given)
        p.follow()
        p.send(task(1), task(2), task(3))
        assertEquals(setOf("k1", "k2"), p.state.finished)
        // The status it has, picked again: it isn't finished.
        p.store.pick(p.shown(1), TaskStatus.TODO)
        assertEquals(setOf("k2"), p.state.finished)
        runCurrent()
        assertEquals("phone:update" to "\"th1\"", p.server.calls[0].let { it.name to it.args["threadId"].toString() })
        p.server.calls[0].answer.completeExceptionally(TransportError.Network("no"))
        runCurrent()
        assertEquals(setOf("k1", "k2"), p.state.finished, "put back")
        // Another status moves it, and the mark goes.
        p.store.pick(p.shown(2), TaskStatus.DOING)
        assertEquals(setOf("k1") to PhoneTask.State.DOING, p.state.finished to p.shown(2).state)
        // The runner's list drops it, then says so again later: marked again.
        p.store.give(given.copy(agentFinished = emptyMap()))
        p.store.give(given)
        assertEquals(setOf("k1", "k2"), p.state.finished)
    }

    @Test fun anotherRunnersTasksReplaceTheseAndAChangeOnItsWayStillGoes() = runTest {
        val p = Page(this)
        val mac = p.follow()
        p.send(task(1, "mac's", rev = 3))
        val shown = p.shown(1)
        p.store.change(shown, listOf(TaskEdit.Priority("high")))
        p.store.change(shown, listOf(TaskEdit.Due("2026-12-24")))
        runCurrent()
        mac.cancel()
        p.follow("mini")
        assertFalse(p.state.loaded)
        p.send(task(1, "mini's"), runner = "mini")
        assertNull(p.shown(1).priority, "the same id on another runner is another task")
        p.answer(0, """{"rev":4}""")
        assertEquals(listOf("\"mac\"", "\"mac\""), p.server.calls.map { it.args["runnerId"].toString() })
    }

    @Test fun aListThatFailsSaysSoKeepsWhatItHasAndTriesAgain() = runTest {
        val p = Page(this)
        p.follow().cancel()
        p.server.refuseLists = TransportError.Server("Couldn't read that")
        p.follow()
        assertEquals("Couldn't read that" to false, p.state.loadNote to p.state.loaded)
        p.server.refuseLists = null
        p.server.list("mac").value = "[]"
        advanceTimeBy(2100)
        assertEquals(null to true, p.state.loadNote to p.state.loaded)
    }

    @Test fun choicesAreRememberedAndAViewThatWentFallsBack() = runTest {
        val picked = TaskChoices(TaskFilter.View("v_a"), TasksLayout.MONTH, TaskSort.DUE, TaskGroup.PROJECT, TaskShow(true, true, false))
        assertEquals(picked, TaskChoices.of(picked.saved()::get))
        assertEquals(TaskChoices(), TaskChoices.of { null })
        val p = Page(this, picked)
        // No list yet: All shows, and the choice waits for it.
        assertEquals(TaskFilter.All to picked, p.state.filter to p.state.choices)
        fun views(text: String) = SavedTaskView.listViews(parseJson(text))
        p.store.give(p.state.input.copy(views = views("""[{"id":"v_a","name":"Mine","sort":"priority"}]""")))
        assertEquals(TaskFilter.View("v_a") to "Mine", p.state.filter to p.state.title(p.state.filter))
        assertEquals(TaskSort.PRIORITY to TaskGroup.PROJECT, p.state.sort to p.state.group, "the view's own sort holds, and no grouping of its own leaves yours")
        assertNull(p.saved)
        p.store.give(p.state.input.copy(views = emptyList()))
        assertEquals(TaskFilter.All, p.saved?.filter)
    }

    @Test fun midnightMovesTodayAndTheDayShownWithIt() = runTest {
        val p = Page(this)
        p.at = Instant.parse("2027-01-01T00:00:01Z")
        p.store.refreshDay()
        assertEquals(listOf(LocalDate.of(2027, 1, 1)), listOf(p.state.today, p.state.selectedDay, p.state.month).distinct())
        // A day picked by hand stays.
        p.store.showDay(LocalDate.of(2027, 1, 9))
        p.at = Instant.parse("2027-01-02T00:00:01Z")
        p.store.refreshDay()
        assertEquals(LocalDate.of(2027, 1, 9), p.state.selectedDay)
        p.store.showMonth(1)
        assertEquals(LocalDate.of(2027, 2, 1) to LocalDate.of(2027, 2, 1), p.state.month to p.state.selectedDay)
        p.store.showToday()
        assertEquals(LocalDate.of(2027, 1, 2), p.state.selectedDay)
    }
}
