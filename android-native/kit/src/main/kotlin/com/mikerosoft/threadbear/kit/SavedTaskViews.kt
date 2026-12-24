package com.mikerosoft.threadbear.kit

import java.time.LocalDate
import java.time.ZoneId
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

// The Tasks page's saved views (docs/protocol/task-workspace.md, "Saved
// views (desktop)"): a name and a filter, matched with no model. The Mac's
// desktop/core/src/task_views.rs is the reference, and every case in
// shared/cases/task-views.json runs through this copy, the iPhone's
// (SavedTaskViews.swift) and the website's.
//
// The filter joins its entries with "and" (`{ "all": [...] }`) or "or"
// (`{ "any": [...] }`; a non-empty `any` wins over `all` beside it), and an
// entry is a clause or a group of clauses joined either way. What this
// version can't read is ignored when matching: an entry that is neither a
// clause nor a group, a clause with a field or op it doesn't know (a date op
// with anything but its days too), a group with no clause it knows, and a
// clause or group inside a group. A value it doesn't know matches nothing. The
// phone only reads views: `json` is the view as it came, for keeping between
// launches.

/** One saved view. ([TaskView] is the list's own logic.) */
class SavedTaskView private constructor(
    val json: JsonObject,
    val id: String,
    val name: String,
    /** "pressing": a runner's old badge rule, and the filter is unused. Any other value matches nothing. */
    val builtin: String?,
    private val joinAny: Boolean,
    private val entries: List<JsonElement>,
    /** A sort or grouping this version doesn't know is left out, as on the Mac. */
    val sort: TaskSort?,
    val group: TaskGroup?,
) {
    override fun equals(other: Any?) = other is SavedTaskView && json == other.json
    override fun hashCode() = json.hashCode()
    override fun toString() = json.toString()

    /** Each entry it can read: a clause alone, or a group with a clause it knows. */
    private val known: List<ViewGroup> by lazy {
        entries.mapNotNull { e -> ViewClause.read(e)?.let { ViewGroup(false, listOf(it)) } ?: ViewGroup.read(e) }.filter { it.clauses.isNotEmpty() }
    }

    /**
     * Whether a task shows in it: the entries it can read joined the filter's
     * way, a group's clauses joined the group's. A filter with nothing it can
     * read shows every task, whichever way it joins.
     */
    fun matches(pair: TaskPair, clock: TaskClock): Boolean {
        if (builtin != null) return builtin == PRESSING && TaskFilters.isPressing(pair.task, clock)
        if (known.isEmpty()) return true
        val holds = { g: ViewGroup ->
            if (g.any) g.clauses.any { it.holds(pair, clock) } else g.clauses.all { it.holds(pair, clock) }
        }
        return if (joinAny) known.any(holds) else known.all(holds)
    }

    /** Done and dropped tasks show in a view that asks for them by status. */
    val showsClosed: Boolean get() = asks(ViewClause.Field.STATUS, "done", "dropped")

    /** Tasks an agent or the librarian added show in a view that asks for them. */
    val showsAgentAdded: Boolean get() = asks(ViewClause.Field.ADDED_BY, "agent", "librarian")

    private fun asks(field: ViewClause.Field, vararg words: String): Boolean =
        known.any { g -> g.clauses.any { c -> c.field == field && !c.isNot && c.values.any { v -> words.any { sameWord(v, it) } } } }

    companion object {
        const val PRESSING = "pressing"

        /** Null when it can't be read, as the Mac would refuse it. */
        fun read(o: JsonObject): SavedTaskView? {
            val id = o.str("id") ?: return null
            val name = o.str("name") ?: return null
            if (!isOptionalText(o["prompt"]) || !isOptionalText(o["builtin"])) return null
            val filter = o.obj("filter")
            if (filter == null && "filter" in o) return null
            // A non-empty `any` is the filter whatever `all` holds.
            val any = filter?.arr("any")?.takeIf { it.isNotEmpty() }
            val all = filter?.get("all")
            if (any == null && all != null && all !is JsonArray) return null
            return SavedTaskView(
                o, id, name, o.str("builtin"), joinAny = any != null, entries = any ?: all as? JsonArray ?: emptyList(),
                sort = TaskSort.of(o.str("sort")), group = TaskGroup.of(o.str("group")),
            )
        }

        private fun isOptionalText(v: JsonElement?) = v == null || v is JsonNull || (v is JsonPrimitive && v.isString)

        /** The saved list: a view that can't be read is left out, not the whole list. */
        fun listViews(json: JsonElement?): List<SavedTaskView> =
            (json as? JsonArray)?.mapNotNull { (it as? JsonObject)?.let(::read) } ?: emptyList()
    }
}

