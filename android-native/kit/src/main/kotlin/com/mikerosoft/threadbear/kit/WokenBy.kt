package com.mikerosoft.threadbear.kit

import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.OffsetDateTime

/**
 * The email or message that woke a thread, as the runner hands it on
 * (`reply`, docs/protocol/hibernation.md, "The reply that woke it").
 */
data class MailReply(
    val id: String, val from: String, val app: String? = null, val subject: String? = null,
    val text: String? = null, val at: String? = null, val url: String? = null,
) {
    /** When it was sent, when the runner's ISO time reads. */
    val sentAt: Instant? get() = at?.let { runCatching { OffsetDateTime.parse(it).toInstant() }.getOrNull() }

    companion object {
        fun read(o: JsonObject) = MailReply(
            o.needStr("id"), o.needStr("from"), o.str("app"), o.str("subject"), o.str("text"), o.str("at"), o.str("url"),
        )
    }
}

/**
 * That message as the Mac draws it (desktop/core's person_wait.rs, WokenBy).
 * A stranger wrote it: its words are only ever plain text, and its link is
 * one of two kinds or none. The apps' copies run the same cases
 * (shared/cases/woken-by.json).
 */
data class WokenBy(
    val from: String,
    /** Up to two letters for the face, and its colour in degrees: the same person keeps the same one. */
    val initials: String,
    val hue: Int,
    val subject: String?,
    val text: String?,
    val app: String?,
    val link: Link?,
) {
    /** [label]: "Open in Slack", "Open the email". */
    data class Link(val url: String, val label: String)

    /** Its words, the subject first; one line saying so when there are none. */
    val words: List<String> get() = listOfNotNull(subject, text).ifEmpty { listOf(NO_WORDS) }

    companion object {
        /** For a message that's only a picture, a file or a link. */
        const val NO_WORDS = "No words in this one, only a file, picture or link."

        fun of(reply: MailReply?): WokenBy? {
            val from = oneLine(reply?.from, 60)
            if (reply == null || from.isEmpty()) return null
            val app = oneLine(reply.app, 24)
            val url = reply.url
            return WokenBy(
                from, initials(from),
                hue = (from.encodeToByteArray().fold(7u) { h, b -> h * 31u + b.toUByte() } % 360u).toInt(),
                subject = oneLine(reply.subject, 200).ifEmpty { null },
                text = reply.text?.let { trimmed(capped(shown(it), TEXT_CHARS)) }?.ifEmpty { null },
                app = app.ifEmpty { null },
                // Only one the gate would open: a tap on it is never refused.
                link = if (url == null || LinkPolicy.kind(url) == LinkPolicy.Kind.Refuse) null else linkHost(url)?.let { Link(url, label(app, it)) },
            )
        }

        // Unicode's spaces too (a no-break one), as the other apps' trims take.
        private val space = Regex("""[\s\u0085\p{Z}]+""")
        private val ends = Regex("""^[\s\u0085\p{Z}]+|[\s\u0085\p{Z}]+$""")
        private fun trimmed(s: String): String = ends.replace(s, "")

        /** The runner sends about 2,000 of a message; more than this isn't drawn. */
        private const val TEXT_CHARS = 4000

        /**
         * Without what hides or reorders the words around it (controls, bidi
         * overrides, zero-width characters). The joiners stay: some emoji
         * and scripts need them.
         */
        private fun shown(s: String): String = buildString {
            for (c in s.codePoints().toArray()) {
                val one = String(Character.toChars(c))
                if (one in KEPT || !LinkPolicy.hidesText(one)) append(one)
            }
        }
        private val KEPT = setOf("\n", "\t", "\u200c", "\u200d")

        private fun capped(s: String, max: Int): String =
            if (s.codePointCount(0, s.length) <= max) s else s.substring(0, s.offsetByCodePoints(0, max))

        /** One line, trimmed and capped. */
        private fun oneLine(s: String?, max: Int): String {
            val words = trimmed(shown(s.orEmpty().replace(space, " ")))
            val cut = capped(words, max)
            return if (cut.length == words.length) words else cut.trimEnd() + "…"
        }

        private fun initials(from: String): String {
            val letters = from.split(" ").mapNotNull { w -> w.codePoints().toArray().firstOrNull(Character::isLetterOrDigit)?.let { String(Character.toChars(it)) } }
            val picked = if (letters.size > 1) listOf(letters.first(), letters.last()) else letters
            return picked.joinToString("").uppercase().ifEmpty { "?" }
        }

        private const val SLACK_APP = "slack:"
        private val plain = Regex("""^https://([a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::([0-9]{1,5}))?(?:[/?#]|$)""", RegexOption.IGNORE_CASE)

        /**
         * Where the link goes: an https:// one to a plain host (no name or
         * password before it, which can pass for one), or a slack:// one.
         * Null for the rest.
         */
        private fun linkHost(url: String): String? {
            if (url.length > 2048 || !url.all { it in '!'..'~' } || '\\' in url) return null
            // One that asks first is opened only up to its own cap.
            if (url.startsWith("slack://", ignoreCase = true)) return if (url.length <= LinkPolicy.MAX_ASK_LINK) SLACK_APP else null
            val (host, port) = plain.find(url)?.destructured ?: return null
            return if (port.isEmpty() || port.toInt() in 1..65535) host.lowercase() else null
        }

        private val own = mapOf(
            "" to listOf("mail.google.com", "outlook.live.com", "outlook.cloud.microsoft", "outlook.office.com", "outlook.office365.com", "mail.yahoo.com", "app.fastmail.com", "www.icloud.com"),
            "slack" to listOf("slack.com"),
            "messenger" to listOf("messenger.com", "facebook.com"),
            "whatsapp" to listOf("whatsapp.com", "wa.me"),
            "instagram" to listOf("instagram.com"),
            "telegram" to listOf("telegram.org", "t.me"),
            "discord" to listOf("discord.com"),
        )

        /** The site's name when it isn't that app's own, so the words never say one place and open another. */
        private fun label(app: String, host: String): String = when {
            host == SLACK_APP -> "Open in Slack"
            own[app.lowercase()].orEmpty().none { host == it || host.endsWith(".$it") } -> "Open on $host"
            app.isEmpty() -> "Open the email"
            else -> "Open in $app"
        }
    }
}
