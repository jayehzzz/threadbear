package com.mikerosoft.threadbear.kit

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale
import kotlinx.serialization.json.JsonObject

// What a runner's note shows as its pill on a line across the column, and
// the box it opens into: a kind (its icon and colour), a bold headline, a
// few quieter words, the whole sentence and the facts behind it. Mike picked
// the look on 18 Dec 2026 (the Mac's rows/note.rs and core's note_view.rs);
// the wait line between turns and a schedule's message are pills too.

/** What kind of thing a note says happened, which picks its icon and colour. */
enum class NoteKind {
    HIBERNATE, WAKE, LATER, ARCHIVE, INBOX, SCHEDULE, LOGIN, FOLDER, OUTSIDE, LIFTED, SAVED,

    /** The thread's model changed, or a usage limit moved it to another (backend API 165; "other" before). */
    MODEL,

    /** A schedule's message to the thread, not a change to the thread. */
    MESSAGE,
    OTHER;

    companion object {
        /** The backend's word for it; one this app doesn't know yet is OTHER. */
        fun of(word: String?): NoteKind = entries.firstOrNull { it.name.equals(word, ignoreCase = true) } ?: OTHER
    }
}

data class NoteFact(val label: String, val value: String)

/**
 * The runner's own account of a note (a message row's optional `noteCard`):
 * what its pill and box show, so the phone needn't read the sentence back.
 */
data class NoteCard(
    val kind: NoteKind,
    val warning: Boolean,
    val headline: String,
    val detail: String? = null,
    val facts: List<NoteFact> = emptyList(),
    /**
     * What the box says when it isn't the note's whole text (API 165): an
     * Out of note's sentence alone, a switch note's lines after the first.
     * Empty: the box has no sentence, only its facts. Null: the whole text.
     */
    val full: String? = null,
) {
    companion object {
        /** Null for one with no headline; a fact missing a label or value is left out. */
        fun read(o: JsonObject): NoteCard? {
            val headline = o.str("headline")?.trim()?.ifEmpty { null } ?: return null
            return NoteCard(
                kind = NoteKind.of(o.str("kind")),
                warning = o.bool("warning") ?: false,
                headline = headline,
                detail = o.str("detail")?.trim()?.ifEmpty { null },
                facts = o.arr("facts")?.lossy { val f = it as JsonObject; NoteFact(f.needStr("label"), f.needStr("value")) }
                    ?.filter { it.label.isNotBlank() && it.value.isNotBlank() }.orEmpty(),
                full = o.str("full")?.trim(),
            )
        }
    }
}

