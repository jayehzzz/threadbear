package com.mikerosoft.threadbear.kit

import java.io.File
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

@OptIn(ExperimentalCoroutinesApi::class)
class VideoUploadTest {
    private fun TestScope.uploads() = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
    @Test
    fun qualityTierAndRetryPolicy() {
        assertEquals(VideoPrep.QualityTier.HD720, VideoPrep.initialTier(8.0))
        assertEquals(VideoPrep.QualityTier.HD720, VideoPrep.initialTier(20.0))
        assertEquals(VideoPrep.QualityTier.SD540, VideoPrep.initialTier(35.0))
        assertEquals(VideoPrep.QualityTier.MEDIUM, VideoPrep.initialTier(95.0))

        assertTrue(VideoPrep.shouldRetryAtMedium(VideoPrep.QualityTier.HD720, 12L * 1024 * 1024, 20.0))
        assertTrue(VideoPrep.shouldRetryAtMedium(VideoPrep.QualityTier.SD540, 11L * 1024 * 1024, 60.0))
        assertTrue(!VideoPrep.shouldRetryAtMedium(VideoPrep.QualityTier.HD720, 9L * 1024 * 1024, 20.0))
        assertTrue(!VideoPrep.shouldRetryAtMedium(VideoPrep.QualityTier.MEDIUM, 25L * 1024 * 1024, 50.0))
        assertTrue(!VideoPrep.shouldRetryAtMedium(VideoPrep.QualityTier.SD540, 15L * 1024 * 1024, 120.0))
    }

    @Test
    fun chunkRangesHandlesSingleMultiAndCap() {
        assertNull(VideoPrep.chunkRanges(0))
        assertEquals(listOf(0L until 5L * 1024 * 1024), VideoPrep.chunkRanges(5L * 1024 * 1024))
        assertEquals(listOf(0L until VideoPrep.MAX_SINGLE_BYTES.toLong()), VideoPrep.chunkRanges(VideoPrep.MAX_SINGLE_BYTES.toLong()))

        val twenty = 20L * 1024 * 1024
        assertEquals(
            listOf(
                0L until 9L * 1024 * 1024,
                9L * 1024 * 1024 until 18L * 1024 * 1024,
                18L * 1024 * 1024 until twenty,
            ),
            VideoPrep.chunkRanges(twenty),
        )

        assertEquals(VideoPrep.MAX_CHUNKS, VideoPrep.chunkRanges(VideoPrep.MAX_VIDEO_BYTES.toLong())?.size)
        assertNull(VideoPrep.chunkRanges(VideoPrep.MAX_VIDEO_BYTES.toLong() + 1L))
    }

