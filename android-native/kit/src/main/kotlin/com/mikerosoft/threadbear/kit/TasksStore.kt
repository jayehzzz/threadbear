package com.mikerosoft.threadbear.kit

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * How the Tasks page lays its tasks out, kept under the Mac's names
 * (desktop/core/src/task_calendar.rs, `TaskLayout`).
 */
enum class TasksLayout(val wire: String, val title: String) {
    LIST("list", "List"), BOARD("columns", "Board"), MONTH("calendar", "Month");

    companion object { fun of(wire: String?) = entries.firstOrNull { it.wire == wire } }
}

/** What the Month lists in place of its days: one of the two buttons under the grid. */
enum class MonthPanel { OVERDUE_FROM_BEFORE, UNDATED }

/** The page's choices, remembered on the phone under the iPhone's names. */
data class TaskChoices(
    /** The chip picked, as remembered; [TasksState.filter] is what it comes to with the views there are. */
    val filter: TaskFilter = TaskFilter.All,
    val layout: TasksLayout = TasksLayout.LIST,
    val sort: TaskSort = TaskSort.ADDED,
    val group: TaskGroup = TaskGroup.NONE,
    val show: TaskShow = TaskShow(),
) {
    val isCustomized: Boolean get() = sort != TaskSort.ADDED || group != TaskGroup.NONE || show != TaskShow()

    fun saved(): Map<String, String> = mapOf(
        "taskFilter" to filter.storageKey, "taskLayout" to layout.wire, "taskSort" to sort.wire, "taskGroup" to group.wire,
        "taskShowClosed" to show.closed.toString(), "taskSubtaskRows" to show.subtaskRows.toString(), "taskAgentAdded" to show.agentAdded.toString(),
    )

    companion object {
        fun of(get: (String) -> String?) = TaskChoices(
            filter = TaskFilter.of(get("taskFilter")),
            layout = TasksLayout.of(get("taskLayout")) ?: TasksLayout.LIST,
            sort = TaskSort.of(get("taskSort")) ?: TaskSort.ADDED,
            group = TaskGroup.of(get("taskGroup")) ?: TaskGroup.NONE,
            show = TaskShow(get("taskShowClosed") == "true", get("taskSubtaskRows") == "true", get("taskAgentAdded") != "false"),
        )
    }
}

/** What the page is given from the rest of the app. */
data class TasksInput(
    /** The Mac's saved views, read only here (null: it has synced none). */
    val views: List<SavedTaskView>? = null,
    val projects: List<ProjectName> = emptyList(),
    /** What each thread is doing, for its tasks' status. */
    val threadLive: Map<String, TaskThreadLive> = emptyMap(),
    /** From backend API 155 anything can change; before, only ticking off. */
    val canEdit: Boolean = false,
    /** From 161 the user can say one isn't finished; before, only a new status settles it. */
    val canSettle: Boolean = false,
    /** The open tasks an agent says it finished, by task, with the thread whose Done card it waits on. */
    val agentFinished: Map<String, String> = emptyMap(),
)

/** One heading's rows, folds applied. */
data class TaskSectionRows(val section: TaskSection, val rows: List<TaskViewRow>)