/** A note as it's drawn: the pill's words, and what its box holds. */
data class NoteView(
    val kind: NoteKind,
    val warning: Boolean,
    /** The bold words on the pill: "Hibernating", "Switched login". */
    val headline: String,
    /** The quieter words after it: "until 11:37 am", "now claude-3". */
    val detail: String? = null,
    /** The sentence for the box (the whole note unless its card says less); empty, none. */
    val full: String = "",
    /** What the sentence names, label over value in the box. */
    val facts: List<NoteFact> = emptyList(),
) {
    /** The pill's words as one line, for TalkBack and tests. */
    val pillText: String get() = if (detail != null) "$headline $detail" else headline

    /** Whether opening it would show anything the pill doesn't (a full stop isn't more). */
    val opens: Boolean get() = facts.isNotEmpty() || (full.isNotBlank() && full.trim().trimEnd('.') != pillText)

    companion object {
        /** The longest detail a pill shows before cutting it with "…". */
        const val DETAIL_CHARS = 56
        /** A first clause longer than this isn't a headline. */
        const val HEADLINE_CHARS = 36

        private val warnings = listOf("Couldn't", "Didn't", "Not ", "Can't", "Won't", "Stopped this turn", "This thread's machine can't")

        private fun make(kind: NoteKind, warning: Boolean, headline: String, detail: String?, full: String, facts: List<NoteFact> = emptyList()) =
            NoteView(kind, warning, headline, detail?.takeIf { it.isNotBlank() }?.let { clip(it, DETAIL_CHARS) }, full, facts.filter { it.value.isNotEmpty() })

        /** A note row: the runner's card when it sent one, else read from its sentence. */
        fun of(m: PhoneMessage): NoteView {
            val card = m.noteCard ?: return sentence(m.text)
            val text = m.text.trim()
            val full = card.full ?: text
            val warning = card.warning || isWarning(firstLine(text))
            // The runner sends a lifted hold as "outside" too; it gets an open lock.
            val kind = if (card.kind == NoteKind.OUTSIDE && card.headline.trim() == "Hold lifted") NoteKind.LIFTED else card.kind
            return make(kind, warning, clip(card.headline, DETAIL_CHARS), card.detail, full,
                card.facts.map { NoteFact(it.label.trim(), it.value.trim()) })
        }

        /**
         * A note with no card (an older runner's, or one relayed from
         * another): its first clause before ": " if that's short, else its
         * first words, and the whole sentence in the box (the Mac's `other`).
         */
        fun sentence(text: String): NoteView {
            val full = text.trim()
            val line = firstLine(full)
            val warning = isWarning(line)
            val colon = line.indexOf(": ")
            if (colon >= 0) {
                val head = line.substring(0, colon)
                if (head.codePointCount(0, head.length) <= HEADLINE_CHARS && '"' !in head) {
                    return make(NoteKind.OTHER, warning, head, line.substring(colon + 2), full)
                }
            }
            val plain = line.trimEnd('.')
            if (plain.codePointCount(0, plain.length) <= HEADLINE_CHARS) return make(NoteKind.OTHER, warning, plain, null, full)
            return NoteView(NoteKind.OTHER, warning, clip(plain, DETAIL_CHARS), null, full)
        }

        /**
         * The wait line between turns ("6 min later · Mine the repo
         * finished") as a pill: a clock, how long it waited, then what
         * woke it. It opens only when there's more than the pill shows:
         * several things finished, or what finished didn't fit (the Mac's
         * `gap_view`).
         */
        fun gap(gap: TurnGap): NoteView {
            val later = TurnGap.later(maxOf(0.0, (gap.to.toEpochMilli() - gap.from.toEpochMilli()) / 1000.0))
            val label = gap.label
            val at = label.indexOf(" · ")
            val cause = if (at >= 0) firstLine(label.substring(at + 3)) else null
            val view = make(NoteKind.LATER, false, later, cause, "")
            val finished = gap.wokeBy.filter { it.description.isNotBlank() }.take(4).map {
                NoteFact(if (it.kind == "agent") "Sub-agent" else "Background job", clip(firstLine(it.description), 120))
            }.filter { it.value.isNotEmpty() }
            val cut = view.detail != cause?.trimEnd('.') || '\n' in label
            return if (gap.runnerWake == null && (finished.size > 1 || cut)) view.copy(full = label, facts = finished)
            else view.copy(full = view.pillText)
        }

        /**
         * A schedule's message to the thread, as a note's pill but blue with
         * an envelope, saying what it is: "Scheduled message", then the
         * schedule's name, or what its check found when it found something.
         * It opens into the same box as a note, with the message in it and,
         * under that, the schedule and when it runs (the Mac's
         * `schedule_view`). Mike picked option A of review 8e97aa7f on 19 Dec
         * 2026: closed, the old calendar pill read like a change to the
         * thread, and opened it was the old message card.
         */
        fun schedule(title: String, whenText: String, found: String?): NoteView {
            val name = title.trim().ifEmpty { "Untitled" }
            val detail = found?.trim()?.ifEmpty { null } ?: name
            val facts = listOf(NoteFact("Schedule", name), NoteFact("Runs", whenText.trim()))
            return make(NoteKind.MESSAGE, false, "Scheduled message", detail, "", facts)
        }

        private fun isWarning(line: String) = warnings.any { line.startsWith(it) }

        private fun firstLine(text: String): String = text.split('\n').firstOrNull { it.isNotBlank() }?.trim() ?: text.trim()

        /** At most `chars` characters, back to a whole word if there's one not too far back, then "…". */
        fun clip(text: String, chars: Int): String {
            val t = text.trim().trimEnd('.').trim()
            if (t.codePointCount(0, t.length) <= chars) return t
            var cut = t.substring(0, t.offsetByCodePoints(0, chars))
            val space = cut.lastIndexOf(' ')
            if (space > chars / 2) cut = cut.substring(0, space)
            return cut.trimEnd(',', ';', ':', ' ') + "…"
        }
    }
}

/**
 * A button bottom right in a note's opened box, for what can be done about
 * it from the phone (the Mac's `note_buttons`). The Mac's others (Show
 * schedules, Open Usage, Open Patches, Show in Finder) go to screens this
 * app doesn't have. `change` is what pressing it sends; null for one that
 * opens something on the phone instead.
 */
