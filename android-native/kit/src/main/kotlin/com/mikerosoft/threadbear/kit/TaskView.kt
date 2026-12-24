package com.mikerosoft.threadbear.kit

import java.time.Duration
import java.time.Instant

// The Tasks page's one list (TaskView.swift; the Mac's
// desktop/core/src/task_view.rs, the website's web/src/task-view.ts): which
// tasks show, in what order, under which headings, and how subtasks fold
// under their parent.

enum class TaskSort(val wire: String, val title: String) {
    ADDED("added", "Newest added"),
    OLDEST("oldest", "Oldest added"),
    CHANGED("changed", "Recently changed"),
    PRIORITY("priority", "Priority"),
    DUE("due", "Due date");

    companion object { fun of(wire: String?) = entries.firstOrNull { it.wire == wire } }
}

enum class TaskGroup(val wire: String, val title: String) {
    NONE("none", "No grouping"),
    STATUS("status", "Status"),
    PROJECT("project", "Project"),
    PRIORITY("priority", "Priority");

    companion object { fun of(wire: String?) = entries.firstOrNull { it.wire == wire } }
}

/** The page menu's switches. */
data class TaskShow(
    /** Done and dropped tasks. */
    val closed: Boolean = false,
    /** Subtasks as rows of their own, not counted on their parent's row. */
    val subtaskRows: Boolean = false,
    /** Tasks an agent or the librarian added. */
    val agentAdded: Boolean = true,
) {
    /**
     * The switches while a saved view is open: done and dropped tasks, and
     * agents' ones, show in a view that asks for them, whatever the switch
     * says, so a view never comes up empty by a switch (as on the Mac).
     */
    fun applying(view: SavedTaskView?): TaskShow =
        if (view == null) this else copy(closed = closed || view.showsClosed, agentAdded = agentAdded || view.showsAgentAdded)
}

data class TaskPair(val task: PhoneTask, val status: TaskStatus, val needsYou: Boolean)

/** How many of a task's subtasks are done, of how many that weren't dropped. */
data class SubtaskCount(val done: Int, val total: Int)

/** One row of the list. `subtasks`: the ones folded into it. */
data class TaskLine(val task: PhoneTask, val status: TaskStatus, val needsYou: Boolean, val subtasks: SubtaskCount? = null)

/** The rows under one heading. `title` is empty when nothing is grouped. */
data class TaskSection(val key: String, val title: String, val lines: List<TaskLine>)

/** A row once the folds are applied ([TaskView.rows]). */
sealed class TaskViewRow {
    abstract val id: String

    /**
     * `open`: whether its subtasks are unfolded, null with none to unfold.
     * `quiet`: one of the quiet subtasks, shown dim.
     */
    data class Task(val line: TaskLine, val depth: Int, val open: Boolean?, val quiet: Boolean) : TaskViewRow() {
        override val id get() = "$depth:${line.task.id}"
    }

    /** The subtasks of `parent` nobody has touched for two weeks, as one dim line. */
    data class Quiet(val parent: PhoneTask, val count: Int, val depth: Int, val open: Boolean) : TaskViewRow() {
        override val id get() = "$depth:quiet:${parent.id}"
    }
}

data class ProjectName(val id: String, val title: String)

object TaskView {
    /** How long an agent's subtask goes untouched before it sinks into its parent's one quiet line. */
    private val quietAfter = Duration.ofDays(14)
    /** Deeper than this nothing unfolds, should tasks ever nest in a ring. */
    private const val DEPTH_MAX = 12

    /** What `unfolded` holds for a task's quiet line (the task's own id opens its subtasks). */
    fun quietKey(taskId: String) = "quiet:$taskId"

    private fun date(iso: String?): Instant? = iso?.let(FlexibleDate::parseIso)

    /**
     * When it was added. A task from before the runner stamped that falls
     * back to its last change, so it still has a place in the order.
     */
    fun added(t: PhoneTask): Instant? = date(t.createdAt) ?: date(t.updatedAt)
    fun changed(t: PhoneTask): Instant? = date(t.updatedAt) ?: added(t)

    /** Urgent first and no priority last, as Linear has it. */
    private val priorityTitles = listOf("Urgent", "High", "Medium", "Low", "No priority")
    private fun priorityRank(p: String?): Int = when (p) {
        "urgent" -> 0
        "high" -> 1
        "medium" -> 2
        "low" -> 3
        null -> 4
        else -> 2
    }

    private fun comparator(sort: TaskSort): Comparator<TaskLine> {
        // Each date read once, not again for every comparison.
        val times = HashMap<String, Instant>()
        fun time(key: String, read: () -> Instant?) = times.getOrPut(key) { read() ?: Instant.MIN }
        val newest = compareByDescending<TaskLine> { time("a:${it.task.id}") { added(it.task) } }
            .thenByDescending { it.task.number }.thenBy { it.task.id }
        return when (sort) {
            TaskSort.ADDED -> newest
            TaskSort.OLDEST -> newest.reversed()
            TaskSort.CHANGED -> compareByDescending<TaskLine> { time("c:${it.task.id}") { changed(it.task) } }.then(newest)
            TaskSort.PRIORITY -> compareBy<TaskLine> { priorityRank(it.task.priority) }.then(newest)
            // Dates are ISO, so they order as text. Undated tasks come after.
            TaskSort.DUE -> compareBy<TaskLine, String?>(nullsLast(naturalOrder())) { it.task.due }.then(newest)
        }
    }

