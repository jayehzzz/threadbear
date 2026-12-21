package com.mikerosoft.threadbear.kit

/**
 * The line a schedule's message starts with, `[Scheduled: "<title>",
 * <whenText>]` (docs/protocol/projects.md, "Schedules"; ScheduledHeader.swift
 * and the Mac's `ScheduledHeader`). The phone draws these as a card with a
 * clock and the schedule's name, not as Mike's bubble with the raw line.
 */
data class ScheduledHeader(val title: String, val whenText: String, val body: String) {
    companion object {
        private const val LEAD = "[Scheduled: \""

        fun parse(text: String): ScheduledHeader? {
            val lines = text.split("\n", limit = 2)
            val first = lines[0].trimSpaces()
            if (!first.startsWith(LEAD) || !first.endsWith("]")) return null
            val inner = first.substring(LEAD.length, first.length - 1)
            // The title may hold quotes and commas; the runner's words for the
            // time never hold `", `, so the last one splits them.
            val split = inner.lastIndexOf("\", ")
            if (split < 0) return null
            val body = if (lines.size > 1) lines[1].trim() else ""
            return ScheduledHeader(inner.substring(0, split), inner.substring(split + 3), body)
        }
    }
}

/** A message a schedule sent (origin "schedule"): drawn as a card, not Mike's bubble. */
val PhoneMessage.isFromSchedule: Boolean get() = role == Role.USER && origin == "schedule"

/** A schedule's card: what it says on top (name · when), and the words under it. */
val PhoneMessage.scheduledCard: Pair<String, String>?
    get() {
        if (!isFromSchedule) return null
        val header = ScheduledHeader.parse(text) ?: return "Sent by a schedule" to text.trim()
        val name = header.title.ifEmpty { "Untitled" }
        return (if (header.whenText.isEmpty()) name else "$name · ${header.whenText}") to header.body
    }

/**
 * A message from a schedule or another thread's agent, drawn as one line
 * until it's tapped open (the Mac's `UserMessage::folds` and `gist`, Mike,
 * 3 Dec 2026): email doorbell checks and threads briefing each other each
 * ran a card tall. A move's note, the runner's own messages and Mike's don't
 * fold, nor does the message a thread opens with ([opening]).
 */
object FoldedMessage {
    private const val FOUND = "Its check found this:"
    private const val LIMIT = 300

    fun folds(m: PhoneMessage): Boolean = m.isFromSchedule || m.agentHeader.let { it != null && it.movedTo == null }

    /**
     * The folded line's words: what a schedule's check found when it found
     * something (the brief is the same every run), or else the message's
     * first sentence, without its Markdown.
     */
    fun gist(m: PhoneMessage): String {
        val body = (if (m.isFromSchedule) ScheduledHeader.parse(m.text)?.body else m.agentHeader?.body) ?: m.text
        val at = body.lastIndexOf(FOUND)
        if (at >= 0) return found(body.substring(at)) ?: firstSentence(body.substring(0, at))
        return firstSentence(body)
    }

    /**
     * What a schedule's check found, when it found something: the first
     * line after "Its check found this:", cut as the gist is (the Mac's
     * `check_found`). The pill says it in place of the schedule's name.
     */
    fun checkFound(m: PhoneMessage): String? {
        if (!m.isFromSchedule) return null
        val body = ScheduledHeader.parse(m.text)?.body ?: m.text
        val at = body.lastIndexOf(FOUND)
        return if (at >= 0) found(body.substring(at)) else null
    }

    /** The first line of words after [FOUND], which `from` starts with. */
    private fun found(from: String): String? =
        firstLine(markdownWords(from.substring(FOUND.length)))?.let(::firstField)?.ifEmpty { null }?.let(::clip)

    /**
     * The seq of the message the thread started with, once the transcript
     * reaches back that far (`Model::opening_message` on the Mac): a
     * schedule's or another thread's message there sets the thread up, so it
     * stays open where later ones fold.
     */
    fun opening(messages: List<PhoneMessage>, hasEarlier: Boolean): Int? =
        if (hasEarlier) null else messages.firstOrNull { it.role == Role.USER }?.seq

    /** Its first line of words, up to the first full stop, question or exclamation mark followed by a space. */
    private fun firstSentence(markdown: String): String {
        val line = firstLine(markdownWords(markdown)) ?: return ""
        val end = listOf(". ", "? ", "! ").map { line.indexOf(it) }.filter { it >= 0 }.minOrNull()?.plus(1) ?: line.length
        return clip(line.substring(0, end))
    }

    /**
     * A check's line up to its first tab, runs of spaces closed up: `gh`'s
     * tab-separated fields ("PR #65178 changed: OPEN\t2\t2\t893d05f9…") ran
     * the folded line long with numbers and hashes (thread 9390dd2c, 18 Dec
     * 2026). The opened message still has them all.
     */
    private fun firstField(line: String): String = line.substringBefore('\t').replace(spaces, " ").trim()

    private val spaces = Regex(" {2,}")

    private fun firstLine(words: String): String? = words.lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() }

    /** At most 300 characters: the line truncates long before that. */
    private fun clip(line: String): String {
        if (line.codePointCount(0, line.length) <= LIMIT) return line
        return line.substring(0, line.offsetByCodePoints(0, LIMIT)) + "…"
    }

    /** Markdown's words as they're drawn: no `**`, `#` or link addresses, a line between blocks, code as it is. */
    fun markdownWords(text: String): String = buildString { blocks(MarkdownBlock.parse(text), this) }.trimEnd()

    private fun blocks(list: List<MarkdownBlock>, out: StringBuilder) {
        for (block in list) when (block) {
            is MarkdownBlock.Paragraph -> out.line(inline(block.text))
            is MarkdownBlock.Heading -> out.line(inline(block.text))
            is MarkdownBlock.ListItem -> out.line(inline(block.text))
            is MarkdownBlock.Code -> out.line(block.text)
            is MarkdownBlock.Rich -> out.line(block.source)
            is MarkdownBlock.Draft -> out.line(block.draft.source)
            is MarkdownBlock.Quote -> blocks(block.blocks, out)
            is MarkdownBlock.Table -> (listOf(block.header) + block.rows).forEach { row -> out.line(row.joinToString("\t") { inline(it) }) }
            is MarkdownBlock.Image, MarkdownBlock.Rule -> {}
        }
    }

    // A code run comes padded with a space each side, for its pill.
    private fun inline(text: String): String =
        InlineMarks.parse(text).joinToString("") { if (InlineMarks.Mark.CODE in it.marks) it.text.trim() else it.text }

    private fun StringBuilder.line(words: String) {
        append(words)
        if (!endsWith("\n")) append('\n')
    }
}
