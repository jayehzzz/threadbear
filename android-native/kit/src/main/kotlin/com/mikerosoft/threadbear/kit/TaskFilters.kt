package com.mikerosoft.threadbear.kit

import java.text.Normalizer
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId

// The phone Tasks page's view chips and Board, as the Mac's Tasks page has
// them (TaskFilters.swift; desktop/gpui/src/task_workspace.rs).

/** Which moment and place a filter is asked at. */
data class TaskClock(val now: Instant, val zone: ZoneId) {
    val today: LocalDate = now.atZone(zone).toLocalDate()
}

/**
 * Which tasks the page shows: the Mac's left-bar views. A project is one
 * chip that opens a menu, as there can be dozens. Once the Mac has synced its
 * saved views (`userPrefs.taskViews`), they take the place of the fixed chips
 * after All ([listChips]); [View] is one of them, by id.
 */
sealed class TaskFilter(val title: String, val storageKey: String) {
    data object All : TaskFilter("All", "all")
    data object NeedsYou : TaskFilter("Needs you", "needsYou")
    data object Pressing : TaskFilter("Pressing", "pressing")
    data object UpNext : TaskFilter("Up next", "upNext")
    data object Backlog : TaskFilter("Backlog", "backlog")
    data object NoProject : TaskFilter("No project", "noProject")
    data class Project(val id: String) : TaskFilter("Project", "project:$id")
    data class View(val id: String) : TaskFilter("View", "view:$id")

    fun matches(pair: TaskPair, clock: TaskClock, views: List<SavedTaskView> = emptyList()): Boolean = when (this) {
        All -> true
        NeedsYou -> pair.needsYou
        Pressing -> TaskFilters.isPressing(pair.task, clock)
        UpNext -> pair.status == TaskStatus.UP_NEXT
        Backlog -> pair.status == TaskStatus.BACKLOG
        NoProject -> TaskView.memberships(pair.task).isEmpty()
        is Project -> id in TaskView.memberships(pair.task)
        is View -> findView(views)?.matches(pair, clock) ?: false
    }

    /**
     * What a remembered choice comes to with this list. A view that has gone
     * is All, and so is a fixed chip the list replaced, but for Pressing,
     * which becomes the list's Pressing view when it has one. With no list a
     * view is All: only the fixed chips show.
     */
    fun resolve(views: List<SavedTaskView>?): TaskFilter = when (this) {
        All, is Project -> this
        is View -> if (findView(views) != null) this else All
        Pressing -> if (views == null) this else views.firstOrNull { it.builtin == SavedTaskView.PRESSING }?.let { View(it.id) } ?: All
        NeedsYou, UpNext, Backlog, NoProject -> if (views == null) this else All
    }

    /** The view it picks, if it's one of these. */
    fun findView(views: List<SavedTaskView>?): SavedTaskView? = (this as? View)?.let { v -> views?.firstOrNull { it.id == v.id } }

    companion object {
        /**
         * The chips before the Project one, in the Mac's order. Lazy: a sealed
         * class's own objects aren't there yet while it's being set up.
         */
        val fixed: List<TaskFilter> by lazy { listOf(All, NeedsYou, Pressing, UpNext, Backlog, NoProject) }

        /** Back from `storageKey`; anything it doesn't know is All. */
        fun of(key: String?): TaskFilter = when {
            key == null -> All
            key.startsWith("project:") && key.length > 8 -> Project(key.drop(8))
            key.startsWith("view:") && key.length > 5 -> View(key.drop(5))
            else -> fixed.firstOrNull { it.storageKey == key } ?: All
        }

        /**
         * The chips before the Project one: the fixed ones, or with a synced
         * list (even an empty one) All and then each of its views.
         */
        fun listChips(views: List<SavedTaskView>?): List<TaskFilter> = if (views == null) fixed else listOf(All) + views.map { View(it.id) }
    }
}

/** A Board column: one status and its rows. */
data class TaskBoardColumn(val status: TaskStatus, val lines: List<TaskLine>)

object TaskFilters {
    /** An open task overdue, due today or urgent (runner/src/task-badge.ts). */
    fun isPressing(task: PhoneTask, clock: TaskClock): Boolean {
        if (task.isClosed) return false
        if (task.priority == "urgent") return true
        val day = TaskDates.findDueDay(task.due, clock.zone) ?: return false
        return day <= clock.today
    }

    /** Each chip's number: its open tasks, subtasks and agents' too, so a badge's view shows the badge's number. */
    fun countOpenTasks(all: List<TaskPair>, filters: List<TaskFilter>, clock: TaskClock, views: List<SavedTaskView> = emptyList()): Map<TaskFilter, Int> {
        val open = all.filter { !it.status.isClosed }
        return filters.associateWith { f -> open.count { f.matches(it, clock, views) } }
    }

    private val marks = Regex("\\p{M}+")
    private fun plain(text: String) = marks.replace(Normalizer.normalize(text, Normalizer.Form.NFD), "").lowercase()

    /** Whether every word typed is in its title, details or tags, whatever the case or accents. */
    fun matchesSearch(task: PhoneTask, query: String): Boolean {
        val words = plain(query).split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (words.isEmpty()) return true
        val text = plain((listOf(task.title, task.details ?: "") + (task.tags ?: emptyList())).joinToString(" "))
        return words.all { it in text }
    }

    /** The Mac's columns, left to right: each group's together. */
    private val boardOrder = listOf(
        TaskStatus.BACKLOG, TaskStatus.TODO, TaskStatus.UP_NEXT, TaskStatus.DOING, TaskStatus.WAITING, TaskStatus.DONE, TaskStatus.DROPPED,
    )

    /**
     * The lines in their columns, leaving out empty ones. Done and Dropped
     * only come with done and dropped tasks switched on, as `lines` has them.
     */
    fun listBoardColumns(lines: List<TaskLine>): List<TaskBoardColumn> {
        val by = lines.groupBy { it.status }
        return boardOrder.mapNotNull { status -> by[status]?.let { TaskBoardColumn(status, it) } }
    }
}