private fun sameWord(a: String, b: String) = a.lowercase() == b.lowercase()

/** Clauses joined with "or" (`any`) or "and". */
private class ViewGroup(val any: Boolean, val clauses: List<ViewClause>) {
    companion object {
        /** A group's clauses, ignored ones (and groups inside it) left out; null when the entry isn't a group. */
        fun read(json: JsonElement): ViewGroup? {
            val o = json as? JsonObject ?: return null
            o.arr("any")?.takeIf { it.isNotEmpty() }?.let { return ViewGroup(true, it.mapNotNull(ViewClause::read)) }
            return o.arr("all")?.let { ViewGroup(false, it.mapNotNull(ViewClause::read)) }
        }
    }
}

/**
 * One condition of a filter, read from its JSON. [onDay]: whether a date op
 * holds for a due day; null for is and isNot.
 */
private class ViewClause(val field: Field, val isNot: Boolean, val values: List<String>, private val onDay: ((LocalDate) -> Boolean)?) {
    enum class Field(val wire: String) {
        STATUS("status"), LIST("list"), PRIORITY("priority"), DUE("due"), PROJECT("project"), TAG("tag"), KIND("kind"),
        OWNER("owner"), ADDED_BY("addedBy"), THREADS("threads"), TITLE("title"), ADDED("added"), CHANGED("changed"),
    }

    fun holds(p: TaskPair, clock: TaskClock): Boolean {
        // A task with no due day, or one that can't be read, is on no day.
        if (onDay != null) return ViewTimes.findDueDay(p.task.due?.trim() ?: "", clock.zone)?.let(onDay) ?: false
        return values.any { matches(it, p, clock) } != isNot
    }

    /** Whether the task matches one value. */
    private fun matches(value: String, p: TaskPair, clock: TaskClock): Boolean {
        val t = p.task
        fun same(want: String) = sameWord(value, want)
        val today = clock.today
        return when (field) {
            Field.STATUS -> when {
                // Not a status, but written as one since before it was split off.
                same("needsYou") -> p.needsYou
                // The whole group, as it was before Backlog and Up next were statuses.
                same("todo") -> p.status.group == TaskStatusGroup.TO_DO
                else -> same(if (p.status == TaskStatus.TODO) "plainTodo" else p.status.word)
            }
            Field.LIST -> {
                val list = t.list?.trim() ?: ""
                if (list.isEmpty()) same("none") else sameWord(list, value.trim())
            }
            Field.PRIORITY -> same(t.priority ?: "none")
            Field.DUE -> {
                val text = t.due?.trim() ?: ""
                if (text.isEmpty()) return same("none")
                val day = ViewTimes.findDueDay(text, clock.zone) ?: return false
                val monday = today.minusDays(today.dayOfWeek.value - 1L)
                when {
                    same("overdue") -> day < today
                    same("today") -> day == today
                    same("tomorrow") -> day == today.plusDays(1)
                    same("thisWeek") -> day in monday..monday.plusDays(6)
                    same("next7Days") -> day in today..today.plusDays(6)
                    same("thisMonth") -> day.withDayOfMonth(1) == today.withDayOfMonth(1)
                    else -> same("any")
                }
            }
            Field.PROJECT -> TaskView.memberships(t).let { if (same("none")) it.isEmpty() else value in it }
            Field.TAG -> (t.tags ?: emptyList()).let { tags -> if (same("none")) tags.isEmpty() else tags.any { sameWord(it.trim(), value.trim()) } }
            Field.KIND -> same(t.kind ?: "none")
            Field.OWNER -> when (val kind = t.ownerKind) {
                null -> same("none")
                "you", "agent" -> same(kind)
                else -> false
            }
            Field.ADDED_BY -> listOf("you", "agent", "librarian").any { same(it) && sameWord(t.by ?: "you", it) }
            Field.THREADS -> if (same("any")) t.threadIds.isNotEmpty() else same("none") && t.threadIds.isEmpty()
            Field.TITLE -> value.lowercase() in t.title.lowercase()
            Field.ADDED, Field.CHANGED -> {
                val ms = if (field == Field.ADDED) ViewTimes.addedMs(t) else ViewTimes.changedMs(t)
                val back = when {
                    same("today") -> 0L
                    same("last7Days") -> 6L
                    same("last30Days") -> 29L
                    else -> return false
                }
                ms > 0 && ViewTimes.day(ms, clock) >= today.minusDays(back)
            }
        }
    }

