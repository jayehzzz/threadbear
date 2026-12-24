package com.mikerosoft.threadbear.kit

/** What's picked on a done card: the rows ticked, and the rows asked what they mean. */
data class DoneCardPicks(val ticked: Set<Int> = emptySet(), val explained: Set<Int> = emptySet()) {
    /**
     * Row [index] is being started in a new thread of its own: off the next
     * message at once (neither ticked nor asked about), so a Send meanwhile
     * doesn't hand the same work to this thread too. The rest as they were.
     */
    fun starting(index: Int) = DoneCardPicks(ticked - index, explained - index)

    /**
     * That start failed: row [index] gets back what it had [before] it, the
     * rest stay as they are now. On a pick-one card its tick comes back only
     * if no other row has been picked since.
     */
    fun restored(index: Int, before: DoneCardPicks, pickOne: Boolean = false) = DoneCardPicks(
        ticked = if (index in before.ticked && !(pickOne && ticked.isNotEmpty())) ticked + index else ticked,
        explained = if (index in before.explained) explained + index else explained,
    )
}

/**
 * A done card's row as Start it in a new thread knows it: the card (its
 * last non-note seq, Turns.doneCardSeq), the row's place and its words, so
 * a later card's row, even with the same words, is another row.
 */
data class CarryOnRow(val card: Int?, val index: Int, val text: String)

/** What a done card row's menu offers for Start it in a new thread. */
sealed interface CarryOnOffer {
    /** Whether the row can be ticked: not while it's being started, or it could go with the next message after all. */
    val ticks: Boolean get() = this != Starting

    /** Not started from here: Start it in a new thread. */
    data object Start : CarryOnOffer
    /** On its way: a spinner, no taps. */
    data object Starting : CarryOnOffer
    /** Started, and the runner named the thread: Open the new thread. */
    data class Open(val threadId: String) : CarryOnOffer
    /** Started (or the Mac has it but hasn't said), thread not known: shown, but not offered again. */
    data object Started : CarryOnOffer

    companion object {
        /** [carrying]: the rows on their way; [carried]: the rows started, with the thread each made if named; [noted]: the thread its note names (Turns.startedRows), started from any device. */
        fun of(row: CarryOnRow, carrying: Set<CarryOnRow>, carried: Map<CarryOnRow, String?>, noted: String? = null): CarryOnOffer = when {
            row in carrying -> Starting
            row in carried -> (carried[row] ?: noted)?.let(::Open) ?: Started
            noted != null -> Open(noted)
            else -> Start
        }
    }
}

/** An ask answered, as phone:send takes it. */
data class AskAnswer(val action: String, val answer: String) {
    companion object {
        /** The message the Mac sends (Decisions.message): each picked ask, then the rest. */
        fun message(asks: List<PhoneAsk>, picks: Map<Int, Int>, extra: String = ""): String {
            val parts = answers(asks, picks).map { (i, a) ->
                if (asks.size == 1) "${a.action}\n${a.answer}"
                else "${i + 1}. ${a.action}\n   " + a.answer.replace("\n", "\n   ")
            }.toMutableList()
            val more = extra.trim()
            if (more.isNotEmpty()) parts += more
            return parts.joinToString("\n\n")
        }

        /**
         * The Mac's follow_up_message (desktop/core/src/composer.rs): the
         * follow-ups ticked on the done card, one on its own or several as a
         * list, then a question about the ones he asked what they mean, then
         * what he typed.
         */
        fun followUpMessage(followUps: List<String>, extra: String = "", explain: List<String> = emptyList()): String {
            var body = if (followUps.size == 1) followUps[0] else followUps.joinToString("\n") { "- $it" }
            if (explain.isNotEmpty()) {
                val question = if (explain.size == 1) "What do you mean by \"${explain[0]}\"? Please explain."
                else "What do you mean by these? Please explain.\n" + explain.joinToString("\n") { "- $it" }
                body += (if (body.isEmpty()) "" else "\n\n") + question
            }
            val more = extra.trim()
            if (more.isNotEmpty()) body += (if (body.isEmpty()) "" else "\n\n") + more
            return body
        }

        /**
         * A follow-up row as its words: each Markdown link as its words (the
         * Mac draws a PR, thread or task link as a chip), never the raw
         * `[words](address)`. Escaped brackets in the words come back.
         */
        fun linkWords(text: String): String {
            if (!text.contains("](")) return text
            return LINK.replace(text) { it.groupValues[1].replace("\\[", "[").replace("\\]", "]") }
        }

        private val LINK = Regex("""!?\[((?:\\.|[^\]\\\n])*)\]\([^)\s]*\)""")

        fun answers(asks: List<PhoneAsk>, picks: Map<Int, Int>): List<Pair<Int, AskAnswer>> =
            asks.withIndex().mapNotNull { (i, ask) ->
                val n = picks[i] ?: return@mapNotNull null
                val choice = ask.choices.getOrNull(n) ?: return@mapNotNull null
                i to AskAnswer(ask.action, choice)
            }
    }
}

/** The answers map for a question card, as the Mac builds it (Answers in Backend.swift). */
object Answers {
    fun build(questions: List<Question>, chosen: Map<Int, Set<String>>, typed: String): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        val t = typed.trim()
        val last = questions.size - 1
        for ((index, q) in questions.withIndex()) {
            var parts = q.options.map { it.label }.filter { chosen[index]?.contains(it) == true }
            if (t.isNotEmpty() && index == last) parts = if (q.multiSelect) parts + t else listOf(t)
            if (parts.isNotEmpty()) out[q.question] = parts.joinToString(", ")
        }
        return out
    }

    /** One line for the transcript: "Which database? Convex · Tests? Yes". */
    fun summary(questions: List<Question>, answers: Map<String, String>): String =
        questions.mapNotNull { q -> answers[q.question]?.let { if (questions.size == 1) it else "${q.header ?: q.question} $it" } }
            .joinToString(" · ")
}
