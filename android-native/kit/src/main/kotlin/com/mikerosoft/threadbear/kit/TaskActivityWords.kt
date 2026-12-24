package com.mikerosoft.threadbear.kit

/**
 * A task's activity read as sentences on a timeline (TaskActivityWords.swift;
 * the Mac's desktop/core/src/task_activity.rs): who did it (the model, for an
 * agent), what they did with a verb, and a change and the comment the same
 * turn left joined into one row. The runner writes a change as short parts
 * joined by " · " (runner/src/task-activity.ts, listTaskChanges); this reads
 * them back, so entries written before the model was recorded read the same
 * way. shared/cases/task-activity-*.json are the cases every app runs.
 */
object TaskActivityWords {
    /**
     * One change in words: "moved this to" [Waiting] "from To do". `tone` is
     * what the value is, for its colour: "status:waiting", "priority:high",
     * "date" or "plain".
     */
    data class Phrase(val verb: String, val value: String? = null, val tone: String? = null, val rest: String? = null)

    private val states = mapOf("To do" to "todo", "In progress" to "doing", "Waiting" to "waiting", "Done" to "done", "Dropped" to "dropped")
    private val priorities = listOf("low", "medium", "high", "urgent")
    private const val ARROW = " → "

    private fun capital(word: String) = word.replaceFirstChar { it.uppercase() }

    /** "2026-12-21" as "21 Dec"; anything else as it is. */
    fun shortDate(date: String): String {
        val parts = date.split("-", limit = 3)
        if (parts.size != 3) return date
        fun number(s: String) = s.takeIf { it.isNotEmpty() && it.all { c -> c in '0'..'9' } }?.toIntOrNull()
        val month = number(parts[1])?.takeIf { it in 1..12 } ?: return date
        val day = number(parts[2].take(2)) ?: return date
        return "$day ${TaskDates.monthNames[month - 1]}"
    }

    /** A field change, "priority medium → high", in words. */
    private fun fieldChange(field: String, was: String, now: String): Phrase {
        val cleared = now == "none"
        val fresh = was == "none"
        return when (field) {
            "priority" -> {
                val to = priorities.indexOf(now)
                val from = priorities.indexOf(was)
                when {
                    to < 0 -> Phrase("cleared the priority")
                    from < 0 -> Phrase("set priority to", capital(now), "priority:$now")
                    else -> Phrase(if (to > from) "raised priority to" else "lowered priority to", capital(now), "priority:$now", "from ${capital(was)}")
                }
            }
            "due" -> when {
                cleared -> Phrase("cleared the due date")
                fresh -> Phrase("set the due date to", shortDate(now), "date")
                else -> Phrase("moved the due date to", shortDate(now), "date", "from ${shortDate(was)}")
            }
            "list" -> when {
                cleared -> Phrase("took this off $was")
                fresh -> Phrase("put this in", now, "plain")
                else -> Phrase("moved this to", now, "plain", "from $was")
            }
            else -> when {
                cleared -> Phrase("cleared the $field")
                fresh -> Phrase("set the $field to", now, "plain")
                else -> Phrase("changed the $field to", now, "plain", "from $was")
            }
        }
    }

    /**
     * One part of a change's body in words. Anything it doesn't know keeps
     * the runner's own wording.
     */
    private fun phrase(part: String): Phrase {
        if (part.startsWith("Created ")) return Phrase("created this")
        if (part.startsWith("Renamed “") && "” to “" in part) return Phrase("renamed this to “${part.substringAfter("” to “").trimEnd('”')}”")
        when (part) {
            "Linked thread" -> return Phrase("linked a thread")
            "Unlinked thread" -> return Phrase("unlinked a thread")
            "Changed description" -> return Phrase("edited the description")
            "Changed order" -> return Phrase("reordered this")
            "Changed parent" -> return Phrase("moved this under another task")
            // The librarian's, when told to in its box on the task.
            "Asked by you" -> return Phrase("as you asked")
        }
        if (part.startsWith("Changed ")) return Phrase("changed the ${part.removePrefix("Changed ")}")
        if (ARROW in part) {
            val was = part.substringBefore(ARROW)
            val now = part.substringAfter(ARROW)
            if (was.startsWith("Owner ")) {
                if (now == "unassigned") return Phrase("unassigned this")
                return Phrase("gave this to", if (now == "agent") "an agent" else now, "plain", "from ${was.removePrefix("Owner ")}")
            }
            val to = states[now]
            if (was in states && to != null) return Phrase("moved this to", now, "status:$to", "from $was")
            val field = was.substringBefore(" ")
            if (field != was && field in setOf("priority", "list", "due", "kind", "type")) return fieldChange(field, was.substringAfter(" "), now)
        }
        return Phrase(part.replaceFirstChar { it.lowercase() })
    }

    /** A change's body as phrases, in the order the runner wrote them. */
    fun phrases(body: String): List<Phrase> = body.split(" · ").map { it.trim() }.filter { it.isNotEmpty() }.map(::phrase)

    /**
     * Who made an entry: "You", "Librarian", the model for an agent that
     * recorded one ("Opus 5.5"), its provider's name, or "Agent" for entries
     * from before the model was recorded.
     */
    fun actor(by: String, provider: String?, model: String?): String = when {
        by == "you" -> "You"
        by == "librarian" -> "Librarian"
        !model.isNullOrEmpty() -> ModelPicker.modelTitle(model)
        else -> when (provider) {
            "claude" -> "Claude"
            "codex" -> "Codex"
            "antigravity" -> "Gemini"
            "grok" -> "Grok"
            "opencode" -> "OpenCode"
            "cursor" -> "Cursor"
            else -> "Agent"
        }
    }

    /**
     * One row on the timeline: a change, a comment, or a change and the
     * comment written with it (one tasks.update, so the same time, author
     * and thread).
     */
    data class Turn(val change: PhoneTaskActivity?, val comment: PhoneTaskActivity?) {
        /** Its first item, which always exists. */
        val head: PhoneTaskActivity get() = change ?: comment!!
    }

    /** The items, oldest first, as rows in the same order. */
    fun turns(items: List<PhoneTaskActivity>): List<Turn> {
        val out = ArrayList<Turn>()
        for (item in items) {
            val last = out.lastOrNull()
            val change = last?.change
            val goesWith = item.kind == "comment" && change != null && last.comment == null &&
                change.by == item.by && change.createdAt == item.createdAt && change.threadId == item.threadId
            when {
                goesWith -> out[out.size - 1] = Turn(change, item)
                item.kind == "comment" -> out += Turn(null, item)
                else -> out += Turn(item, null)
            }
        }
        return out
    }

    /** What a change's mark on the rail shows. */
    enum class Mark { CREATED, STATUS, PRIORITY, DUE, LINK, TAGS, OTHER }

    /** The mark for a change: what it touched first. */
    fun mark(kind: String, body: String): Mark {
        if (kind == "created") return Mark.CREATED
        val first = body.substringBefore(" · ")
        if (ARROW in first && first.substringBefore(ARROW) in states && first.substringAfter(ARROW) in states) return Mark.STATUS
        return when (first.substringBefore(" ")) {
            "priority" -> Mark.PRIORITY
            "due" -> Mark.DUE
            "Linked", "Unlinked" -> Mark.LINK
            else -> if (first == "Changed tags") Mark.TAGS else Mark.OTHER
        }
    }
}
