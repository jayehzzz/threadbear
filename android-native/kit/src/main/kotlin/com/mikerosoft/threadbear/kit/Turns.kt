package com.mikerosoft.threadbear.kit

import java.time.Instant
import kotlin.math.roundToLong

/** A thread as shown: messages, with the tool calls between two of them gathered. */
sealed class ThreadItem {
    abstract val id: Long

    data class Message(val message: PhoneMessage) : ThreadItem() {
        override val id get() = message.seq.toLong()
    }

    data class Tools(val items: List<PhoneMessage>) : ThreadItem() {
        override val id get() = (items.firstOrNull()?.seq ?: 0).toLong()
    }

    /** A finished turn's work, folded into one "Worked for 2m 13s" line. */
    data class Worked(val worked: WorkedTurn) : ThreadItem() {
        override val id get() = -(worked.items.firstOrNull()?.id ?: 0L) - 1
    }

    /** "6 min later · Mine the repo finished" before a turn the agent started itself. */
    data class Gap(val gap: TurnGap) : ThreadItem() {
        override val id get() = -gap.seq.toLong() - 1_000_000_000L
    }

    /**
     * "Moved to alex@example.org: mike@example.net hit its 5-hour limit", or
     * "Your stopped message and pictures are saved...": the runner's own
     * line (role note, Turns.fold).
     */
    data class Note(val message: PhoneMessage) : ThreadItem() {
        override val id get() = message.seq.toLong()
    }

    /**
     * The email or message that woke the thread, in place of the runner's
     * message or note that brought it (Turns.fold).
     */
    data class Reply(val message: PhoneMessage) : ThreadItem() {
        override val id get() = message.seq.toLong()
    }

    /**
     * Where an item sits among the thread's rows, for placing a note. A
     * turn's folded work has no place of its own: its line goes above the
     * turn's replies whichever rows it holds, so the note goes by the
     * messages instead. A divider goes with the row after it.
     */
    internal val placedSeq: Int?
        get() = when (this) {
            is Message -> message.seq
            is Note -> message.seq
            is Reply -> message.seq
            is Tools -> items.firstOrNull()?.seq
            is Worked -> null
            is Gap -> gap.seq
        }

    companion object {
        fun group(messages: List<PhoneMessage>): List<ThreadItem> {
            val out = mutableListOf<ThreadItem>()
            for (m in messages) {
                // Drawn as its sender's, where it came in (Turns.fold).
                if (Turns.bringsReply(m)) continue
                val last = out.lastOrNull()
                if (m.role == Role.NOTE) {
                    out += Note(m)
                } else if (m.role == Role.TOOL) {
                    if (last is Tools) out[out.size - 1] = Tools(last.items + m) else out += Tools(listOf(m))
                } else {
                    out += Message(m)
                }
            }
            return out
        }
    }
}

/** A finished turn's working: the messages and tool lines before its reply. */
data class WorkedTurn(val items: List<ThreadItem>, val durationSeconds: Double?) {
    val title: String
        get() {
            val d = durationSeconds
            if (d == null || d < 1) return "Worked"
            val s = d.saturatingInt()
            if (s < 60) return "Worked for ${s}s"
            if (s < 3600) return if (s % 60 == 0) "Worked for ${s / 60}m" else "Worked for ${s / 60}m ${s % 60}s"
            return if ((s % 3600) / 60 == 0) "Worked for ${s / 3600}h" else "Worked for ${s / 3600}h ${(s % 3600) / 60}m"
        }
}

/**
 * The wait before a turn the agent started by itself (TurnGap.swift).
 * [runnerWake]: why the runner sent the message that started it (its
 * `wakeReason`, backend API 98), said over what finished, as the Mac does.
 */
data class TurnGap(val seq: Int, val from: Instant, val to: Instant, val wokeBy: List<WokeTask> = emptyList(), val runnerWake: String? = null) {
    val label: String
        get() {
            val time = later(maxOf(0.0, (to.toEpochMilli() - from.toEpochMilli()) / 1000.0))
            val cause = runnerWake?.trim()?.ifEmpty { null } ?: cause(wokeBy) ?: return time
            return "$time · $cause"
        }

