package com.mikerosoft.threadbear.kit

import java.time.DateTimeException
import java.time.LocalDate
import java.time.ZoneId
import java.time.temporal.ChronoUnit

// Due dates on the phone's Tasks page (TaskDates.swift): the day a task is
// due where the phone is, the words on a row, and the Due sheet's quick picks.

/** How a due date reads on a row: red when late, the accent today. */
enum class DueTone { LATE, TODAY, UPCOMING }

data class DueLabel(val text: String, val tone: DueTone)

/** One of the Due sheet's quick picks. */
data class DuePick(val title: String, val day: LocalDate)

object TaskDates {
    val weekdayNames = listOf("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
    val monthNames = listOf("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
    private val monthLongNames = listOf(
        "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
    )

    /** "YYYY-MM-DD" exactly, null for anything else. */
    fun findPlainDay(text: String): LocalDate? {
        if (text.length != 10 || text[4] != '-' || text[7] != '-') return null
        if (text.withIndex().any { (i, c) -> i != 4 && i != 7 && c !in '0'..'9' }) return null
        return try {
            LocalDate.of(text.substring(0, 4).toInt(), text.substring(5, 7).toInt(), text.substring(8, 10).toInt())
        } catch (_: DateTimeException) {
            null
        }
    }

    /**
     * The local day a due date falls on: a plain date is that day; a time
     * (UTC or with an offset) is the day it is in `zone`, not its first ten
     * letters. Null when it doesn't read as a date.
     */
    fun findDueDay(due: String?, zone: ZoneId = ZoneId.systemDefault()): LocalDate? {
        val text = due?.trim() ?: return null
        return findPlainDay(text) ?: FlexibleDate.parseIso(text)?.atZone(zone)?.toLocalDate()
    }

    /** "Mon 21". */
    fun shortTitle(day: LocalDate): String = "${weekdayNames[day.dayOfWeek.value - 1]} ${day.dayOfMonth}"

    /** "Mon 21 Dec". */
    fun mediumTitle(day: LocalDate): String = "${shortTitle(day)} ${monthNames[day.monthValue - 1]}"

    /** "December 2026". */
    fun monthTitle(day: LocalDate): String = "${monthLongNames[day.monthValue - 1]} ${day.year}"

    /**
     * "Yesterday", "2 days late", "Today", "Mon 21" within the week ahead,
     * else "Thu 24 Dec" (with the year when it isn't this one's).
     */
    fun getDueLabel(day: LocalDate, today: LocalDate): DueLabel {
        val ahead = ChronoUnit.DAYS.between(today, day)
        return when {
            ahead < -1 -> DueLabel("${-ahead} days late", DueTone.LATE)
            ahead == -1L -> DueLabel("Yesterday", DueTone.LATE)
            ahead == 0L -> DueLabel("Today", DueTone.TODAY)
            ahead <= 6 -> DueLabel(shortTitle(day), DueTone.UPCOMING)
            else -> DueLabel(if (day.year == today.year) mediumTitle(day) else "${mediumTitle(day)} ${day.year}", DueTone.UPCOMING)
        }
    }

    /**
     * Today, Tomorrow, the coming Monday (left out when that's tomorrow),
     * and Next week: the Monday after it.
     */
    fun listDuePicks(today: LocalDate): List<DuePick> {
        val monday = today.plusDays(8L - today.dayOfWeek.value)
        val tomorrow = today.plusDays(1)
        return listOfNotNull(
            DuePick("Today", today),
            DuePick("Tomorrow", tomorrow),
            DuePick("Monday", monday).takeIf { monday != tomorrow },
            DuePick("Next week", monday.plusDays(7)),
        )
    }
}
