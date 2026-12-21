package com.mikerosoft.threadbear.kit

/**
 * Whether a reply's MP4 or QuickTime video, or a review's clip or sound, is a
 * size and kind the phone may decode, read from its boxes before
 * MediaMetadataRetriever or MediaPlayer sees it, whose decoders size frames by
 * what the file says before anything is scaled, and a small file can say
 * 30000 pixels square (Daybreak, 11 Dec 2026). Every track's shown size
 * (tkhd) and every picture track's coded size (each stsd sample entry) has to
 * be within the budget, every picture track's codec one whose decoders have
 * limits of their own (H.264, HEVC, Dolby Vision, AV1; never Photo-PNG,
 * Photo-JPEG or ProRes, which decode whatever their frames say), the boxes
 * have to add up, with the picture tracks' coded pixels together within the budget, one moov and no compressed or reference movie, and a video needs a
 * shown picture track. The same rule as the runner's
 * runner/src/video-budget.ts and the iPhone's VideoBudget.swift
 * (shared/cases/video-dimensions.json), here for what another Mac uploads.
 */
object VideoBudget {
    const val MAX_SIDE = 8192
    const val MAX_PIXELS = 8192L * 4320
    /** No real file has more; a crafted one could have millions to hold. Each box below a track comes once, and the file has one moov. */
    private const val MAX_TRACKS = 64
    private const val MAX_ENTRIES = 16

    private val CODECS = fourccs("avc1", "avc3", "hvc1", "hev1", "dvh1", "dvhe", "dva1", "dvav", "av01")

    /** Picture codecs a decoder would take: a track with one is a picture track whatever its handler says (Android's extractor goes by the codec), and any not in CODECS is refused. */
    private val PICTURE_FORMATS = CODECS + fourccs(
        "avc2", "avc4", "hvc2", "hev2", "dav1", "vp08", "vp09", "vvc1", "vvi1", "apv1", "mp4v", "encv", "resv", "s263", "h263", "H263",
        "jpeg", "mjpa", "mjpb", "mjp2", "png ", "tiff", "gif ", "bmp ", "rle ", "rpza", "cvid", "smc ", "8BPS", "SVQ1", "SVQ3", "dvc ", "dvcp",
        "apcn", "apch", "apcs", "apco", "ap4h", "ap4x", "raw ", "2vuy", "yuv2", "v210",
    )

    /** Picture tracks' handlers: video, which is shown and has to have a shown size, and HEIF's pictures and auxiliary video (depth, alpha), which aren't shown, so their tkhd may be 0 x 0 (an iPhone's Cinematic clips). */
    private val SHOWN_HANDLER = fourcc("vide")
    private val HIDDEN_HANDLERS = fourccs("pict", "auxv")

    fun fits(width: Int, height: Int): Boolean =
        width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE && width.toLong() * height <= MAX_PIXELS

    /** `needsPicture = false` for a sound file (an M4A), which may have no picture track but mustn't carry one this would refuse. */
    fun allows(data: ByteArray, needsPicture: Boolean = true): Boolean = try {
        val shown = shownPictureTracks(data)
        shown != null && (shown > 0 || !needsPicture)
    } catch (_: IndexOutOfBoundsException) {
        false
    }

    private class Box(val start: Int, val end: Int, val format: Long = 0)

    private enum class TrackKind { SHOWN, PICTURE, OTHER, BAD }

    private fun shownPictureTracks(b: ByteArray): Int? {
        val moov = boxes(b, 0, b.size, fourcc("moov"), 1)?.firstOrNull() ?: return null
        val traks = boxes(b, moov.start, moov.end, fourcc("trak"), MAX_TRACKS) ?: return null
        if (boxes(b, moov.start, moov.end, fourcc("cmov"), 0) == null || boxes(b, moov.start, moov.end, fourcc("rmra"), 0) == null) return null
        var shown = 0
        // The picture tracks' coded pixels together, as a player can decode them all at once.
        val spent = LongArray(1)
        for (trak in traks) {
            val kind = trackKind(b, trak, spent)
            if (spent[0] > MAX_PIXELS) return null
            when (kind) {
                TrackKind.BAD -> return null
                TrackKind.SHOWN -> shown++
                TrackKind.PICTURE, TrackKind.OTHER -> {}
            }
        }
        return shown
    }

    /** The one box of a type in another, or none, in a list; null if there's more than one or the boxes don't add up. */
    private fun only(b: ByteArray, parent: Box?, type: String): List<Box>? =
        if (parent == null) emptyList() else boxes(b, parent.start, parent.end, fourcc(type), 1)