    companion object {
        fun later(interval: Double): String {
            val seconds = interval.roundToLong()
            if (seconds < 60) return if (seconds < 2) "Moments later" else "${seconds}s later"
            val minutes = (seconds / 60.0).roundToLong()
            if (minutes < 60) return "$minutes min later"
            val hours = minutes / 60
            val rest = minutes % 60
            if (hours < 24) return if (rest == 0L) "$hours h later" else "$hours h $rest min later"
            val days = hours / 24
            return if (days == 1L) "A day later" else "$days days later"
        }

        fun cause(tasks: List<WokeTask>): String? {
            if (tasks.isEmpty()) return null
            val agents = tasks.filter { it.kind == "agent" }
            val shown = agents.ifEmpty { tasks }
            val names = shown.map { it.description.trim() }.filter { it.isNotEmpty() }
            val noun = if (agents.isEmpty()) "background job" else "sub-agent"
            return when {
                names.isEmpty() && shown.size == 1 -> "A $noun finished"
                names.isEmpty() -> "${shown.size} ${noun}s finished"
                names.size == 1 && shown.size == 1 -> "${names[0]} finished"
                names.size == 2 && shown.size == 2 -> "${names[0]} and ${names[1]} finished"
                else -> "${names[0]} and ${shown.size - 1} more finished"
            }
        }
    }
}

/** A thread as the Mac shows it once its turns are over (Turns.swift). */
object Turns {
    internal fun isReviewMessage(m: PhoneMessage): Boolean {
        if (m.role != Role.USER || m.origin != "runner") return false
        val text = m.text.trim()
        if (
            text.startsWith("A review panel checked the change you just made") ||
            text.startsWith("The review of your change (thread ") ||
            text.startsWith("The review panel's threads (")
        ) return true
        val marker = " reviewed the change you just made"
        val at = text.indexOf(marker)
        if (at <= 0 || at > 60 || text.substring(0, at).contains('\n')) return false
        var rest = text.substring(at + marker.length)
        if (rest.startsWith(" (review round ")) {
            val close = rest.indexOf(')')
            if (close > 0) rest = rest.substring(close + 1)
        }
        return rest.startsWith(" (thread ")
    }

    internal fun isReviewHibernateNote(m: PhoneMessage): Boolean =
        m.role == Role.NOTE && m.text.startsWith("Hibernating until \"Review: ")

    internal fun foldedReviewNoteSeqs(messages: List<PhoneMessage>, busy: Boolean): Set<Int> {
        val stretches = mutableListOf(mutableListOf<PhoneMessage>())
        for (m in messages) {
            if (m.role == Role.USER && m.origin != "runner" && stretches.last().isNotEmpty()) stretches += mutableListOf<PhoneMessage>()
            stretches.last() += m
        }
        val out = HashSet<Int>()
        for ((idx, stretch) in stretches.withIndex()) {
            if (busy && idx == stretches.lastIndex) continue
            for (j in stretch.indices) {
                if (!isReviewHibernateNote(stretch[j])) continue
                for (k in (j + 1) until stretch.size) {
                    if (isReviewMessage(stretch[k])) {
                        out += stretch[j].seq
                        break
                    }
                    if (stretch[k].role == Role.NOTE) break
                }
            }
        }
        return out
    }

    /**
     * A thread's items, with each note (role note) where it happened: after
     * what was on show before it and before the first reply after it. The
     * notes are taken out first, so a turn folds and picks its reply as if
     * they weren't there, as the Mac keeps them out of its line of work.
     * Turns.swift and web/src/turns.ts do the same.
     * [keepTurn]: a review turn that needs Mike or failed, whose reply stays
     * visible rather than folding into `Worked for …`.
     */
    fun fold(messages: List<PhoneMessage>, busy: Boolean, keepTurn: String? = null): List<ThreadItem> {
        val foldedNotes = foldedReviewNoteSeqs(messages, busy)
        // The "Woke up" note just before the message that woke it goes, as on
        // the Mac: the message says it better.
        val said = messages.zipWithNext().filter { (a, b) -> a.role == Role.NOTE && a.text.startsWith("Woke up") && bringsReply(b) }.map { it.first.seq }.toSet()
        val notes = messages.filter { bringsReply(it) || (it.role == Role.NOTE && it.seq !in foldedNotes && it.seq !in said) }
        val body = messages.filter { it.role != Role.NOTE || it.seq in foldedNotes }
        if (notes.isEmpty()) return foldTurns(body, busy, keepTurn)
        val out = foldTurns(body, busy, keepTurn).toMutableList()
        for (note in notes) {
            val at = out.indexOfFirst { (it.placedSeq ?: Int.MIN_VALUE) > note.seq }.takeIf { it >= 0 } ?: out.size
            if (bringsReply(note)) {
                // The message that started the work goes over it, with the
                // notes from before it, when the work is all from after.
                val k = out.subList(0, at).indexOfLast { it !is ThreadItem.Note && it !is ThreadItem.Reply }
                val above = out.getOrNull(k) as? ThreadItem.Worked
                if (above != null && (above.worked.items.firstOrNull()?.placedSeq ?: Int.MIN_VALUE) > note.seq) {
                    out.removeAt(k)
                    out.addAll(at - 1, listOf(ThreadItem.Reply(note), above))
                    continue
                }
            }
            out.add(at, if (bringsReply(note)) ThreadItem.Reply(note) else ThreadItem.Note(note))
        }
        return out
    }