    @Test
    fun readChunkSlicesFromDisk() {
        val dir = Files.createTempDirectory("tb-video-kit").toFile()
        try {
            val file = File(dir, "clip.mp4")
            val full = ByteArray(250) { (it % 251).toByte() }
            file.writeBytes(full)
            val ranges = VideoPrep.chunkRanges(full.size.toLong(), singleCap = 100, chunkSize = 100, maxChunks = 4)!!
            assertEquals(3, ranges.size)
            val stitched = ranges.fold(ByteArray(0)) { acc, r -> acc + VideoPrep.readChunk(file, r) }
            assertTrue(full.contentEquals(stitched))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun formatDurationAndCleanName() {
        assertEquals("0:00", VideoPrep.formatDuration(0.0))
        assertEquals("0:24", VideoPrep.formatDuration(24.4))
        assertEquals("1:05", VideoPrep.formatDuration(65.0))
        assertEquals("1:01:01", VideoPrep.formatDuration(3661.0))
        assertEquals("IMG_1234.mp4", VideoPrep.cleanName("/tmp/dir/IMG_1234.MOV"))
        assertEquals("my clip _final_.mp4", VideoPrep.cleanName("my clip (final).m4v"))
        assertNull(VideoPrep.cleanName(".."))
    }

    @Test
    fun multiChunkUploadKeepsWhenKeptAndDiscardsAllWhenDropped() = runTest {
        val discarded = mutableListOf<String>()
        val scope = uploads()
        val upload = VideoUpload(
            scope,
            chunkCount = 3,
            uploadChunk = { i, p -> p(0.5f); "chunk-$i" },
            discard = { discarded += it },
        )
        assertEquals(listOf("chunk-0", "chunk-1", "chunk-2"), upload.storageIds())
        assertEquals(PhotoUpload.State.UP, upload.state.value)
        assertEquals(1f, upload.progress.value)
        upload.keep()
        upload.drop()
        advanceUntilIdle()
        assertTrue(discarded.isEmpty())

        val dropped = VideoUpload(
            scope,
            chunkCount = 3,
            uploadChunk = { i, _ -> "drop-$i" },
            discard = { discarded += it },
        )
        dropped.storageIds()
        dropped.drop()
        advanceUntilIdle()
        assertEquals(setOf("drop-0", "drop-1", "drop-2"), discarded.toSet())
    }

    @Test
    fun failingMidChunkDiscardsAlreadyUploadedChunks() = runTest {
        val discarded = mutableListOf<String>()
        val upload = VideoUpload(
            uploads(),
            chunkCount = 3,
            uploadChunk = { i, _ ->
                if (i == 2) throw TransportError.Server("lost signal")
                "partial-$i"
            },
            discard = { discarded += it },
        )
        assertFailsWith<TransportError.Server> { upload.storageIds() }
        assertEquals(PhotoUpload.State.FAILED, upload.state.value)
        assertEquals(setOf("partial-0", "partial-1"), discarded.toSet())
    }

    @Test
    fun cancellingMidChunkStillDiscardsCompletedChunks() = runTest {
        val discarded = mutableListOf<String>()
        val chunk1Done = kotlinx.coroutines.CompletableDeferred<Unit>()
        val blockChunk2 = kotlinx.coroutines.CompletableDeferred<Unit>()
        val upload = VideoUpload(
            uploads(),
            chunkCount = 3,
            uploadChunk = { i, _ ->
                if (i == 0) "c-0".also { chunk1Done.complete(Unit) }
                else {
                    blockChunk2.await()
                    "c-$i"
                }
            },
            discard = {
                kotlinx.coroutines.yield()
                discarded += it
            },
        )
        chunk1Done.await()
        upload.drop()
        advanceUntilIdle()
        assertEquals(listOf("c-0"), discarded)
    }

    @Test
    fun inlinePicturesAndWaitingSendsAndThreadPicturesHandleVideos() {
        val m = InlinePictures.MARK_STRING
        val sent = InlinePictures.sentText("First $m then $m and $m", listOf(InlinePictures.MediaKind.PHOTO, InlinePictures.MediaKind.VIDEO, InlinePictures.MediaKind.PHOTO))
        assertEquals("First [Picture 1] then [Video 1] and [Picture 2]", sent)
        assertEquals("", InlinePictures.sentText(" $m $m ", listOf(InlinePictures.MediaKind.PHOTO, InlinePictures.MediaKind.VIDEO)))
        assertEquals(
            listOf(
                InlinePictures.Piece.Words("First "),
                InlinePictures.Piece.Picture(1),
                InlinePictures.Piece.Words(" then "),
                InlinePictures.Piece.Video(1),
                InlinePictures.Piece.Words(" and "),
                InlinePictures.Piece.Picture(2),
            ),
            InlinePictures.pieces(sent),
        )
        assertEquals(1, InlinePictures.unplacedVideos("Look at [Video 1]", 2))

        val waiting = WaitingSend("c1", CommandState.PENDING, "Check this", photos = 1, videos = 2, createdAt = 1000.0)
        assertEquals("Check this\n\n[1 picture] [2 videos]", WaitingSends.mirrored(waiting))

        val pics = ThreadPictures(listOf(
            MessageImage(seq = 5, src = "video:1", url = "https://store/v1", mediaType = "video/mp4"),
            MessageImage(seq = 5, src = "picture:1", url = "https://store/p1", mediaType = "image/jpeg"),
        ))
        assertEquals(listOf("https://store/p1", "https://store/v1"), pics.pasted(5).map { it.url })

        // A mirrored video must not hide the missing-picture notice when the photo itself hasn't arrived yet.
        val videoOnly = ThreadPictures(listOf(
            MessageImage(seq = 5, src = "video:1", url = "https://store/v1", mediaType = "video/mp4"),
        ))
        assertEquals("hi\n\n[1 picture]", videoOnly.words("hi\n\n[1 picture]", 5))
        assertEquals("hi", pics.words("hi\n\n[1 picture]", 5))
    }

    @Test
    fun backendSerializesVideosOnSendAndCreate() = runTest {
        val calls = mutableListOf<Pair<String, Map<String, JsonElement>>>()
        val transport = object : ConvexTransport {
            override fun subscribe(name: String, args: Map<String, JsonElement>) = kotlinx.coroutines.flow.emptyFlow<String>()
            override suspend fun query(name: String, args: Map<String, JsonElement>) = "null"
            override suspend fun mutation(name: String, args: Map<String, JsonElement>): String {
                calls += name to args
                return if (name == "phone:imageUploadUrl") "\"https://upload.example/u\"" else "\"cmd-1\""
            }
            override suspend fun action(name: String, args: Map<String, JsonElement>) = "null"
            override val connected = kotlinx.coroutines.flow.MutableStateFlow(true)
        }
        val backend = PhoneBackend(transport, "tok")
        var sentType = ""
        val id = backend.uploadBytes(byteArrayOf(1, 2, 3), "video/mp4", MediaPost { _, _, type, _ ->
            sentType = type
            """{"storageId":"st-1"}"""
        })
        assertEquals("st-1", id)
        assertEquals("video/mp4", sentType)

        val video = PhoneVideoUpload(chunks = listOf("st-1", "st-2"), name = "demo.mp4")
        backend.send("th-1", "hi", videos = listOf(video))
        backend.create("hi", null, null, emptyList(), NewThreadSettings(), videos = listOf(video))

        val sendCall = calls.first { it.first == "phone:send" }.second
        val videosArr = sendCall["videos"] as JsonArray
        val first = videosArr[0] as JsonObject
        assertEquals(JsonPrimitive("demo.mp4"), first["name"])
        assertEquals(JsonArray(listOf(JsonPrimitive("st-1"), JsonPrimitive("st-2"))), first["chunks"])

        val createCall = calls.first { it.first == "phone:create" }.second
        assertTrue(createCall["videos"] is JsonArray)
    }
}
