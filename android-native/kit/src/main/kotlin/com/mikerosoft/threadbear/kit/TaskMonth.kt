package com.mikerosoft.threadbear.kit

import java.time.LocalDate
import java.time.ZoneId

// The phone Tasks page's Month (TaskMonth.swift): which days the grid shows
// and which tasks sit on each day, as the Mac's calendar has them.

/** A day's dot under its number, strongest first. */
enum class TaskDot {
    /** Open and due before today. */
    LATE,
    URGENT,
    /** Due today. */
    TODAY,
    OTHER,
}

/** A day and its rows, under the grid. */
data class TaskAgendaDay(val day: LocalDate, val lines: List<TaskLine>)

/** Everything the Month draws for one month. */
data class TaskMonthLayout(
    /** The first of the month shown. */
    val month: LocalDate,
    /** Monday-first weeks, with the neighbouring months' days at the ends. */
    val weeks: List<List<LocalDate>>,
    /** Every dated task by its local day, subtasks too. */
    val days: Map<LocalDate, List<TaskLine>>,
    /** The list's open rows due before the grid's first day, on the current month only. */
    val overdueFromBefore: List<TaskLine>,
    /** The list's rows with no due date (or one that doesn't read as a date). */
    val undated: List<TaskLine>,
) {
    /** Up to three dots for a day. */
    fun listDots(day: LocalDate, today: LocalDate): List<TaskDot> =
        (days[day] ?: emptyList()).map { TaskMonth.getDot(it, day, today) }.sorted().take(3)

    /** `from` and every later day in the grid with tasks, each with its rows. */
    fun listAgenda(from: LocalDate): List<TaskAgendaDay> {
        val last = weeks.last().last()
        return listOf(TaskAgendaDay(from, days[from] ?: emptyList())) +
            days.keys.filter { it > from && it <= last }.sorted().map { TaskAgendaDay(it, days.getValue(it)) }
    }
}

object TaskMonth {
    fun getMonthStart(day: LocalDate): LocalDate = day.withDayOfMonth(1)

    /**
     * From the Monday on or before the 1st to the Sunday on or after the
     * last day: four to six rows.
     */
    fun listWeeks(month: LocalDate): List<List<LocalDate>> {
        val first = getMonthStart(month)
        val last = first.plusMonths(1).minusDays(1)
        return generateSequence(first.minusDays(first.dayOfWeek.value - 1L)) { it.plusDays(7) }
            .takeWhile { it <= last }
            .map { monday -> (0L..6L).map(monday::plusDays) }
            .toList()
    }

    fun getDot(line: TaskLine, day: LocalDate, today: LocalDate): TaskDot = when {
        line.task.isClosed -> TaskDot.OTHER
        day < today -> TaskDot.LATE
        line.task.priority == "urgent" -> TaskDot.URGENT
        day == today -> TaskDot.TODAY
        else -> TaskDot.OTHER
    }

    /**
     * `every`: the rows with subtasks as rows of their own, so a subtask due
     * Friday is on Friday. `lines`: the list's own rows, folded as the list
     * folds them, for the two buttons under the grid.
     */
    fun getLayout(month: LocalDate, every: List<TaskLine>, lines: List<TaskLine>, today: LocalDate, zone: ZoneId): TaskMonthLayout {
        val first = getMonthStart(month)
        val weeks = listWeeks(first)
        val start = weeks.first().first()
        fun byDay(from: List<TaskLine>) = from.groupBy { TaskDates.findDueDay(it.task.due, zone) }
        val own = byDay(lines)
        val earlier = if (first != getMonthStart(today)) emptyList() else {
            own.keys.filterNotNull().filter { it < start }.sorted().flatMap { own.getValue(it) }.filter { !it.task.isClosed }
        }
        val days = byDay(every).mapNotNull { (day, on) -> day?.let { it to on } }.toMap()
        return TaskMonthLayout(first, weeks, days, earlier, own[null] ?: emptyList())
    }
}