    /**
     * Whether a row is drawn as the message that woke the thread. Only the
     * runner says who that was, never a message anyone sent.
     */
    fun bringsReply(m: PhoneMessage): Boolean =
        (m.role == Role.NOTE || (m.role == Role.USER && m.origin == "runner")) && WokenBy.of(m.reply) != null

    /**
     * Whether the agent hasn't read the message that woke the thread: it
     * came as a note (Codex), and nothing has been sent since.
     */
    fun replyUnread(m: PhoneMessage, messages: List<PhoneMessage>): Boolean =
        m.role == Role.NOTE && messages.none { it.seq > m.seq && (it.role == Role.USER || bringsReply(it)) }

    /**
     * Which of a done card's rows were started in a new thread, and which
     * thread each is in, from the notes since the card
     * (runner/src/runner/new-threads.ts). The Mac's started_note_row: the
     * runner cuts a long row short with "...", and words that could be either
     * of two rows name neither.
     */
    fun startedRows(next: List<String>, messages: List<PhoneMessage>, card: Int?): Map<Int, String> {
        val opening = "Started a new thread from a follow-up: \""
        val closing = "\"."
        val out = HashMap<Int, String>()
        if (card == null) return out
        for (m in messages) {
            val id = m.startedThreadId?.ifEmpty { null } ?: continue
            if (m.role != Role.NOTE || m.seq <= card || m.text.length < opening.length + closing.length) continue
            if (!m.text.startsWith(opening) || !m.text.endsWith(closing)) continue
            val quoted = m.text.substring(opening.length, m.text.length - closing.length)
            // One ending in "..." may have been cut, or be a row's own words.
            val row = if (quoted.endsWith("...") && quoted.length > 3) {
                next.indices.filter { next[it].startsWith(quoted.dropLast(3)) }.singleOrNull() ?: -1
            } else {
                next.indexOf(quoted)
            }
            if (row >= 0) out[row] = id
        }
        return out
    }

    internal fun foldTurns(messages: List<PhoneMessage>, busy: Boolean, keepTurn: String? = null): List<ThreadItem> {
        val turns = mutableListOf(mutableListOf<PhoneMessage>())
        for (m in messages) {
            if (m.role == Role.USER && m.origin != "runner" && turns.last().isNotEmpty()) turns += mutableListOf<PhoneMessage>()
            turns.last() += m
        }
        val out = mutableListOf<ThreadItem>()
        for ((i, turn) in turns.withIndex()) {
            if (turn.isEmpty()) continue
            val starter = turn.first().takeIf { it.role == Role.USER && it.origin != "runner" }
            val body = if (starter == null) turn else turn.drop(1)
            if (starter != null) out += ThreadItem.Message(starter)
            if (busy && i == turns.size - 1) { out += shownWhole(body); continue }
            // A plan stays out of the fold wherever it is in the turn: it's
            // what Go ahead approves, and a sent-back one is what he asked
            // to change. If the next stretch starts with Mike's answers to an
            // asks card, keep the last turn of this stretch visible too.
            val nextAnswered = (i + 1 < turns.size) && !turns[i + 1].firstOrNull()?.answers.isNullOrEmpty()
            val keepTurns = HashSet<String>()
            if (keepTurn != null) keepTurns += keepTurn
            if (nextAnswered) body.lastOrNull { it.turn != null }?.turn?.let { keepTurns += it }
            val (replyOnly, foldedReviewEnds) = pickReplies(body, keepTurns)
            val reply = if (replyOnly.isEmpty()) emptyList() else (replyOnly.toSet() + body.indices.filter { body[it].plan }).toList()
            if (reply.isEmpty()) { out += shownWhole(body); continue }
            val replySet = reply.toSet()
            val folded = body.filterIndexed { k, _ -> k !in replySet }
            val work = ThreadItem.group(folded)
            if (work.isNotEmpty() && folded.any { it.role == Role.TOOL || it.role == Role.ASSISTANT || isReviewMessage(it) }) {
                val end = body[(reply + foldedReviewEnds).max()].at
                val duration = starter?.let { (end.toEpochMilli() - it.at.toEpochMilli()) / 1000.0 }
                out += ThreadItem.Worked(WorkedTurn(work, duration))
            } else {
                out += work
            }
            val walls = dividers(body, replySet)
            for (r in reply.sorted()) {
                val k = walls.keys.filter { it <= r }.maxOrNull()
                val gap = k?.let { walls[it] }
                if (gap != null && ThreadItem.Gap(gap) !in out) out += ThreadItem.Gap(gap)
                out += ThreadItem.Message(body[r])
            }
        }
        return out
    }