    private fun trackKind(b: ByteArray, trak: Box, spent: LongArray): TrackKind {
        val tkhd = (only(b, trak, "tkhd") ?: return TrackKind.BAD).firstOrNull()
        val mdia = (only(b, trak, "mdia") ?: return TrackKind.BAD).firstOrNull()
        // As shown: 16.16 fixed point, rounded up. Any track's: one that isn't a picture has 0 x 0 or a size within the budget too (a text track can have a width and no height).
        var shownSize = false
        if (tkhd != null) {
            if (tkhd.start + 84 > tkhd.end) return TrackKind.BAD
            // Version 1 has 8-byte times, which moves the rest along 12; there's no other.
            val version = b[tkhd.start].toInt() and 0xFF
            if (version > 1) return TrackKind.BAD
            val shift = if (version == 1) 12 else 0
            if (tkhd.start + 84 + shift > tkhd.end) return TrackKind.BAD
            val w = (u32(b, tkhd.start + 76 + shift) + 0xFFFF) shr 16
            val h = (u32(b, tkhd.start + 80 + shift) + 0xFFFF) shr 16
            if (w > MAX_SIDE || h > MAX_SIDE || w * h > MAX_PIXELS) return TrackKind.BAD
            shownSize = w > 0 && h > 0
        }
        val hdlr = (only(b, mdia, "hdlr") ?: return TrackKind.BAD).firstOrNull()
        val minf = (only(b, mdia, "minf") ?: return TrackKind.BAD).firstOrNull()
        val stbl = (only(b, minf, "stbl") ?: return TrackKind.BAD).firstOrNull()
        val stsd = (only(b, stbl, "stsd") ?: return TrackKind.BAD).firstOrNull()
        if (hdlr != null && hdlr.start + 12 > hdlr.end) return TrackKind.BAD
        val handler = if (hdlr != null) u32(b, hdlr.start + 8) else 0L
        val entries = if (stsd != null) sampleEntries(b, stsd) ?: return TrackKind.BAD else emptyList()
        if (entries.any { it.format in PICTURE_FORMATS && it.format !in CODECS }) return TrackKind.BAD
        val shown = handler == SHOWN_HANDLER
        val hidden = handler in HIDDEN_HANDLERS
        if (!shown && !hidden && entries.none { it.format in PICTURE_FORMATS }) return TrackKind.OTHER
        // A picture track: a shown size unless it's one that isn't shown, and entries, each in a codec allowed, with a coded size within the budget.
        if (entries.isEmpty() || (!hidden && !shownSize)) return TrackKind.BAD
        var coded = 0L
        for (entry in entries) {
            // As coded: a visual sample entry's width and height, after 8 bytes of SampleEntry and 16 of VisualSampleEntry.
            if (entry.format !in CODECS || entry.start + 28 > entry.end) return TrackKind.BAD
            val w = u16(b, entry.start + 24)
            val h = u16(b, entry.start + 26)
            if (!fits(w, h)) return TrackKind.BAD
            coded = maxOf(coded, w.toLong() * h)
        }
        spent[0] += coded
        return if (shown) TrackKind.SHOWN else TrackKind.PICTURE
    }

    /** An stsd's version and flags, a count, then exactly that many boxes filling it. An empty one is fine (a chapter track's). */
    private fun sampleEntries(b: ByteArray, stsd: Box): List<Box>? {
        if (stsd.start + 8 > stsd.end) return null
        val count = u32(b, stsd.start + 4)
        if (count > MAX_ENTRIES) return null
        val out = mutableListOf<Box>()
        var at = stsd.start + 8
        while (at + 8 <= stsd.end) {
            val box = boxAt(b, at, stsd.end) ?: return null
            if (out.size.toLong() == count) return null
            out += Box(box.start, box.end, u32(b, at + 4))
            at = box.end
        }
        return if (out.size.toLong() == count) out else null
    }

    /** The boxes of one type between two offsets, or null if there are more than `limit` or any box there runs past the end or is shorter than its own header. Only the ones asked for are kept, and never more than the limit. Under 8 bytes left over is let go. */
    private fun boxes(b: ByteArray, from: Int, to: Int, type: Long, limit: Int): List<Box>? {
        val out = mutableListOf<Box>()
        var at = from
        while (at + 8 <= to) {
            val box = boxAt(b, at, to) ?: return null
            if (u32(b, at + 4) == type) {
                if (out.size == limit) return null
                out += box
            }
            at = box.end
        }
        return out
    }

    /** The contents of the box at `at`, or null if it doesn't fit before `to`. A size of 1 is a 64-bit one after the type; 0 runs to the end. */
    private fun boxAt(b: ByteArray, at: Int, to: Int): Box? {
        var size = u32(b, at)
        var header = 8
        if (size == 1L) {
            if (at + 16 > to) return null
            if (u32(b, at + 8) != 0L) return null
            size = u32(b, at + 12)
            header = 16
        } else if (size == 0L) {
            size = (to - at).toLong()
        }
        if (size < header || at + size > to) return null
        return Box(at + header, at + size.toInt())
    }

    private fun u32(b: ByteArray, at: Int): Long =
        ((b[at].toLong() and 0xFF) shl 24) or ((b[at + 1].toLong() and 0xFF) shl 16) or ((b[at + 2].toLong() and 0xFF) shl 8) or (b[at + 3].toLong() and 0xFF)

    private fun u16(b: ByteArray, at: Int): Int = ((b[at].toInt() and 0xFF) shl 8) or (b[at + 1].toInt() and 0xFF)

    private fun fourcc(s: String): Long = s.fold(0L) { acc, c -> (acc shl 8) or (c.code.toLong() and 0xFF) }

    private fun fourccs(vararg list: String): Set<Long> = list.map(::fourcc).toSet()
}
