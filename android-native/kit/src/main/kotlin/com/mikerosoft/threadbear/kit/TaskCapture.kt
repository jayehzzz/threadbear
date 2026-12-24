package com.mikerosoft.threadbear.kit

import java.text.BreakIterator

// The phone's New task box (TaskCapture.swift; the Mac's
// desktop/core/src/task_capture.rs): one box for everything said, and a chip
// for each field. A chip left alone is on automatic: the runner's model fills
// it in from the words after the save (`phone:createTask`'s `autoFields`,
// backend API 153; docs/protocol/projects.md, "Tasks").

/** A chip: on automatic, or set by hand (to nothing, for "No priority"). */
sealed class TaskChoice<out T> {
    data object Auto : TaskChoice<Nothing>()
    data class Chosen<T>(val picked: T?) : TaskChoice<T>()

    val isAuto: Boolean get() = this is Auto
    /** What was picked, null while automatic or picked as none. */
    val value: T? get() = (this as? Chosen)?.picked
}

/** What the chips say. */
data class TaskPicks(
    val list: TaskChoice<String> = TaskChoice.Auto,
    val priority: TaskChoice<String> = TaskChoice.Auto,
    val projects: TaskChoice<List<String>> = TaskChoice.Auto,
    val tags: TaskChoice<List<String>> = TaskChoice.Auto,
    /** YYYY-MM-DD. */
    val due: TaskChoice<String> = TaskChoice.Auto,
    val kind: TaskChoice<String> = TaskChoice.Auto,
) {
    /** The status the list picked stands for; To do on a list of the user's own. */
    val status: TaskStatus? get() = list.value?.let { TaskStatus.ofList(it) ?: TaskStatus.TODO }
    /** The list picked, when it isn't a status. */
    val ownList: String? get() = list.value?.takeIf { TaskStatus.ofList(it) == null }

    /** The fields still on automatic, in the Mac's chip order. */
    val autoFields: List<String>
        get() = listOf("list" to list, "priority" to priority, "projects" to projects, "tags" to tags, "due" to due, "kind" to kind)
            .filter { it.second.isAuto }.map { it.first }
}

/** What Save sends (`phone:createTask`). */
data class NewTask(
    val title: String,
    val details: String? = null,
    val projectIds: List<String> = emptyList(),
    /** Null (with the fields below) to a backend before API 153, which refuses them. */
    val tags: List<String>? = null,
    val list: String? = null,
    val priority: String? = null,
    val due: String? = null,
    val kind: String? = null,
    val autoFields: List<String> = emptyList(),
)

/** What the box saves for what was typed into it. */
data class CapturedTask(
    val title: String,
    /** All of the typed text, when the title isn't all of it. */
    val details: String?,
    /** The runner gives it a better title in the background. */
    val autoTitle: Boolean,
)

object TaskCapture {
    val priorities = listOf("urgent", "high", "medium", "low")
    val kinds = listOf("feature", "bug", "chore")
    /**
     * The statuses a new task can start in. Saved as its list, and one with no
     * list goes in the Backlog, so plain To do isn't one.
     */
    val statuses = listOf(TaskStatus.UP_NEXT, TaskStatus.BACKLOG)
    val lists = listOf("Ideas")

    /**
     * Typed text this short (in UTF-16 units, as the runner counts a title)
     * and on one line is the task's title as it stands.
     */
    const val KEEP_AS_TITLE = 60

    /**
     * Short text is the title. Anything longer (a dictated paragraph) saves
     * at once with a rough title from its first words and all of it as
     * details, so nobody waits on a model and nothing is turned down for its
     * length.
     */
    fun captured(typed: String): CapturedTask {
        val text = typed.trim()
        return if ('\n' !in text && text.length <= KEEP_AS_TITLE) CapturedTask(text, null, false) else CapturedTask(roughTitle(text), text, true)
    }

    /**
     * The task Save sends: the typed text, what the chips were set to, and
     * every field left on automatic for the runner to fill in.
     */
    fun newTask(text: String, picks: TaskPicks): NewTask {
        val task = captured(text)
        return NewTask(
            title = task.title, details = task.details,
            projectIds = picks.projects.value ?: emptyList(), tags = picks.tags.value ?: emptyList(),
            list = picks.list.value, priority = picks.priority.value, due = picks.due.value, kind = picks.kind.value,
            autoFields = (if (task.autoTitle) listOf("title") else emptyList()) + picks.autoFields,
        )
    }

    /** How dictated tasks start, which a title can do without. */
    private val openings = listOf(
        "i need to ", "i want to ", "i have to ", "i've got to ", "i gotta ", "i should ",
        "we need to ", "we want to ", "we have to ", "we should ", "need to ",
        "remember to ", "don't forget to ", "can you ", "could you ", "please ",
    )

    /** Where the reason starts, after what's to be done. */
    private val reasons = listOf(" so that ", " so we ", " so i ", " so it ", " so they ", " because ", ", so ")

    /**
     * The first sentence of the first line, without its opening or its
     * reason, cut at a word to fit [KEEP_AS_TITLE].
     */
    internal fun roughTitle(text: String): String {
        val line = text.lines().map { it.trim() }.firstOrNull { it.isNotEmpty() } ?: ""
        val end = listOf(". ", "! ", "? ").mapNotNull { p ->
            // A question keeps its mark.
            line.indexOf(p).takeIf { it >= 0 }?.let { if (p[0] == '?') it + 1 else it }
        }.minOrNull() ?: line.length
        var title = line.substring(0, end)
        while (true) {
            val opening = openings.firstOrNull { title.startsWith(it, ignoreCase = true) } ?: break
            title = title.drop(opening.length)
        }
        reasons.mapNotNull { p -> title.indexOf(p, ignoreCase = true).takeIf { it >= 12 } }.minOrNull()?.let { title = title.take(it) }
        val out = clipAtWord(title, KEEP_AS_TITLE).ifEmpty { clipAtWord(line, KEEP_AS_TITLE) }
        return out.replaceFirstChar { it.uppercase() }
    }

    /**
     * At most `max` UTF-16 units, cut back to the last space when one is past
     * halfway, without trailing punctuation or half an emoji.
     */
    private fun clipAtWord(text: String, max: Int): String {
        fun tidy(s: String) = s.trimEnd { it.isWhitespace() || it in ".,;:-" }
        if (text.length <= max) return tidy(text)
        val letters = BreakIterator.getCharacterInstance().apply { setText(text) }
        val head = text.substring(0, if (letters.isBoundary(max)) max else letters.preceding(max))
        val space = head.indexOfLast { it.isWhitespace() }
        return tidy(if (space > head.length / 2) head.substring(0, space) else head)
    }
}