/** Everything the Tasks page draws. */
data class TasksState(
    val choices: TaskChoices = TaskChoices(),
    val input: TasksInput = TasksInput(),
    val runnerId: String? = null,
    /** False until the runner's tasks first arrive. */
    val loaded: Boolean = false,
    /** Why the tasks couldn't be read. */
    val loadNote: String? = null,
    /** Why the last change was put back. */
    val editNote: String? = null,
    val query: String = "",
    val today: LocalDate,
    /** The first of the month shown. */
    val month: LocalDate,
    val selectedDay: LocalDate,
    val monthPanel: MonthPanel? = null,
    /** The chip shown as picked. */
    val filter: TaskFilter = TaskFilter.All,
    val chips: List<TaskFilter> = TaskFilter.fixed,
    val counts: Map<TaskFilter, Int> = emptyMap(),
    val projectCounts: Map<String, Int> = emptyMap(),
    val tasks: Map<String, TaskPair> = emptyMap(),
    /** Open tasks marked "Agent finished". */
    val finished: Set<String> = emptySet(),
    val sections: List<TaskSectionRows> = emptyList(),
    /** Done and dropped ones the switch hides. */
    val hiddenClosedCount: Int = 0,
    val columns: List<TaskBoardColumn> = emptyList(),
    val monthLayout: TaskMonthLayout? = null,
) {
    /** The saved view picked, if one is. Its own sort and grouping hold while it is, as on the Mac. */
    val view: SavedTaskView? get() = filter.findView(input.views)
    val sort: TaskSort get() = view?.sort ?: choices.sort
    val group: TaskGroup get() = view?.group ?: choices.group
    val openCount: Int get() = counts[filter] ?: 0

    fun title(chip: TaskFilter): String = chip.findView(input.views)?.name ?: chip.title
    fun projectTitle(id: String): String = input.projects.firstOrNull { it.id == id }?.title ?: "Archived project"

    /** An open task's subtasks, dropped ones only with done and dropped tasks switched on. */
    fun listSubtasks(task: PhoneTask): List<TaskPair> = tasks.values
        .filter { (t, _) -> t.parentId == task.id && t.projectId == task.projectId && (choices.show.closed || t.state != PhoneTask.State.DROPPED) }
        .sortedWith(compareBy({ it.task.order }, { it.task.number }))
}

/**
 * The Tasks page's tasks and everything drawn from them (TasksStore.swift).
 * A change shows at once ([change]) and is put back with the reason if the
 * server turns it down. Everything here runs on one thread, `scope`'s.
 */