    companion object {
        fun read(json: JsonElement): ViewClause? {
            val o = json as? JsonObject ?: return null
            val field = Field.entries.firstOrNull { it.wire == o.str("field") } ?: return null
            val op = o.str("op") ?: return null
            val values = o.arr("values")?.map { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content ?: return null } ?: return null
            if (op == "is" || op == "isNot") return ViewClause(field, op == "isNot", values, null)
            if (field != Field.DUE) return null
            return ViewClause(field, false, values, readDateOp(op, values) ?: return null)
        }

        /**
         * A date op, on one real day written YYYY-MM-DD and nothing else, or
         * for `between` two, in either order. Null for anything else.
         */
        private fun readDateOp(op: String, values: List<String>): ((LocalDate) -> Boolean)? {
            val days = values.map { TaskDates.findPlainDay(it) ?: return null }.sorted()
            if (days.size != (if (op == "between") 2 else 1)) return null
            val (first, last) = days.first() to days.last()
            return when (op) {
                "on", "between" -> { day -> day in first..last }
                "before" -> { day -> day < first }
                "after" -> { day -> day > first }
                "onOrBefore" -> { day -> day <= first }
                "onOrAfter" -> { day -> day >= first }
                else -> null
            }
        }
    }
}

/** Times read as the Mac reads them. */
private object ViewTimes {
    private const val DAY_MS = 86_400_000L

    /** The local day of a time, at the offset the place has now, as the Mac's clock counts. */
    fun day(ms: Long, clock: TaskClock): LocalDate {
        val offsetMs = clock.zone.rules.getOffset(clock.now).totalSeconds * 1000L
        return LocalDate.ofEpochDay(Math.floorDiv(ms + offsetMs, DAY_MS))
    }

    /**
     * The day a task is due where the phone is: a time with an offset (RFC
     * 3339) is the local day it falls on, anything else the day its first ten
     * letters say.
     */
    fun findDueDay(due: String, zone: ZoneId): LocalDate? =
        (if (rfc3339.matches(due)) FlexibleDate.parseIso(due.replaceFirst(' ', 'T').uppercase())?.atZone(zone)?.toLocalDate() else null)
            ?: TaskDates.findPlainDay(due.take(10))

    private val rfc3339 = Regex("""\d{4}-\d\d-\d\d[Tt ]\d\d:\d\d:\d\d(\.\d+)?([Zz]|[+-]\d\d:\d\d)""")

    /** Days from 1970-01-01 (days_from_civil, as the Mac's parse_ms): a month or day past its end rolls over. */
    private fun dayNumber(y: Long, m: Long, d: Long): Long {
        val y2 = if (m <= 2) y - 1 else y
        val era = Math.floorDiv(y2, 400L)
        val yoe = y2 - era * 400
        val doy = (153 * (m + (if (m > 2) -3 else 9)) + 2) / 5 + d - 1
        return era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
    }

    /**
     * A protocol time ("2026-12-16T01:00:00.123Z") in milliseconds, as the
     * Mac reads it: the first nineteen letters as UTC, up to three digits of
     * a fraction, any offset after that not looked at.
     */
    private fun findMs(iso: String?): Long? {
        fun digits(from: Int, to: Int): Long? =
            iso?.takeIf { it.length >= to }?.substring(from, to)?.takeIf { s -> s.all { it in '0'..'9' } }?.toLong()
        val y = digits(0, 4) ?: return null
        val mo = digits(5, 7) ?: return null
        val d = digits(8, 10) ?: return null
        val h = digits(11, 13) ?: return null
        val mi = digits(14, 16) ?: return null
        val s = digits(17, 19) ?: return null
        val fraction = if (iso?.getOrNull(19) == '.') iso.drop(20).take(3).takeWhile { it in '0'..'9' }.padEnd(3, '0').toLong() else 0
        return ((dayNumber(y, mo, d) * 24 + h) * 60 + mi) * 60_000 + s * 1000 + fraction
    }

    /** When it was added, or when it last changed if that was never stamped. */
    fun addedMs(t: PhoneTask): Long = findMs(t.createdAt) ?: findMs(t.updatedAt) ?: 0
    fun changedMs(t: PhoneTask): Long = findMs(t.updatedAt) ?: addedMs(t)
}