enum class NoteButton(val label: String, val change: ThreadChange?) {
    /** Bring a hibernating thread back to the inbox now. */
    WAKE_NOW("Wake now", ThreadChange.Wake),
    /** Bring back a thread Quiet inbox archived, and teach it to show ones like it (API 156). */
    SHOULD_HAVE_SHOWN("Should've shown me", ThreadChange.UnarchiveWithVerdict(UnarchiveVerdict.SHOULD_HAVE_SHOWN)),
    /** Open the composer's model picker, to move a thread a usage limit switched somewhere else. */
    MOVE_TO("Move to…", null);

    companion object {
        /** A note saying the thread went to sleep or woke, as the Mac reads it from the sentence. */
        fun isSleepNote(m: PhoneMessage): Boolean = m.role == Role.NOTE && m.text.trimStart().let { t ->
            t.startsWith("Hibernat") || t.startsWith("Moved to Hibernating") || t.startsWith("Woke") || t.startsWith("Woken")
        }

        /** The newest hibernate or wake note's seq: one before it has been overtaken. */
        fun lastSleepNote(messages: List<PhoneMessage>): Int? = messages.filter(::isSleepNote).maxOfOrNull { it.seq }

        /** A usage limit switched the thread's model or login ("Out of Claude: now on Gemini Neon"; the Mac's `is_out_of_note`). */
        fun isOutOf(view: NoteView): Boolean =
            view.warning && (view.kind == NoteKind.MODEL || view.kind == NoteKind.LOGIN) && view.headline.startsWith("Out of ")

        /**
         * What a note's box offers, given the thread as this phone shows it
         * (a change tapped here counts at once, so its button goes):
         * Wake now on a hibernate or schedule note that isn't a warning,
         * while the thread sleeps, with no later hibernate or wake note;
         * Should've shown me on a Quiet inbox archive note while the thread
         * is archived, from backend API 156; Move to… on an Out of note while
         * this phone can change the thread's model (`canPickModel`, as the
         * composer's chip). Only a note that opens has a box.
         */
        fun of(
            view: NoteView, seq: Int, thread: PhoneThread, lastSleepNote: Int?, apiVersion: Int, now: Instant,
            canPickModel: Boolean = false,
        ): List<NoteButton> {
            if (!view.opens) return emptyList()
            val buttons = mutableListOf<NoteButton>()
            val asleep = thread.snoozedUntilRestart == true || thread.snoozedUntil?.isAfter(now) == true
            val overtaken = lastSleepNote != null && lastSleepNote > seq
            if ((view.kind == NoteKind.HIBERNATE || view.kind == NoteKind.SCHEDULE) && !view.warning && asleep && !overtaken) {
                buttons += WAKE_NOW
            }
            if (view.kind == NoteKind.ARCHIVE && "Quiet inbox" in view.headline && thread.archivedAt != null &&
                apiVersion >= BackendApi.SHOULD_HAVE_SHOWN
            ) {
                buttons += SHOULD_HAVE_SHOWN
            }
            if (canPickModel && isOutOf(view)) buttons += MOVE_TO
            return buttons
        }
    }
}

/** The time on a note's pill: "9:02 am" today, "Thu 9:02 am" this week, "12 Dec" before that (the Mac's `note_time`). */
object NoteTime {
    fun label(at: Instant, now: Instant, zone: ZoneId = ZoneId.systemDefault(), clock24: Boolean = false): String {
        val day = FlexibleDate.held(at).atZone(zone)
        val today = FlexibleDate.held(now).atZone(zone)
        val days = ChronoUnit.DAYS.between(day.toLocalDate(), today.toLocalDate())
        val clock = if (clock24) DateTimeFormatter.ofPattern("HH:mm", Locale.UK).format(day)
        else DateTimeFormatter.ofPattern("h:mm", Locale.UK).format(day) + if (day.hour < 12) " am" else " pm"
        return when {
            days == 0L -> clock
            days in 1..6 -> DateTimeFormatter.ofPattern("EEE", Locale.UK).format(day) + " " + clock
            day.year == today.year -> DateTimeFormatter.ofPattern("d MMM", Locale.UK).format(day)
            else -> DateTimeFormatter.ofPattern("d MMM yyyy", Locale.UK).format(day)
        }
    }
}
