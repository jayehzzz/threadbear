package com.mikerosoft.threadbear.kit

/**
 * An agent's `[title](button:<id>)` links drawn as buttons (ReplyButtons.swift,
 * docs/protocol/events.md "Reply buttons", backend API 59): blue starts a thread,
 * purple sends a message, green with a tick once pressed. The web page's
 * reply-buttons.ts says the same; keep them alike. A row carries what a
 * button says and where it goes (MessageButton), never the brief or message
 * behind it, which stay on the Mac.
 */
object ReplyButtons {
    data class Link(val id: String, val title: String)
    data class Trailing(val text: String, val links: List<Link>)

    /**
     * A line's button links at its end, peeled off so they can be drawn as
     * real buttons after its words ("- Pebble form due. [Fill it in](button:x)").
     * A link with words after it stays in the text, where it's drawn as a link.
     */
    fun trailing(text: String): Trailing {
        var rest = text
        val links = mutableListOf<Link>()
        while (true) {
            val (before, link) = lastButton(rest) ?: break
            links.add(0, link)
            rest = before
        }
        return Trailing(rest.trim { it == ' ' || it == '\t' }, links)
    }

    /**
     * The button link `text` ends in, and the words before it: what
     * `(?s)(.*?)[\s,;·|]*\[([^\]\n]+)\]\(button:([a-z0-9]{8})\)[\s.,;·|]*`
     * matches whole, read from the end in one pass. That match tried every
     * start, seconds on the main thread for a long run of `[` or `|`, even
     * one made to end like a button (the iPhone's endsInButton check only
     * spared text that doesn't; R19 cross-lab review).
     */
    internal fun lastButton(text: String): Pair<String, Link>? {
        var end = text.length
        while (end > 0 && (isSpace(text[end - 1]) || text[end - 1] in ".,;·|")) end--
        // "](button:" then the 8-character id then ")".
        if (end < 18 || text[end - 1] != ')') return null
        val id = text.substring(end - 9, end - 1)
        if (!id.all { it in 'a'..'z' || it in '0'..'9' }) return null
        val close = end - 18
        if (!text.startsWith("](button:", close)) return null
        // The title runs back to the last `]` or new line; it starts after the
        // first `[` in that run that leaves it some words (the regex's lazy start).
        var from = close
        while (from > 0 && text[from - 1] != ']' && text[from - 1] != '\n') from--
        val open = text.indexOf('[', from).takeIf { it in from until close - 1 } ?: return null
        var before = open
        while (before > 0 && (isSpace(text[before - 1]) || text[before - 1] in ",;·|")) before--
        return text.substring(0, before) to Link(id, text.substring(open + 1, close))
    }

    /**
     * `\s` as the phone's regexes had it: Android's are Unicode, so a
     * no-break space counted too (as on the iPhone), where a JVM's are ASCII.
     */
    private fun isSpace(c: Char) = c.isWhitespace()

    private val anyButton = Regex("""\[([^\]\n]+)\]\(button:([^)\s]*)\)""")

    /**
     * The text with every button link whose id isn't in `except` as just its
     * title: an older runner's row, or a button the thread no longer keeps.
     */
    fun unlinking(text: String, except: Set<String>): String {
        if (!text.contains("](button:")) return text
        return anyButton.replace(text) { if (it.groupValues[2] in except) it.value else it.groupValues[1] }
    }

    sealed class Look {
        data object Ready : Look()
        data object Pressing : Look()
        data class Pressed(val threadId: String?) : Look()
        data class Failed(val note: String) : Look()
    }

    /**
     * What a button shows: the row's state, with this phone's own press on
     * top until the row catches up. `asking`: a press is on its way to the
     * backend, or its command hasn't finished.
     */
    fun look(button: MessageButton, status: CommandStatus?, asking: Boolean): Look {
        button.pressedThreadId?.let { return Look.Pressed(it) }
        if (status?.state == CommandState.DONE) return Look.Pressed(status.threadId)
        if (asking || status?.state == CommandState.PENDING || status?.state == CommandState.TAKEN) return Look.Pressing
        if (status?.state == CommandState.FAILED) return Look.Failed(status.note ?: "The runner couldn't press it.")
        button.failed?.let { return Look.Failed(it) }
        return Look.Ready
    }

    /**
     * What a button shows with this phone's press as a [PendingCommand]: one
     * the Mac hasn't picked up in time can be pressed again (the runner
     * presses it once however many times it's asked), saying why, rather
     * than spinning for ever.
     */
    fun look(button: MessageButton, pending: PendingCommand): Look = when (pending) {
        PendingCommand.Idle -> look(button, null, asking = false)
        is PendingCommand.Sending, is PendingCommand.Queued, is PendingCommand.Taken -> look(button, null, asking = true)
        is PendingCommand.Done -> look(button, pending.result ?: CommandStatus(CommandState.DONE), asking = false)
        is PendingCommand.Failed -> look(button, CommandStatus(CommandState.FAILED, note = pending.reason), asking = false)
        is PendingCommand.TimedOut -> button.pressedThreadId?.let { Look.Pressed(it) }
            ?: Look.Failed(pending.timedOutNote ?: "The Mac hasn't picked this up yet.")
    }

    /** What a screen reader says, and where it goes. */
    fun hint(button: MessageButton): String = when (button.kind) {
        "start" -> button.target?.let { "Starts a thread in $it" } ?: "Starts a thread"
        else -> button.target?.let { "Sends a message to $it" } ?: "Sends a message"
    }
}
