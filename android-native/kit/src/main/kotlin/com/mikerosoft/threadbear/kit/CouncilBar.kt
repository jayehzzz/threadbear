package com.mikerosoft.threadbear.kit

import java.time.Instant
import kotlinx.serialization.json.JsonObject

/**
 * A running council's stage bar (protocol threads.md, "A council"), as the
 * Mac, the iPhone and the website draw it: four dots on a line with the
 * stage it's at lit, a line per model, the minutes so far, and Finish now
 * and Stop, which send `/council finish` and `/council stop` as typing them
 * would. Mike picked it on 20 Dec 2026 over a live group chat and a note
 * per stage. The thread row carries it while one runs (backend API 157).
 */
data class PhoneCouncil(
    val stage: String,
    val startedAt: String,
    val round: Int? = null,
    val finishing: Boolean = false,
    val canFinish: Boolean = false,
    val models: List<Model> = emptyList(),
) {
    data class Model(val name: String, val status: String, val active: Boolean = false, val out: Boolean = false)

    enum class Mark { DONE, NOW, AHEAD }

    enum class Press(val command: String) { FINISH("/council finish"), STOP("/council stop") }

    /** Each stage's mark, in [STAGES] order: a stage this build doesn't know lights none. */
    val marks: List<Mark>
        get() {
            val at = STAGES.indexOfFirst { it.first == stage }
            return STAGES.indices.map { i -> if (at < 0 || i > at) Mark.AHEAD else if (i == at) Mark.NOW else Mark.DONE }
        }

    fun label(i: Int): String {
        val (key, label) = STAGES[i]
        val r = round
        return if (key == "attacks" && r != null && r >= 3) "$label (round $r)" else label
    }

    /** "16 min so far". */
    fun soFar(now: Instant): String {
        val start = FlexibleDate.parseIso(startedAt) ?: return ""
        val mins = maxOf(1L, maxOf(0L, now.toEpochMilli() - start.toEpochMilli()) / 60_000)
        return if (mins < 60) "$mins min so far" else "${mins / 60} h ${mins % 60} min so far"
    }

    /** What the bar says of a press the runner hasn't shown yet, or of Finish now once it has. */
    fun pendingWords(pressed: Press?): String? = when (pressed) {
        Press.STOP -> "Stopping…"
        Press.FINISH -> "Finishing early…"
        null -> if (finishing) "Finishing early" else null
    }

    companion object {
        val STAGES = listOf("alone" to "Alone", "measuring" to "Measuring", "attacks" to "Attacks", "chair" to "Chair")
        const val FINISH_TIP = "Stop what's still working and have the chair decide on what there is so far."
        const val STOP_TIP = "End the council now, with no answer."

        /** A press stands until the row shows it took: Finish now once it's finishing, Stop once it's gone. */
        fun taken(pressed: Press, council: PhoneCouncil?): Boolean = council == null || (pressed == Press.FINISH && council.finishing)

        /** Read leniently: a model it can't read is left out, never the thread. */
        fun read(o: JsonObject): PhoneCouncil? {
            val stage = o.str("stage") ?: return null
            return PhoneCouncil(
                stage = stage,
                startedAt = o.str("startedAt") ?: "",
                round = o.num("round")?.toInt(),
                finishing = o.bool("finishing") == true,
                canFinish = o.bool("canFinish") == true,
                models = o.arr("models")?.lossy { val m = it as JsonObject; Model(m.str("name") ?: "", m.str("status") ?: "", m.bool("active") == true, m.bool("out") == true) } ?: emptyList(),
            )
        }
    }
}