class TasksStore(
    private val scope: CoroutineScope,
    choices: TaskChoices = TaskChoices(),
    /** The backend to send to now, null once the phone's paired elsewhere. */
    private val backend: () -> PhoneBackend?,
    private val save: (TaskChoices) -> Unit = {},
    private val zone: () -> ZoneId = ZoneId::systemDefault,
    private val now: () -> Instant = Instant::now,
) {
    private val flow: MutableStateFlow<TasksState>
    val state: StateFlow<TasksState> get() = flow

    private var serverTasks: List<PhoneTask>? = null
    private var unfolded: Set<String> = emptySet()

    init {
        val today = TaskClock(now(), zone()).today
        flow = MutableStateFlow(TasksState(choices = choices, today = today, month = TaskMonth.getMonthStart(today), selectedDay = today))
    }

    // What the page picks

    fun choose(choices: TaskChoices) {
        save(choices)
        show { it.copy(choices = choices) }
    }

    fun pick(filter: TaskFilter) = choose(flow.value.choices.copy(filter = filter))
    fun search(query: String) = show { it.copy(query = query) }

    /** Unfolds or folds a task's subtasks (its id) or its quiet line ([TaskView.quietKey]). */
    fun flip(key: String) {
        unfolded = if (key in unfolded) unfolded - key else unfolded + key
        show { it }
    }

    fun clearEditNote() { flow.value = flow.value.copy(editNote = null) }

    /**
     * The day may have changed since this was drawn. The Month moves on with
     * it when it was showing the day before's.
     */
    fun refreshDay() {
        val today = TaskClock(now(), zone()).today
        if (today != flow.value.today) show {
            val followed = it.selectedDay == it.today
            it.copy(
                today = today,
                selectedDay = if (followed) today else it.selectedDay,
                month = if (followed) TaskMonth.getMonthStart(today) else it.month,
            )
        }
    }

    fun give(input: TasksInput) {
        if (input == flow.value.input) return
        settling.retainAll(input.agentFinished.keys)
        // A new list of views: a choice it no longer has falls back (to All, or
        // Pressing to its view) and is remembered so. With no list yet, the
        // remembered one waits, as the list may still be on its way.
        val choices = flow.value.choices
        val resolved = choices.filter.resolve(input.views)
        val kept = if (input.views != null && resolved != choices.filter) choices.copy(filter = resolved).also(save) else choices
        show { it.copy(input = input, choices = kept) }
    }

    // Month

    fun showMonth(by: Long) = show {
        val month = it.month.plusMonths(by)
        it.copy(month = month, selectedDay = if (month == TaskMonth.getMonthStart(it.today)) it.today else month, monthPanel = null)
    }

    fun showToday() = show { it.copy(month = TaskMonth.getMonthStart(it.today), selectedDay = it.today, monthPanel = null) }
    fun showDay(day: LocalDate) { flow.value = flow.value.copy(selectedDay = day, monthPanel = null) }
    fun showPanel(panel: MonthPanel?) { flow.value = flow.value.copy(monthPanel = panel) }

    // Following the runner

    /**
     * Reads the runner's tasks live until cancelled, again after a dropped
     * connection. The tasks already here stay up meanwhile.
     */
    suspend fun follow(backend: PhoneBackend, runnerId: String) {
        if (flow.value.runnerId != runnerId) {
            serverTasks = null
            show { it.copy(runnerId = runnerId, loadNote = null) }
        }
        while (true) {
            try {
                backend.allTasks(runnerId).collect { list ->
                    serverTasks = list
                    for (t in list) pending[Key(runnerId, t.id)]?.let { edits ->
                        edits.removeAll { (it.landedRev ?: Int.MAX_VALUE) <= t.rev }
                    }
                    show { it.copy(loadNote = null) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                show { it.copy(loadNote = words(e)) }
                if (e is TransportError.Unauthorized) return
            }
            delay(RETRY_MS)
        }
    }

    // Changing a task

    /** A task on a runner: each runner numbers its own. */
    private data class Key(val runnerId: String, val taskId: String)

    private class PendingEdit(
        val edits: List<TaskEdit>,
        /**
         * The rev of the copy it was made on: a sheet left open while another
         * device changed the task sends from it, and is refused rather than
         * writing over that change.
         */
        val baseRev: Int,
    ) {
        /** The rev the server answered with; shown until the list has it. */
        var landedRev: Int? = null
        val closes get() = edits.any { it is TaskEdit.State && (it.state == PhoneTask.State.DONE || it.state == PhoneTask.State.DROPPED) }
    }

    private val pending = HashMap<Key, MutableList<PendingEdit>>()

    /** Each task's changes go one after another, each from the rev the last one made. */
    private val chains = HashMap<Key, Job>()

    /**
     * Each task's changes from here that landed, by the rev each went from to
     * the rev it made. A change goes from the rev it was made on, moved on
     * only through these, so one made before an earlier one landed still goes,
     * and one made on a copy another device has since changed doesn't.
     */
    private val ownSteps = HashMap<Key, HashMap<Int, Int>>()

    /** Ticked off just now: kept in sight a moment, ticked, before going. */
    private val lingering = HashSet<String>()

    /** Said isn't finished here, till the runner's list drops it. */
    private val settling = HashSet<String>()

    /** Shows the change at once and sends it. */
    fun change(task: PhoneTask, edits: List<TaskEdit>) {
        val state = flow.value
        val runnerId = state.runnerId ?: return
        val canEdit = state.input.canEdit
        if (edits.isEmpty() || (!canEdit && !edits.all { it.isTick })) return
        val key = Key(runnerId, task.id)
        val entry = PendingEdit(edits, task.rev)
        pending.getOrPut(key) { ArrayList() } += entry
        // A new status settles "Agent finished": gone now, not when the
        // runner's next heartbeat says so (put back if the change is).
        if (task.id in state.input.agentFinished && edits.any { it is TaskEdit.State }) settling += task.id
        if (entry.closes && !state.choices.show.applying(state.view).closed) {
            lingering += task.id
            scope.launch {
                delay(LINGER_MS)
                lingering -= task.id
                show { it }
            }
        }
        show { it }
        val previous = chains[key]
        chains[key] = scope.launch {
            previous?.join()
            send(entry, key, canEdit)
        }
    }

    fun tick(task: PhoneTask) = change(task, TaskEdits.listTickEdits(task))

    /**
     * A status picked from a menu: the one it has, on a task an agent
     * finished, says it isn't; any other moves it.
     */
    fun pick(task: PhoneTask, status: TaskStatus) {
        if (status.isCurrent(task) && task.id in flow.value.finished) notFinished(task) else change(task, status.listEdits(task))
    }

    /** The user says it isn't finished, as on the Mac: the runner drops its note, and the mark goes at once. */
    fun notFinished(task: PhoneTask) {
        val input = flow.value.input
        val threadId = input.agentFinished[task.id] ?: return
        if (!input.canSettle || !settling.add(task.id)) return
        show { it }
        scope.launch {
            try {
                connected().update(threadId, ThreadChange.TaskNotFinished(task.id))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                settling -= task.id
                show { it.copy(editNote = words(e)) }
            }
        }
    }

    private suspend fun send(entry: PendingEdit, key: Key, canEdit: Boolean) {
        // Put back already, with one before it.
        if (pending[key]?.contains(entry) != true) return
        var rev = entry.baseRev
        while (true) rev = ownSteps[key]?.get(rev)?.takeIf { it > rev } ?: break
        val answer = try {
            if (canEdit) connected().updateTask(key.runnerId, key.taskId, rev, entry.edits)
            else connected().setTaskState(key.runnerId, key.taskId, rev, entry.closes)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return putBack(key, words(e))
        }
        // Every change after it goes too: one made while it was on its way
        // was made on top of it (a tag list, say).
        if (answer == null) return putBack(key, "That task changed on another device. Here's how it is now.")
        entry.landedRev = answer
        ownSteps.getOrPut(key) { HashMap() }[rev] = answer
        val here = flow.value.runnerId == key.runnerId
        // The list may have it already.
        if (here && (serverTasks?.firstOrNull { it.id == key.taskId }?.rev ?: 0) >= answer) pending[key]?.remove(entry)
        show { it }
    }

    /** Every change to the task still on its way goes: the list shows it as the server has it. */
    private fun putBack(key: Key, note: String) {
        pending -= key
        settling -= key.taskId
        lingering -= key.taskId
        show { it.copy(editNote = note) }
    }

    private fun connected(): PhoneBackend = backend() ?: throw TransportError.Network("Not connected.")
    private fun words(e: Exception) = e.message ?: "Something went wrong"

    // Working it out

    private fun show(with: (TasksState) -> TasksState) { flow.value = workOut(with(flow.value)) }

    private fun workOut(s: TasksState): TasksState {
        val clock = TaskClock(now(), zone())
        val views = s.input.views ?: emptyList()
        val server = serverTasks ?: emptyList()
        val live = { id: String -> s.input.threadLive[id] }
        val all = server.map { was ->
            val edits = s.runnerId?.let { pending[Key(it, was.id)] }.orEmpty()
            val t = edits.fold(was) { task, e -> task.applyingEdits(e.edits, clock.now) }
            // Just ticked off: still in its place for a moment, ticked.
            val from = if (was.id in lingering && t.isClosed && !was.isClosed) was else t
            TaskPair(t, ProjectTasks.status(from, live), ProjectTasks.needsYou(from, live))
        }
        val filter = s.choices.filter.resolve(s.input.views)
        val chips = TaskFilter.listChips(s.input.views)
        val matching = all.filter { filter.matches(it, clock, views) && TaskFilters.matchesSearch(it.task, s.query) }
        val kids = TaskView.Kids(all)
        val next = s.copy(
            loaded = serverTasks != null,
            filter = filter,
            chips = chips,
            counts = TaskFilters.countOpenTasks(all, (chips + filter).distinct(), clock, views),
            projectCounts = all.filter { !it.status.isClosed }.flatMap { TaskView.memberships(it.task) }.groupingBy { it }.eachCount(),
            tasks = all.associateBy { it.task.id },
            finished = all.filter { !it.task.isClosed && it.task.id in s.input.agentFinished && it.task.id !in settling }.mapTo(HashSet()) { it.task.id },
        )
        val show = s.choices.show.applying(next.view)
        val lines = TaskView.lines(matching, kids, show, next.sort)
        val every = TaskView.lines(matching, kids, show.copy(subtaskRows = true), next.sort)
        return next.copy(
            sections = TaskView.sections(lines, next.group, s.input.projects).map { TaskSectionRows(it, TaskView.rows(it.lines, kids, unfolded, show, clock.now)) },
            hiddenClosedCount = if (show.closed) 0 else matching.count { it.status.isClosed },
            columns = TaskFilters.listBoardColumns(lines),
            monthLayout = TaskMonth.getLayout(s.month, every, lines, s.today, clock.zone),
        )
    }

    private companion object {
        const val LINGER_MS = 1400L
        const val RETRY_MS = 2000L
    }
}
