package com.mikerosoft.threadbear.kit

import java.io.File
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonObject

/**
 * Daybreak, 11 Dec 2026: a reply's video is decoded for its poster at the
 * size its file says, so a small file claiming 30000 pixels square could run
 * the app out of memory each time the thread opened. Another Mac's runner
 * may not check, so the phone does, before MediaMetadataRetriever sees it.
 */
class VideoBudgetTest {
    private val cases = (parseJson(File("../../shared/cases/video-dimensions.json").readText()) as JsonObject).arr("cases")!!.map { it as JsonObject }

    private fun fixture(name: String): ByteArray = Base64.getDecoder().decode(cases.first { it.str("name") == name }.str("input")!!)

    /** The cases the runner and the iPhone run too (shared/cases/video-dimensions.json). */
    @Test fun videosFollowTheSharedCases() {
        assertTrue(cases.size >= 50)
        for (c in cases) {
            if (c.obj("differs")?.str("android") != null) continue
            val needsPicture = c.bool("sound") != true
            assertEquals(c.bool("expect"), VideoBudget.allows(Base64.getDecoder().decode(c.str("input")!!), needsPicture), c.str("name"))
        }
    }

    /** What decodeVideo asks before it saves the file or opens a retriever. */
    @Test fun aClipClaiming30000PixelsSquareIsRefusedBeforeDecoding() {
        assertFalse(VideoBudget.allows(fixture("30000x30000, shown and coded")))
        assertFalse(VideoBudget.allows(fixture("shown at 1920x1080, coded at 30000x30000")))
        assertFalse(VideoBudget.allows(fixture("ftyp and nothing else")))
        assertTrue(VideoBudget.allows(fixture("a 3840x2160 clip, as a 4K 60fps screen recording or phone video is, moov first")))
        // What the retriever's metadata says is held to the same budget, and nothing said is refused.
        assertFalse(VideoBudget.fits(30000, 30000))
        assertFalse(VideoBudget.fits(0, 1080))
        assertTrue(VideoBudget.fits(2160, 3840))
        // A review's sound, which ReviewMedia checks before MediaPlayer has it.
        assertFalse(VideoBudget.allows(fixture("a sound file carrying a 30000x30000 picture track, read as a sound"), needsPicture = false))
        assertTrue(VideoBudget.allows(fixture("a sound file (M4A), read as a sound, with no picture track"), needsPicture = false))
    }

    /** A file of a million tiny boxes is walked without holding them. */
    @Test fun aFloodOfBoxesIsRefusedQuickly() {
        val head = byteArrayOf(0, 0, 0, 16) + "ftypisom".toByteArray() + ByteArray(4)
        val free = byteArrayOf(0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65)
        val flood = head + ByteArray(1_000_000 * 8) { free[it % 8] }
        val started = System.nanoTime()
        assertFalse(VideoBudget.allows(flood))
        // And of boxes it looks for: a moov of a million empty tracks.
        val trak = byteArrayOf(0, 0, 0, 8, 0x74, 0x72, 0x61, 0x6B)
        val size = 8 + 1_000_000 * 8
        val moov = byteArrayOf((size ushr 24).toByte(), (size ushr 16).toByte(), (size ushr 8).toByte(), size.toByte()) + "moov".toByteArray() + ByteArray(1_000_000 * 8) { trak[it % 8] }
        assertFalse(VideoBudget.allows(head + moov))
        assertTrue(System.nanoTime() - started < 5_000_000_000L)
    }
}