    fun memberships(t: PhoneTask): List<String> = t.projectIds ?: if (t.projectId == "unfiled") emptyList() else listOf(t.projectId)

    /** Every task's subtasks, by the parent's project and id. */
    class Kids(val all: List<TaskPair>) {
        private val by = all.filter { it.task.parentId != null }.groupBy { it.task.projectId to it.task.parentId }
        fun of(t: PhoneTask): List<TaskPair> = by[t.projectId to t.id] ?: emptyList()

        /** Its subtasks as its row counts them. */
        fun count(t: PhoneTask): SubtaskCount? {
            val kept = of(t).filter { it.status != TaskStatus.DROPPED }
            return if (kept.isEmpty()) null else SubtaskCount(kept.count { it.status == TaskStatus.DONE }, kept.size)
        }

        /**
         * An agent's subtask that is open, isn't waiting on the user or being
         * worked on, has nothing open under it, and nobody has touched for two weeks.
         */
        fun isQuiet(p: TaskPair, now: Instant): Boolean {
            if (p.task.by == null || p.task.by == "you" || p.needsYou) return false
            if (p.status.group != TaskStatusGroup.TO_DO && p.status != TaskStatus.WAITING) return false
            val changed = changed(p.task) ?: return false
            return Duration.between(changed, now) > quietAfter && of(p.task).all { it.status.isClosed }
        }
    }

    /**
     * The list's rows in order. `matching` is what the page's filter lets
     * through and `kids` knows every task, so a folded parent counts subtasks
     * the switches hide. A subtask that needs you keeps its own row: folded
     * away, nothing on the page would say so.
     */
    fun lines(matching: List<TaskPair>, kids: Kids, show: TaskShow, sort: TaskSort): List<TaskLine> {
        val visible = matching.filter { (show.closed || !it.status.isClosed) && (show.agentAdded || it.task.by == null || it.task.by == "you") }
        val shown = visible.mapTo(HashSet()) { it.task.projectId to it.task.id }
        return visible
            .filter { (t, _, needsYou) ->
                show.subtaskRows || needsYou || t.parentId == null || (t.projectId to t.parentId) !in shown
            }
            .map { TaskLine(it.task, it.status, it.needsYou, if (show.subtaskRows) null else kids.count(it.task)) }
            .sortedWith(comparator(sort))
    }

    /**
     * The lines under their headings. `projects` gives each project's name,
     * in the order the headings take; a task in two projects shows under both.
     * By status is a heading per group, its rows by status inside it.
     */
    fun sections(lines: List<TaskLine>, group: TaskGroup, projects: List<ProjectName>): List<TaskSection> {
        val out = when (group) {
            TaskGroup.NONE -> return listOf(TaskSection("", "", lines))
            TaskGroup.STATUS -> TaskStatusGroup.listOrder.map { g ->
                TaskSection("status:${g.word}", g.title, g.statuses.flatMap { s -> lines.filter { it.status == s } })
            }
            TaskGroup.PRIORITY -> priorityTitles.mapIndexed { rank, title ->
                TaskSection("priority:$title", title, lines.filter { priorityRank(it.task.priority) == rank })
            }
            TaskGroup.PROJECT -> {
                val named = projects.mapTo(HashSet()) { it.id }
                val unnamed = lines.flatMap { memberships(it.task) }.distinct().filter { it !in named }.map { ProjectName(it, it) }
                (projects + unnamed).map { p -> TaskSection("project:${p.id}", p.title, lines.filter { p.id in memberships(it.task) }) } +
                    TaskSection("project:", "No project", lines.filter { memberships(it.task).isEmpty() })
            }
        }
        return out.filter { it.lines.isNotEmpty() }
    }

    /**
     * One heading's rows with each unfolded task's subtasks under it, every
     * level folding on its own. `unfolded` holds the ids of the tasks opened,
     * and a [quietKey] for each quiet line opened. Open subtasks come first in
     * their own order, then finished ones, then the quiet line. Dropped ones
     * show only with done and dropped tasks switched on.
     */
    fun rows(lines: List<TaskLine>, kids: Kids, unfolded: Set<String>, show: TaskShow, now: Instant): List<TaskViewRow> {
        val out = ArrayList<TaskViewRow>()
        fun push(line: TaskLine, depth: Int, quiet: Boolean) {
            val open = if (line.subtasks == null) null else depth < DEPTH_MAX && line.task.id in unfolded
            out += TaskViewRow.Task(line, depth, open, quiet)
            if (open != true) return
            fun under(p: TaskPair, quiet: Boolean) = push(TaskLine(p.task, p.status, p.needsYou, kids.count(p.task)), depth + 1, quiet)
            val (sunk, live) = kids.of(line.task).filter { show.closed || it.status != TaskStatus.DROPPED }
                .sortedWith(compareBy({ it.status.isClosed }, { it.task.order }, { it.task.number }))
                .partition { kids.isQuiet(it, now) }
            live.forEach { under(it, quiet = false) }
            if (sunk.isEmpty()) return
            val quietOpen = quietKey(line.task.id) in unfolded
            out += TaskViewRow.Quiet(line.task, sunk.size, depth + 1, quietOpen)
            if (quietOpen) sunk.forEach { under(it, quiet = true) }
        }
        lines.forEach { push(it, 0, quiet = false) }
        return out
    }
}
