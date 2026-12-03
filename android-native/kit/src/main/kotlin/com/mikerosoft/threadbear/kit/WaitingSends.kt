package com.mikerosoft.threadbear.kit

import java.time.Instant

/** Messages sent from the phone that the runner hasn't applied yet (WaitingSends.swift). */
object WaitingSends {
    /**
     * The ones to show under the transcript, oldest first. A taken one stays
     * until its message is in the transcript, then drops out.
     */
    fun shown(waiting: List<WaitingSend>, messages: List<PhoneMessage>): List<WaitingSend> {
        val arrived = messages.filter { it.role == Role.USER && it.origin == "phone" }.toMutableList()
        return waiting.sortedBy { it.createdAt }.filter { send ->
            if (send.state != CommandState.TAKEN) return@filter true
            val sentAt = Instant.ofEpochMilli(send.createdAt.toLong()).minusSeconds(5)
            val words = mirrored(send)
            val i = arrived.indexOfFirst { it.at >= sentAt && landed(send, words, it.text) }
            if (i < 0) return@filter true
            arrived.removeAt(i)
            false
        }
    }

    /**
     * Whether `text` is the transcript's copy of `send`. Its videos are the
     * runner's: each `[Video N]` (or the "[1 video]" line) becomes the saved
     * file's backticked path there (media.ts placeVideoPaths), so a video
     * send is matched on its words around them and one path a video
     * (WaitingSends.swift's landed, R10).
     */
    internal fun landed(send: WaitingSend, words: String, text: String): Boolean {
        val videos = send.videos ?: 0
        if (videos <= 0) return text == words
        // Paths his own words already had (a file named in the message) aren't videos.
        fun paths(s: String) = VIDEO_PATH.findAll(s).count()
        return paths(text) == paths(words) + videos && wordsAround(text) == wordsAround(words)
    }

    private val VIDEO_PATH = Regex("""`[^`\n]*\.(?:mp4|mov)`""")
    private val VIDEO_MARK = Regex("""\[Video \d{1,3}\]|\[\d+ videos?\]""")

    private fun wordsAround(text: String): String =
        text.replace(VIDEO_PATH, " ").replace(VIDEO_MARK, " ").split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")

    /** The send's words as the transcript will have them. */
    fun mirrored(send: WaitingSend): String {
        val notes = mutableListOf<String>()
        val photoCount = InlinePictures.unplaced(send.text, send.photos)
        if (photoCount > 0) notes += if (photoCount == 1) "[1 picture]" else "[$photoCount pictures]"
        val videoCount = InlinePictures.unplacedVideos(send.text, send.videos ?: 0)
        if (videoCount > 0) notes += if (videoCount == 1) "[1 video]" else "[$videoCount videos]"
        if (notes.isEmpty()) return send.text
        val note = notes.joinToString(" ")
        return if (send.text.isEmpty()) note else "${send.text}\n\n$note"
    }

    fun note(send: WaitingSend, offlineRunner: String?): String =
        if (send.state == CommandState.PENDING && offlineRunner != null) "$offlineRunner is offline, sends when it's back" else "Sending…"

    fun offlineRunner(runnerId: String, runners: List<PhoneRunner>, now: Instant): String? {
        val runner = runners.firstOrNull { it.runnerId == runnerId } ?: return null
        return if (runner.isOnline(now)) null else runner.name
    }
}