    internal fun shownWhole(body: List<PhoneMessage>): List<ThreadItem> {
        val walls = dividers(body, body.indices.toSet())
        val out = mutableListOf<ThreadItem>()
        var start = 0
        for (k in walls.keys.sorted()) {
            out += ThreadItem.group(body.subList(start, k))
            out += ThreadItem.Gap(walls.getValue(k))
            start = k
        }
        return out + ThreadItem.group(body.subList(start, body.size))
    }

    internal fun waits(body: List<PhoneMessage>): Map<Int, TurnGap> {
        val out = HashMap<Int, TurnGap>()
        var i = 1
        while (i < body.size) {
            // A turn the agent started by itself, or the runner's own
            // message did with its reason (API 98).
            val newTurn = body[i].turn != null && body[i].turn != body[i - 1].turn
            val why = runnerWake(body[i])
            if (!newTurn || (body[i].role == Role.USER && why == null)) { i++; continue }
            var end = i + 1
            while (end < body.size && body[end].turn == body[i].turn && body[end].role != Role.USER) end++
            val woke = body.subList(i, end).firstNotNullOfOrNull { it.wokeBy } ?: emptyList()
            out[i] = TurnGap(body[i].seq, body[i - 1].at, body[i].at, woke, why)
            i = end
        }
        return out
    }

    /** Why the runner sent this message of its own, when it says. */
    internal fun runnerWake(m: PhoneMessage): String? =
        if (m.role == Role.USER && m.origin == "runner") m.wakeReason?.trim()?.ifEmpty { null } else null

    internal fun dividers(body: List<PhoneMessage>, shown: Set<Int>): Map<Int, TurnGap> {
        val gaps = waits(body)
        val out = HashMap<Int, TurnGap>()
        var shownBefore = false
        var waiting: Pair<Int, TurnGap>? = null
        for (k in body.indices) {
            val gap = gaps[k]
            if (gap != null && shownBefore) {
                val earlier = waiting?.second
                waiting = if (earlier != null) k to TurnGap(gap.seq, earlier.from, gap.to, earlier.wokeBy + gap.wokeBy, gap.runnerWake ?: earlier.runnerWake) else k to gap
            }
            if (k !in shown || body[k].role == Role.USER) continue
            waiting?.let { out[it.first] = it.second }
            waiting = null
            shownBefore = true
        }
        return out
    }

    internal fun replies(body: List<PhoneMessage>, keepTurn: String? = null): List<Int> =
        pickReplies(body, if (keepTurn != null) setOf(keepTurn) else emptySet()).first

