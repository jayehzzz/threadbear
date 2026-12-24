package com.mikerosoft.threadbear.kit

import java.time.Instant
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * One change to a task from the phone (`phone:updateTask`, backend API 155;
 * TaskEdits.swift). A null clears the field.
 */
sealed class TaskEdit {
    data class State(val state: PhoneTask.State) : TaskEdit()
    /** Backlog and Up next go here too, with their status ([listEdits]). */
    data class ToList(val list: String?) : TaskEdit()
    data class Priority(val priority: String?) : TaskEdit()
    /** YYYY-MM-DD. */
    data class Due(val due: String?) : TaskEdit()
    data class Projects(val ids: List<String>) : TaskEdit()
    data class Tags(val tags: List<String>) : TaskEdit()

    /**
     * Ticking off or opening again: all a backend older than
     * [BackendApi.TASK_EDIT] can do (`phone:setTaskState`).
     */
    val isTick: Boolean get() = this is State && (state == PhoneTask.State.DONE || state == PhoneTask.State.TODO)
}

/**
 * What picking this status for the task writes. Backlog and Up next are To do
 * on that list, so an open status takes it off either; any other list stays,
 * and Done and Dropped leave the list alone.
 */
fun TaskStatus.listEdits(task: PhoneTask): List<TaskEdit> {
    fun open(state: PhoneTask.State) = listOfNotNull(TaskEdit.State(state), if (TaskStatus.ofList(task.list) == null) null else TaskEdit.ToList(null))
    return when (this) {
        TaskStatus.UP_NEXT, TaskStatus.BACKLOG -> listOf(TaskEdit.State(PhoneTask.State.TODO), TaskEdit.ToList(title))
        TaskStatus.TODO -> open(PhoneTask.State.TODO)
        TaskStatus.DOING -> open(PhoneTask.State.DOING)
        TaskStatus.WAITING -> open(PhoneTask.State.WAITING)
        TaskStatus.DONE -> listOf(TaskEdit.State(PhoneTask.State.DONE))
        TaskStatus.DROPPED -> listOf(TaskEdit.State(PhoneTask.State.DROPPED))
    }
}

/** Whether the task is there now (by its own state and list, not its thread). */
fun TaskStatus.isCurrent(task: PhoneTask): Boolean = ProjectTasks.status(task) { null } == this

/** The task as it will be once the edits land, for showing at once. */
fun PhoneTask.applyingEdits(edits: List<TaskEdit>, now: Instant = Instant.now()): PhoneTask = edits.fold(this) { t, edit ->
    when (edit) {
        is TaskEdit.State -> {
            val closes = edit.state == PhoneTask.State.DONE || edit.state == PhoneTask.State.DROPPED
            t.copy(state = edit.state, closedAt = if (edit.state == t.state) t.closedAt else if (closes) isoText(now) else null)
        }
        is TaskEdit.ToList -> t.copy(list = edit.list)
        is TaskEdit.Priority -> t.copy(priority = edit.priority)
        is TaskEdit.Due -> t.copy(due = edit.due)
        // Only the memberships: `projectId` is where its subtasks hang.
        is TaskEdit.Projects -> t.copy(projectIds = edit.ids)
        is TaskEdit.Tags -> t.copy(tags = edit.tags.ifEmpty { null })
    }
}

object TaskEdits {
    /**
     * `phone:updateTask`'s `patch`: each field once, the last edit to it
     * winning, and null for a cleared one.
     */
    fun getPatch(edits: List<TaskEdit>): JsonObject {
        fun text(s: String?): JsonElement = s?.let { JsonPrimitive(it) } ?: JsonNull
        fun texts(l: List<String>) = JsonArray(l.map { JsonPrimitive(it) })
        return JsonObject(
            edits.associate { edit ->
                when (edit) {
                    is TaskEdit.State -> "state" to JsonPrimitive(edit.state.wire)
                    is TaskEdit.ToList -> "list" to text(edit.list)
                    is TaskEdit.Priority -> "priority" to text(edit.priority)
                    is TaskEdit.Due -> "due" to text(edit.due)
                    is TaskEdit.Projects -> "projectIds" to texts(edit.ids)
                    is TaskEdit.Tags -> "tags" to texts(edit.tags)
                }
            },
        )
    }

    /** Ticking it off, or opening a closed one again as To do. */
    fun listTickEdits(task: PhoneTask): List<TaskEdit> =
        listOf(TaskEdit.State(if (task.isClosed) PhoneTask.State.TODO else PhoneTask.State.DONE))
}
