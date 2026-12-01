package com.mikerosoft.threadbear.kit

import java.io.File
import java.io.IOException
import java.io.RandomAccessFile

/**
 * Planning, chunk slicing and formatting for videos uploaded from the phone
 * (docs/protocol/threads.md, "Videos from the phone", backend API 114;
 * VideoPrep.swift on the iPhone).
 */
object VideoPrep {
    /** Largest single POST accepted by `/phone/upload` (convex/phone.ts PHONE_UPLOADS.maxBytes). */
    const val MAX_SINGLE_BYTES = 10 * 1024 * 1024
    /** Size of each chunk when a compressed video still exceeds [MAX_SINGLE_BYTES]. */
    const val CHUNK_BYTES = 9 * 1024 * 1024
    /** Maximum chunks per video (convex/phone.ts MAX_VIDEO_CHUNKS). */
    const val MAX_CHUNKS = 12
    /** Maximum compressed size of a single video: 12 x 9 MB = 108 MB. */
    const val MAX_VIDEO_BYTES = MAX_CHUNKS * CHUNK_BYTES
    /** Maximum total video chunks across all videos in one message (convex/phone.ts MAX_VIDEO_CHUNKS_PER_COMMAND). */
    const val MAX_CHUNKS_PER_MESSAGE = 24
    /** Longest clip where a second pass at MEDIUM quality is tried if the initial pass exceeded 10 MB. */
    const val RETRY_SINGLE_PASS_MAX_SECONDS = 90.0

    /** Export quality tiers matching the iPhone's 720p / 540p / medium presets. */
    enum class QualityTier(val shortSide: Int, val videoBitrate: Int) {
        HD720(720, 2_500_000),
        SD540(540, 1_400_000),
        MEDIUM(480, 900_000),
    }

    /** Short clips stay crisp at 720p; medium clips target 540p; longer clips start at medium quality. */
    fun initialTier(durationSeconds: Double): QualityTier {
        if (!durationSeconds.isFinite() || durationSeconds <= 0.0) return QualityTier.HD720
        if (durationSeconds <= 20.0) return QualityTier.HD720
        if (durationSeconds <= 60.0) return QualityTier.SD540
        return QualityTier.MEDIUM
    }

    /**
     * Whether a clip that exported above 10 MB at a higher tier should try one
     * pass at [QualityTier.MEDIUM] to fit in a single upload before chunking.
     */
    fun shouldRetryAtMedium(tier: QualityTier, exportedBytes: Long, durationSeconds: Double): Boolean =
        tier != QualityTier.MEDIUM &&
            exportedBytes > MAX_SINGLE_BYTES &&
            durationSeconds.isFinite() &&
            durationSeconds > 0.0 &&
            durationSeconds <= RETRY_SINGLE_PASS_MAX_SECONDS

    /**
     * Byte ranges `[start, endExclusive)` for uploading a prepared video file:
     * 1 range covering the whole file if `byteCount <= singleCap`, else slices
     * of `chunkSize`. Returns null for empty files or files exceeding `maxChunks`.
     */
    fun chunkRanges(
        byteCount: Long,
        singleCap: Long = MAX_SINGLE_BYTES.toLong(),
        chunkSize: Long = CHUNK_BYTES.toLong(),
        maxChunks: Int = MAX_CHUNKS,
    ): List<LongRange>? {
        if (byteCount <= 0L || chunkSize <= 0L || maxChunks <= 0) return null
        if (byteCount <= singleCap) return listOf(0L until byteCount)
        val ranges = mutableListOf<LongRange>()
        var offset = 0L
        while (offset < byteCount) {
            val end = minOf(offset + chunkSize, byteCount)
            ranges += offset until end
            if (ranges.size > maxChunks) return null
            offset = end
        }
        return ranges
    }

    /** Reads one inclusive [range] slice of [file] from disk without loading the whole file. */
    fun readChunk(file: File, range: LongRange): ByteArray {
        val length = (range.last - range.first + 1L)
        if (length <= 0L || length > Int.MAX_VALUE) throw IOException("Invalid video chunk range.")
        val buf = ByteArray(length.toInt())
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(range.first)
            raf.readFully(buf)
        }
        return buf
    }

    /** Duration badge for the composer tile ("0:24", "1:05", "1:01:01"). */
    fun formatDuration(seconds: Double): String {
        if (!seconds.isFinite() || seconds < 0.0) return "0:00"
        val total = Math.round(seconds).toInt()
        val h = total / 3600
        val m = (total % 3600) / 60
        val s = total % 60
        return if (h > 0) "%d:%02d:%02d".format(h, m, s) else "%d:%02d".format(m, s)
    }

    private val UNSAFE_NAME = Regex("""[^a-zA-Z0-9._ -]+""")

    /** Cleans a source filename to a safe `.mp4` display name for the Mac. */
    fun cleanName(raw: String?): String? {
        if (raw == null) return null
        val last = raw.split('/', '\\').lastOrNull().orEmpty()
        val dot = last.lastIndexOf('.')
        val stem = if (dot > 0) last.substring(0, dot) else last
        val cleaned = UNSAFE_NAME.replace(stem, "_").trim()
        if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") return null
        return cleaned.take(80) + ".mp4"
    }
}