    internal fun pickReplies(body: List<PhoneMessage>, keepTurns: Set<String> = emptySet()): Pair<List<Int>, List<Int>> {
        val turns = mutableListOf<IntRange>()
        var start = 0
        for (i in 1 until body.size) {
            val newTurn = body[i].turn != null && body[i].turn != body[i - 1].turn
            if (body[i].role == Role.USER || newTurn) {
                turns += start until i
                start = i
            }
        }
        if (body.isNotEmpty()) turns += start until body.size
        fun isFoldedReview(turn: IntRange): Boolean {
            if (!isReviewMessage(body[turn.first])) return false
            if (turn.any { body[it].plan }) return false
            if (keepTurns.isNotEmpty() && turn.any { body[it].turn in keepTurns }) return false
            return true
        }
        fun run(subset: List<IntRange>): List<Int> {
            val covers = subset.indexOfLast { turn ->
                val wakeUp = turn.first > 0 && body[turn.first].role != Role.USER
                !wakeUp && turn.any { body[it].role == Role.ASSISTANT && body[it].summary }
            }
            return subset.drop(if (covers < 0) 0 else covers).flatMap { turn ->
                replyIndexes(body.subList(turn.first, turn.last + 1)).map { it + turn.first }
            }
        }
        val kept = turns.filter { !isFoldedReview(it) }
        val folded = turns.filter(::isFoldedReview)
        if (folded.isNotEmpty()) {
            val shown = run(kept)
            if (shown.isNotEmpty()) {
                val ends = folded.flatMap { turn ->
                    replyIndexes(body.subList(turn.first, turn.last + 1)).map { it + turn.first }
                }
                return shown to ends
            }
        }
        return run(turns) to emptyList()
    }

    internal fun replyIndexes(body: List<PhoneMessage>): List<Int> {
        val summary = body.indexOfLast { it.role == Role.ASSISTANT && it.summary }
        val lastStep = body.indexOfLast(::isStep)
        if (summary >= 0 && lastStep < summary) {
            val words = ((lastStep + 1) until summary).filter { body[it].role == Role.ASSISTANT && !body[it].summary }
            val tail = ((summary + 1) until body.size).filter { body[it].role == Role.ASSISTANT && !body[it].summary }
            val length = words.sumOf { body[it].text.length }
            val base = if (length > body[summary].text.length) words else listOf(summary)
            return base + tail
        }
        val last = body.indexOfLast { it.role == Role.ASSISTANT }
        return if (last >= 0) listOf(last) else emptyList()
    }

    /**
     * The last thing said in the thread: not one of Threadbear's own tool
     * rows, nor a note (the done card and the reply's buttons go by the
     * reply before it).
     */
    /**
     * When the turn still going started, for "Bear with me · 12s": its first
     * row, back past its own messages and Mike's steers (rows of one turn
     * share its `turn`), stopping at Mike's message that started it. Null
     * when the last row (past a note) is a reply (a turn the agent started by
     * itself that has written nothing yet) or the time can't be right, so the
     * line counts from when the phone saw it (Turns.swift, liveStart). Only
     * the live history will do: phone:thread's rows have no `summary` or `turn`.
     */
    fun liveStart(messages: List<PhoneMessage>, now: Instant = Instant.now()): Instant? {
        var i = messages.indexOfLast { it.role != Role.NOTE }
        if (i < 0 || messages[i].summary) return null
        while (i > 0) {
            val cur = messages[i]
            val prev = messages[i - 1]
            val a = cur.turn
            val b = prev.turn
            if (a != null && b != null) {
                if (a != b) break
            } else if ((cur.role == Role.USER && cur.origin != "runner") || prev.summary) {
                break
            }
            i--
        }
        val start = messages[i].at
        // Not a week old, as the Mac's juice::turn_start, nor ahead of this
        // phone's clock (a runner's ahead would hold the count at 0s).
        if (start.isAfter(now) || start.isBefore(now.minusSeconds(7 * 24 * 3600))) return null
        return start
    }

    /**
     * What the done card is keyed on (its ticks, its asked-about rows, its
     * sent state): the last message that isn't a runner's note. Starting a
     * follow-up in a new thread notes it on this thread, which mustn't clear
     * the card's ticks (the iPhone's Turns.doneCardSeq).
     */
    fun doneCardSeq(messages: List<PhoneMessage>): Int? = messages.lastOrNull { it.role != Role.NOTE }?.seq

    fun lastShown(messages: List<PhoneMessage>): PhoneMessage? = messages.lastOrNull { it.role != Role.NOTE && (it.role != Role.TOOL || isStep(it)) }

    internal fun isStep(m: PhoneMessage): Boolean = when (m.role) {
        Role.USER -> true
        Role.ASSISTANT, Role.NOTE -> false
        Role.TOOL -> !(m.text.startsWith("threadbear: ") || m.text.startsWith("Find tools: "))
    }
}
