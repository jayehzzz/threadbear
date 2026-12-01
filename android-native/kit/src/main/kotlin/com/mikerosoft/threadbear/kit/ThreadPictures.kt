package com.mikerosoft.threadbear.kit

import java.net.URI

/**
 * The open thread's pictures (ThreadPictures in Models.swift): what the
 * runner uploaded for the paths an agent wrote, the photos Mike sent, and
 * pictures the agent pinned.
 */
data class ThreadPictures(val images: List<MessageImage> = emptyList()) {
    /**
     * The picture for `src` in the message at `seq`. The same address in
     * another message may be a different picture by now, so that message's
     * own comes first; failing that, the latest with that address at or
     * before it, then any.
     */
    fun image(src: String, seq: Int?): MessageImage? {
        val matching = images.filter { it.src == src }
        if (seq == null) return matching.lastOrNull()
        return matching.firstOrNull { it.seq == seq } ?: matching.lastOrNull { it.seq <= seq } ?: matching.lastOrNull()
    }

    /**
     * The photos and videos Mike sent with his message at `seq`, in their order,
     * as the runner put them up (`src` picture:N and video:N, share-images.ts
     * pastedImagesInEvent). Empty when they stayed on the Mac.
     */
    fun pasted(seq: Int): List<MessageImage> =
        images.mapNotNull { image ->
            if (image.seq != seq) return@mapNotNull null
            pictureNumber(image.src)?.let { Triple(0, it, image) }
                ?: videoNumber(image.src)?.let { Triple(1, it, image) }
        }
            .sortedWith(compareBy({ it.first }, { it.second }))
            .map { it.third }
            // Each is a download and a bitmap: one message's are held to the
            // same count as its Markdown pictures (Daybreak finding 130).
            .take(MarkdownBlock.MAX_PICTURES)

    /**
     * His message's words for the bubble, with the runner's "[2 pictures]"
     * line (sync.ts toMessageDoc) taken off once every picture it counts is
     * here to show instead. While any of them is missing the line stays, so
     * a photo kept on the Mac still says it was there.
     */
    fun words(text: String, seq: Int): String {
        val match = PICTURES_LINE.find(text) ?: return text
        val count = match.groupValues[1].toIntOrNull() ?: return text
        val placed = InlinePictures.pieces(text).mapNotNull { (it as? InlinePictures.Piece.Picture)?.number }.toSet()
        val unplaced = pasted(seq).filter {
            val n = pictureNumber(it.src)
            n != null && n !in placed
        }
        if (unplaced.size < count) return text
        return text.substring(0, match.range.first)
    }

    /** Pinned pictures by the message they go under, and those with no reply yet. */
    data class Pinned(val under: Map<Int, List<MessageImage>>, val trailing: List<MessageImage>)

    /**
     * Pinned pictures by the message they go under: the turn's reply, the
     * first message from the agent on show at or after the pin, as the pin's
     * own line is folded away with the work. `trailing` have no reply yet.
     */
    fun pinned(items: List<ThreadItem>): Pinned {
        val replies = items.mapNotNull { item ->
            (item as? ThreadItem.Message)?.message?.takeIf { it.role == Role.ASSISTANT }?.seq
        }
        val under = LinkedHashMap<Int, MutableList<MessageImage>>()
        val trailing = mutableListOf<MessageImage>()
        for (image in images) {
            if (image.pinned != true) continue
            val reply = replies.firstOrNull { it >= image.seq }
            // At most MAX_PICTURES under one reply, or trailing: a runner key
            // can pin hundreds of stored pictures to one message, and each is
            // a download and a bitmap (Daybreak finding 130).
            val list = if (reply != null) under.getOrPut(reply) { mutableListOf() } else trailing
            if (list.size < MarkdownBlock.MAX_PICTURES) list += image
        }
        return Pinned(under, trailing)
    }

    companion object {
        private val PICTURES_LINE = Regex("""(?:\n\n)?\[([1-9]\d{0,2}) pictures?]$""")

        internal fun pictureNumber(src: String?): Int? {
            if (src == null || !src.startsWith("picture:")) return null
            return src.substring(8).toIntOrNull()?.takeIf { it > 0 }
        }

        internal fun videoNumber(src: String?): Int? {
            if (src == null || !src.startsWith("video:")) return null
            return src.substring(6).toIntOrNull()?.takeIf { it > 0 }
        }

        /**
         * A web address written as a picture that isn't one of the thread's
         * own: shown as a link to open, never fetched by the app. Only
         * pictures Threadbear stored (`image`, URLs into the backend's file
         * storage) load by themselves; an agent's or another Mac's address
         * could be anyone's server or one on Mike's own network, and loading
         * it would tell them he's reading (Daybreak findings 129 and 133,
         * 15 Nov 2026; SECURITY.md, "Pictures in replies"). Anything else
         * unmatched is on the Mac.
         */
        fun webLink(src: String): String? {
            val lower = src.lowercase()
            if (!lower.startsWith("https://") && !lower.startsWith("http://")) return null
            val host = runCatching { URI(src).host }.getOrNull()
            return src.takeIf { !host.isNullOrEmpty() }
        }
    }
}
