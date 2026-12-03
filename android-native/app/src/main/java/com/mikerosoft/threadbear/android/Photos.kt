package com.mikerosoft.threadbear.android

import android.content.Context
import android.content.res.AssetFileDescriptor
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.ImageDecoder
import android.net.Uri
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.OutputTransformation
import androidx.compose.foundation.text.input.TextFieldBuffer
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import com.mikerosoft.threadbear.kit.BackendApi
import com.mikerosoft.threadbear.kit.InlinePictures
import com.mikerosoft.threadbear.kit.PhoneVideoUpload
import com.mikerosoft.threadbear.kit.PhotoPrep
import com.mikerosoft.threadbear.kit.PhotoUpload
import com.mikerosoft.threadbear.kit.TransportError
import com.mikerosoft.threadbear.kit.VideoPrep
import com.mikerosoft.threadbear.kit.VideoUpload
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Uploads outlive the screen that started them (a photo or video taken out
 * after its screen's gone still has its copy taken back), so they run here
 * rather than in a composable's scope.
 */
private val photoScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

/**
 * A photo or video waiting in a composer, already prepared off the main thread
 * (`PhotoDecoding` or `VideoExporter`). Its upload starts right away and goes
 * back if dropped before it's sent; retrying a failed send reuses completed
 * uploads rather than leaving duplicates in Convex.
 */
@Stable
class PickedPhoto private constructor(val payload: Payload, val thumbnail: ImageBitmap) {
    sealed class Payload {
        class Photo(val jpeg: ByteArray) : Payload()
        class Video(val file: File, val name: String?, val durationSeconds: Double, val byteCount: Long) : Payload()
    }

    constructor(jpeg: ByteArray, thumbnail: ImageBitmap) : this(Payload.Photo(jpeg), thumbnail)
    constructor(video: PreparedVideo) : this(Payload.Video(video.file, video.name, video.durationSeconds, video.byteCount), video.thumbnail)

    val id: String = UUID.randomUUID().toString()
    val isVideo: Boolean get() = payload is Payload.Video
    val mediaKind: InlinePictures.MediaKind get() = if (isVideo) InlinePictures.MediaKind.VIDEO else InlinePictures.MediaKind.PHOTO
    val durationSeconds: Double? get() = (payload as? Payload.Video)?.durationSeconds

    var upload: PhotoUpload? = null
        private set
    var videoUpload: VideoUpload? = null
        private set
    var uploadConnection: Int = -1
    var uploadPairingEpoch: Int = -1

    /** The upload's state and progress, as Compose state for the tile and Send. */
    var state by mutableStateOf(PhotoUpload.State.GOING)
        private set
    var progress by mutableFloatStateOf(0f)
        private set
    var chunksDone by mutableStateOf<Pair<Int, Int>?>(null)
        private set
    private var watching: Job? = null
    private var reconnectWatching: Job? = null
    private var autoReconnectAttempts = 0
    private var kept = false

    val isUp get() = state == PhotoUpload.State.UP

    fun resetReconnectAttempts() {
        autoReconnectAttempts = 0
    }

    /**
     * Watches for a connection rebuild while this attachment is still uploading
     * (so a stalled pre-upload restarts automatically and re-enables Send/Start),
     * or drops the upload if the pairing changes.
     */
    fun watchReconnect(model: AppModel, epoch: Int, startedConnection: Int) {
        reconnectWatching?.cancel()
        reconnectWatching = photoScope.launch {
            model.connection.first { it != startedConnection || model.currentPairingEpoch != epoch }
            if (kept) return@launch
            if (model.currentPairingEpoch != epoch) {
                upload?.drop()
                videoUpload?.drop()
                uploadConnection = -1
                uploadPairingEpoch = -1
                if (isVideo) attachVideo(null) else attach(null)
                return@launch
            }
            if (state == PhotoUpload.State.UP) return@launch
            if (autoReconnectAttempts >= 3) {
                // Stop waiting on the superseded client and surface the retry tile
                // so Send/Start aren't left permanently disabled in GOING.
                watching?.cancel()
                watching = null
                upload?.drop()
                videoUpload?.drop()
                upload = null
                videoUpload = null
                uploadConnection = -1
                uploadPairingEpoch = -1
                progress = 0f
                chunksDone = null
                state = PhotoUpload.State.FAILED
                return@launch
            }
            autoReconnectAttempts += 1
            model.startUpload(this@PickedPhoto, expectedEpoch = epoch)
        }
    }

    fun attach(next: PhotoUpload?) {
        watching?.cancel()
        if (next == null) {
            reconnectWatching?.cancel()
            reconnectWatching = null
        }
        if (next != null) kept = false
        upload = next
        videoUpload = null
        // Detaching with null (a send-time failure, offline retry, or pairing
        // change) leaves no upload running; keeping GOING would spin forever
        // and leave Send/Start permanently disabled.
        state = if (next == null) PhotoUpload.State.FAILED else PhotoUpload.State.GOING
        progress = 0f
        chunksDone = null
        if (next == null) return
        watching = photoScope.launch {
            val following = launch { next.progress.collect { progress = it } }
            next.state.first { state = it; it != PhotoUpload.State.GOING }
            progress = next.progress.value
            if (state == PhotoUpload.State.UP) {
                reconnectWatching?.cancel()
                reconnectWatching = null
            }
            following.cancel()
        }
    }

    fun attachVideo(next: VideoUpload?) {
        watching?.cancel()
        if (next == null) {
            reconnectWatching?.cancel()
            reconnectWatching = null
        }
        if (next != null) kept = false
        upload = null
        videoUpload = next
        state = if (next == null) PhotoUpload.State.FAILED else PhotoUpload.State.GOING
        progress = 0f
        chunksDone = next?.chunksDone?.value
        if (next == null) return
        watching = photoScope.launch {
            val followProgress = launch { next.progress.collect { progress = it } }
            val followChunks = launch { next.chunksDone.collect { chunksDone = it } }
            next.state.first { state = it; it != PhotoUpload.State.GOING }
            progress = next.progress.value
            chunksDone = null
            if (state == PhotoUpload.State.UP) {
                reconnectWatching?.cancel()
                reconnectWatching = null
            }
            followProgress.cancel()
            followChunks.cancel()
        }
    }

    /** Sent, taken out or left behind: stop following its upload. */
    fun release() {
        watching?.cancel()
        watching = null
        reconnectWatching?.cancel()
        reconnectWatching = null
    }

    /** Handed off to the backend on send/create so later composer disposal won't drop or delete it. */
    fun markSent(deleteLocal: Boolean) {
        kept = true
        upload?.keep()
        videoUpload?.keep()
        release()
        if (deleteLocal) deleteLocalFile()
    }

    /** Deletes any local exported video file once it's no longer needed for retries. */
    fun deleteLocalFile() {
        (payload as? Payload.Video)?.file?.delete()
    }

    /** Not sent after all: its copy taken back, and nothing left holding it. */
    fun abandon() {
        if (kept) return
        upload?.drop()
        videoUpload?.drop()
        release()
        deleteLocalFile()
    }
}

/** Storage ids returned by [AppModel.upload] for photos and videos. */
data class UploadedMedia(val images: List<String>, val videos: List<PhoneVideoUpload>)

/** Whether this backend takes photos (backend API 18). Older ones refuse the field, so they're not offered. */
val AppModel.canSendPhotos: Boolean get() = apiVersion >= BackendApi.PHOTOS

/** Whether this backend takes compressed or chunked videos (backend API 114). */
val AppModel.canSendVideos: Boolean get() = apiVersion >= BackendApi.VIDEOS

/**
 * Starts a photo or video on its way to file storage, if it isn't already.
 * Done as soon as it's picked, so that Send usually has nothing to wait for.
 * An in-flight upload started on a superseded connection (or another pairing)
 * is replaced so it won't hang on a wedged client or cross pairings.
 */
fun AppModel.startUpload(photo: PickedPhoto, expectedEpoch: Int? = null) {
    val epoch = expectedEpoch ?: currentPairingEpoch
    if (liveBackend(epoch) == null) {
        if (photo.upload == null && photo.videoUpload == null) {
            if (photo.isVideo) photo.attachVideo(null) else photo.attach(null)
        }
        return
    }
    val conn = connection.value
    when (val payload = photo.payload) {
        is PickedPhoto.Payload.Photo -> {
            val existing = photo.upload
            if (existing != null &&
                photo.uploadPairingEpoch == epoch &&
                (photo.uploadConnection == conn || existing.state.value == PhotoUpload.State.UP)
            ) {
                return
            }
            existing?.drop()
            photo.uploadConnection = conn
            photo.uploadPairingEpoch = epoch
            photo.attach(
                PhotoUpload(
                    photoScope,
                    { progress ->
                        val live = liveBackend(epoch) ?: throw TransportError.Server("Not connected.")
                        live.uploadPhoto(payload.jpeg, progress = progress)
                    },
                    { id -> runCatching { liveBackend(epoch)?.discardPhoto(id) } },
                ),
            )
            photo.watchReconnect(this, epoch, conn)
        }
        is PickedPhoto.Payload.Video -> {
            val existing = photo.videoUpload
            if (existing != null &&
                photo.uploadPairingEpoch == epoch &&
                (photo.uploadConnection == conn || existing.state.value == PhotoUpload.State.UP)
            ) {
                return
            }
            val ranges = VideoPrep.chunkRanges(payload.byteCount) ?: run {
                photo.attachVideo(null)
                return
            }
            existing?.drop()
            photo.uploadConnection = conn
            photo.uploadPairingEpoch = epoch
            val contentType = if (ranges.size == 1) "video/mp4" else "application/octet-stream"
            photo.attachVideo(
                VideoUpload(
                    photoScope,
                    chunkCount = ranges.size,
                    uploadChunk = { index, progress ->
                        val chunk = withContext(Dispatchers.IO) { VideoPrep.readChunk(payload.file, ranges[index]) }
                        val live = liveBackend(epoch) ?: throw TransportError.Server("Not connected.")
                        live.uploadBytes(chunk, contentType, progress = progress)
                    },
                    discard = { id -> runCatching { liveBackend(epoch)?.discardPhoto(id) } },
                ),
            )
            photo.watchReconnect(this, epoch, conn)
        }
    }
}

/** A failed tile tapped (or a retried new thread): one more go. */
fun AppModel.retryUpload(photo: PickedPhoto, expectedEpoch: Int? = null) {
    photo.upload?.drop()
    photo.videoUpload?.drop()
    photo.uploadConnection = -1
    photo.uploadPairingEpoch = -1
    photo.resetReconnectAttempts()
    if (photo.isVideo) photo.attachVideo(null) else photo.attach(null)
    startUpload(photo, expectedEpoch)
}

private class ConnectionReplacedException : Exception()

/**
 * Awaits an upload while also waking immediately if [AppModel.freshConnection]
 * replaces a wedged client or if the pairing changes, without hanging on a
 * wedged FFI mutation.
 */
private suspend fun <T> AppModel.awaitUpload(
    epoch: Int,
    startedConnection: Int,
    operation: suspend () -> T,
): T {
    if (currentPairingEpoch != epoch || connection.value != startedConnection) {
        throw ConnectionReplacedException()
    }
    val outcome = CompletableDeferred<Result<T>>()
    val opJob = photoScope.launch {
        try {
            outcome.complete(Result.success(operation()))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            outcome.complete(Result.failure(e))
        }
    }
    val watchJob = photoScope.launch {
        connection.first { it != startedConnection || currentPairingEpoch != epoch }
        outcome.complete(Result.failure(ConnectionReplacedException()))
    }
    return try {
        outcome.await().getOrThrow()
    } finally {
        opJob.cancel()
        watchJob.cancel()
    }
}

/** Waits for photos and videos to be up and returns their storage ids in order. */
suspend fun AppModel.upload(photos: List<PickedPhoto>, expectedEpoch: Int? = null): UploadedMedia {
    val epoch = expectedEpoch ?: currentPairingEpoch
    if (liveBackend(epoch) == null) throw TransportError.Server("Not connected.")
    if (photos.isEmpty()) return UploadedMedia(emptyList(), emptyList())
    var totalChunks = 0
    for (item in photos) {
        val payload = item.payload as? PickedPhoto.Payload.Video ?: continue
        val ranges = VideoPrep.chunkRanges(payload.byteCount)
            ?: throw TransportError.Server("That video is too big to send.")
        totalChunks += ranges.size
    }
    if (totalChunks > VideoPrep.MAX_CHUNKS_PER_MESSAGE) {
        throw TransportError.Server("Those videos together are too large for one message. Send them one at a time.")
    }
    // All of them at once, whatever's left to go.
    photos.forEach { startUpload(it, expectedEpoch = epoch) }
    val imageIds = mutableListOf<String>()
    val videos = mutableListOf<PhoneVideoUpload>()
    for (photo in photos) {
        var normalRetries = 0
        var reconnectRetries = 0
        while (true) {
            if (liveBackend(epoch) == null) throw TransportError.Server("Not connected.")
            startUpload(photo, expectedEpoch = epoch)
            val startedConnection = connection.value
            when (val payload = photo.payload) {
                is PickedPhoto.Payload.Photo -> {
                    val upload = photo.upload ?: throw TransportError.Server("Not connected.")
                    try {
                        val id = awaitUpload(epoch, startedConnection) { upload.storageId() }
                        if (currentPairingEpoch != epoch) throw TransportError.Server("Not connected.")
                        imageIds += id
                        break
                    } catch (_: ConnectionReplacedException) {
                        if (liveBackend(epoch) == null) {
                            photo.upload?.drop()
                            photo.attach(null)
                            throw TransportError.Server("Not connected.")
                        }
                        if (upload.state.value == PhotoUpload.State.UP && photo.uploadPairingEpoch == epoch) {
                            imageIds += upload.storageId()
                            break
                        }
                        if (reconnectRetries >= 2) {
                            photo.upload?.drop()
                            photo.attach(null)
                            throw TransportError.Server("Upload interrupted by reconnect.")
                        }
                        reconnectRetries++
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (normalRetries >= 1 || liveBackend(epoch) == null) {
                            photo.upload?.drop()
                            photo.attach(null)
                            throw e
                        }
                        normalRetries++
                        retryUpload(photo, expectedEpoch = epoch)
                    }
                }
                is PickedPhoto.Payload.Video -> {
                    val upload = photo.videoUpload ?: throw TransportError.Server("Not connected.")
                    try {
                        val chunks = awaitUpload(epoch, startedConnection) { upload.storageIds() }
                        if (currentPairingEpoch != epoch) throw TransportError.Server("Not connected.")
                        videos += PhoneVideoUpload(chunks = chunks, name = payload.name)
                        break
                    } catch (_: ConnectionReplacedException) {
                        if (liveBackend(epoch) == null) {
                            photo.videoUpload?.drop()
                            photo.attachVideo(null)
                            throw TransportError.Server("Not connected.")
                        }
                        if (upload.state.value == PhotoUpload.State.UP && photo.uploadPairingEpoch == epoch) {
                            videos += PhoneVideoUpload(chunks = upload.storageIds(), name = payload.name)
                            break
                        }
                        if (reconnectRetries >= 2) {
                            photo.videoUpload?.drop()
                            photo.attachVideo(null)
                            throw TransportError.Server("Upload interrupted by reconnect.")
                        }
                        reconnectRetries++
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (normalRetries >= 1 || liveBackend(epoch) == null) {
                            photo.videoUpload?.drop()
                            photo.attachVideo(null)
                            throw e
                        }
                        normalRetries++
                        retryUpload(photo, expectedEpoch = epoch)
                    }
                }
            }
        }
    }
    return UploadedMedia(imageIds, videos)
}

/** They've gone with a message, so they're the backend's to delete now. */
fun sent(photos: List<PickedPhoto>, deleteLocal: Boolean = true) = photos.forEach {
    it.markSent(deleteLocal)
}

/**
 * Reading and preparing photos with Android's ImageDecoder (PhotoPrep.swift's
 * pixel half): a JPEG no longer than PhotoPrep.MAX_PIXELS on its long edge,
 * the right way up (ImageDecoder applies the EXIF orientation), drawn afresh
 * so no metadata (a location) goes with it.
 */
object PhotoDecoding {
    class Prepared(val jpeg: ByteArray, val thumbnail: ImageBitmap)

    private class TooBig : RuntimeException("Too big a picture")

    /**
     * Two at a time across the app, off the main thread. Null when it isn't
     * a picture this can read, it's too big, or its provider has stalled.
     * The turn is given back when the decode really ends, not when its
     * waiter gives up, so stalled decodes can't let more run at once.
     */
    suspend fun prepare(source: () -> ImageDecoder.Source, bytes: Long? = null): Prepared? {
        // Both turns held by decodes that never end: refused rather than waiting for good.
        val turn = withTimeoutOrNull(DECODE_MS) { PhotoPrep.takeTurn() } ?: return null
        return ProviderCalls.call(DECODE_MS, onEnd = turn) {
            try {
                prepared(source(), bytes)
            } catch (_: Throwable) {
                // Not a picture, too big, or out of memory on a huge one: refused, not a crash.
                null
            }
        }
    }

    /** Asking a provider about a uri: quick, or it's stalled. */
    private const val ASK_MS = 5_000L
    /** Reading and drawing a big photo takes a second or two; past this its provider's stalled. */
    private const val DECODE_MS = 30_000L

    private object ProviderCalls {
        private const val THREADS = 4
        private val running = AtomicInteger(0)
        private val pool = Executors.newFixedThreadPool(THREADS) { r -> Thread(r, "photo-provider").apply { isDaemon = true } }

        suspend fun <T> call(ms: Long, onEnd: () -> Unit = {}, work: () -> T?): T? {
            if (running.incrementAndGet() > THREADS) {
                running.decrementAndGet()
                onEnd()
                return null
            }
            val answer = CompletableDeferred<T?>()
            try {
                pool.execute {
                    try {
                        answer.complete(work())
                    } catch (_: Throwable) {
                        answer.complete(null)
                    } finally {
                        running.decrementAndGet()
                        onEnd()
                    }
                }
            } catch (_: RejectedExecutionException) {
                running.decrementAndGet()
                onEnd()
                return null
            }
            return withTimeoutOrNull(ms) { answer.await() }
        }
    }

    internal suspend fun <T> within(ms: Long, work: () -> T?): T? = ProviderCalls.call(ms, work = work)

    /** Asks the content provider for a uri's MIME type off the main thread with a timeout. */
    suspend fun mimeType(context: Context, uri: Uri): String? = within(ASK_MS) { context.contentResolver.getType(uri) }

    /**
     * A uri from the picker, the camera or a paste. With `imagesOnly` (a
     * paste, whose items nobody chose) it must say it's a picture first.
     * Every call to its provider is off the main thread and timed.
     */
    fun fromUri(context: Context, uri: Uri, imagesOnly: Boolean = false): suspend () -> Prepared? = {
        val resolver = context.contentResolver
        val image = !imagesOnly || within(ASK_MS) { resolver.getType(uri)?.startsWith("image/") } == true
        if (!image) null else {
            val bytes = within(ASK_MS) {
                runCatching { resolver.openAssetFileDescriptor(uri, "r")?.use { it.length } }.getOrNull()
                    ?.takeIf { it != AssetFileDescriptor.UNKNOWN_LENGTH && it >= 0 }
            }
            prepare({ ImageDecoder.createSource(resolver, uri) }, bytes)
        }
    }

    fun fromFile(file: File): suspend () -> Prepared? = {
        try {
            prepare({ ImageDecoder.createSource(file) }, file.length())
        } finally {
            file.delete()
        }
    }

    private fun prepared(source: ImageDecoder.Source, bytes: Long?): Prepared {
        if (bytes != null && bytes > PhotoPrep.MAX_SOURCE_BYTES) throw TooBig()
        val decoded = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
            if (!PhotoPrep.fits(info.size.width, info.size.height)) throw TooBig()
            val (w, h) = PhotoPrep.fitted(info.size.width, info.size.height)
            decoder.setTargetSize(w, h)
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        }
        val flat = Bitmap.createBitmap(decoded.width, decoded.height, Bitmap.Config.ARGB_8888)
        Canvas(flat).apply {
            drawColor(android.graphics.Color.WHITE)
            drawBitmap(decoded, 0f, 0f, null)
        }
        decoded.recycle()
        val out = ByteArrayOutputStream()
        flat.compress(Bitmap.CompressFormat.JPEG, PhotoPrep.JPEG_QUALITY, out)
        val (tw, th) = PhotoPrep.fitted(flat.width, flat.height, PhotoPrep.THUMBNAIL_PIXELS)
        val thumbnail = Bitmap.createScaledBitmap(flat, tw, th, true)
        if (thumbnail !== flat) flat.recycle()
        return Prepared(out.toByteArray(), thumbnail.asImageBitmap())
    }
}

/**
 * A composer's words and attachments together (PhotoPicking.swift's PhotoWords):
 * each photo or video a chip in the words, a mark there (InlinePictures), and
 * the items in the marks' order. The text field draws each mark as its chip
 * ([chips]) and a chip deleted takes its item with it ([keepMarks]).
 */
@Stable
class PhotoBox(val text: TextFieldState) {
    val photos = mutableStateListOf<PickedPhoto>()

    /**
     * Where attachments are read and prepared: the box's own, ended by
     * [dropAll]. The menu's or the field's scope ended mid-read when the mic
     * took the bar, which lost the photo and left Send waiting on it for good.
     */
    private val work = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    /** Photos or videos being read and prepared, which the strip shows as spinners. */
    var adding by mutableIntStateOf(0)

    /** How many more it can take, counting the ones on their way. */
    val room: Int get() = maxOf(0, PhotoPrep.MAX_PHOTOS - photos.size - adding)

    private val words: String get() = InlinePictures.normalized(text.text.toString(), photos.size)

    /** What's sent: the words with each chip as `[Picture N]` or `[Video N]`, or none when there's only media. */
    val message: String get() = InlinePictures.sentText(words, photos.map { it.mediaKind }).trim()

    val isEmpty: Boolean get() = message.isEmpty() && photos.isEmpty() && adding == 0

    /** Every attachment's in and up: Send and Start wait for this, so none is left behind. */
    val photosUp: Boolean get() = adding == 0 && photos.all { it.isUp }

    /**
     * Reads and prepares each photo off the main thread, shows it as soon as
     * it's ready and starts uploading it. All at once, so one slow to read
     * doesn't hold up the rest, but they go in in the order given.
     */
    fun add(loads: List<suspend () -> PhotoDecoding.Prepared?>, model: AppModel) {
        val take = loads.take(room)
        if (take.isEmpty()) return
        val pairingEpoch = model.currentPairingEpoch
        adding += take.size
        val reading = take.map { load -> work.async { load() } }
        work.launch {
            var remaining = reading.size
            try {
                for (task in reading) {
                    val prepared = try { task.await() } catch (e: CancellationException) { throw e } catch (_: Exception) { null }
                    adding -= 1
                    remaining -= 1
                    if (model.liveBackend(pairingEpoch) == null) continue
                    if (prepared != null) {
                        val photo = PickedPhoto(prepared.jpeg, prepared.thumbnail)
                        model.startUpload(photo, expectedEpoch = pairingEpoch)
                        insert(listOf(photo))
                    } else {
                        model.note("Couldn't read that photo.")
                    }
                }
            } finally {
                // Ended early: the spinners still counted go, as the other adds do.
                if (remaining > 0) adding = maxOf(0, adding - remaining)
            }
        }
    }

    /**
     * Reads and prepares mixed photos and videos chosen from the visual media
     * picker, keeping the picker's order. Any completed video export that is
     * never inserted because the screen closed mid-batch is deleted immediately.
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    fun addPickerUris(context: Context, uris: List<Uri>, model: AppModel) {
        val take = uris.take(room)
        if (take.isEmpty()) return
        val pairingEpoch = model.currentPairingEpoch
        val allowVideos = model.canSendVideos
        adding += take.size
        val reading = take.map { uri ->
            work.async {
                val mime = PhotoDecoding.mimeType(context, uri)
                if (allowVideos && mime?.startsWith("video/") == true) {
                    try {
                        val prepared = VideoExporter.prepareFromUri(context, uri)
                        if (!isActive) {
                            prepared.file.delete()
                            throw CancellationException()
                        }
                        Result.success(PickedPhoto(prepared))
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        Result.failure(e)
                    }
                } else {
                    val prepared = PhotoDecoding.fromUri(context, uri)()
                    if (prepared != null) Result.success(PickedPhoto(prepared.jpeg, prepared.thumbnail))
                    else Result.failure(TransportError.Server("Couldn't read that photo."))
                }
            }
        }
        val guard = Any()
        val inserted = BooleanArray(reading.size)
        var consumerClosed = false
        // Only delete in invokeOnCompletion if the consumer loop has already exited (cancelled)
        // without inserting this item; normal completions stay alive for the loop below.
        reading.forEachIndexed { idx, task ->
            task.invokeOnCompletion {
                val orphan = synchronized(guard) { consumerClosed && !inserted[idx] }
                if (orphan && !task.isCancelled) {
                    runCatching { task.getCompleted().getOrNull()?.deleteLocalFile() }
                }
            }
        }
        work.launch {
            var remaining = reading.size
            try {
                for ((idx, task) in reading.withIndex()) {
                    val result = try { task.await() } catch (e: CancellationException) { throw e } catch (e: Exception) { Result.failure(e) }
                    adding -= 1
                    remaining -= 1
                    if (model.liveBackend(pairingEpoch) == null) {
                        result.getOrNull()?.deleteLocalFile()
                        continue
                    }
                    result.onSuccess { item ->
                        synchronized(guard) { inserted[idx] = true }
                        model.startUpload(item, expectedEpoch = pairingEpoch)
                        insert(listOf(item))
                    }.onFailure { err ->
                        model.note(err.message ?: "Couldn't read that attachment.")
                    }
                }
            } finally {
                synchronized(guard) { consumerClosed = true }
                if (remaining > 0) adding = maxOf(0, adding - remaining)
                for ((idx, task) in reading.withIndex()) {
                    if (synchronized(guard) { inserted[idx] }) continue
                    if (task.isCompleted && !task.isCancelled) {
                        runCatching { task.getCompleted().getOrNull()?.deleteLocalFile() }
                    } else {
                        task.cancel()
                    }
                }
            }
        }
    }

    /** Compresses and adds a camera-recorded video file. */
    @OptIn(ExperimentalCoroutinesApi::class)
    fun addVideoFile(context: Context, file: File, name: String?, model: AppModel) {
        if (room <= 0) {
            file.delete()
            return
        }
        val pairingEpoch = model.currentPairingEpoch
        adding += 1
        val task = work.async {
            try {
                val prepared = VideoExporter.prepareFromFile(context, file, name)
                if (!isActive) {
                    prepared.file.delete()
                    throw CancellationException()
                }
                Result.success(PickedPhoto(prepared))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Result.failure(e)
            }
        }
        val guard = Any()
        var consumed = false
        var consumerClosed = false
        task.invokeOnCompletion {
            val orphan = synchronized(guard) { consumerClosed && !consumed }
            if (orphan && !task.isCancelled) {
                runCatching { task.getCompleted().getOrNull()?.deleteLocalFile() }
            }
        }
        work.launch {
            var decremented = false
            try {
                val result = try { task.await() } catch (e: CancellationException) { throw e } catch (e: Exception) { Result.failure(e) }
                adding -= 1
                decremented = true
                if (model.liveBackend(pairingEpoch) == null) {
                    result.getOrNull()?.deleteLocalFile()
                    return@launch
                }
                result.onSuccess { item ->
                    synchronized(guard) { consumed = true }
                    model.startUpload(item, expectedEpoch = pairingEpoch)
                    insert(listOf(item))
                }.onFailure { err ->
                    model.note(err.message ?: "Couldn't prepare that video.")
                }
            } finally {
                synchronized(guard) { consumerClosed = true }
                if (!decremented) adding = maxOf(0, adding - 1)
                if (!synchronized(guard) { consumed }) {
                    if (task.isCompleted && !task.isCancelled) {
                        runCatching { task.getCompleted().getOrNull()?.deleteLocalFile() }
                    } else {
                        task.cancel()
                    }
                }
            }
        }
    }

    /** New attachments as chips where the cursor is (the end, before it's been in the box), as many as still fit. */
    fun insert(new: List<PickedPhoto>) {
        val have = photos.size
        val take = new.take(maxOf(0, PhotoPrep.MAX_PHOTOS - have))
        if (take.isEmpty()) return
        val words = words
        val selection = text.selection
        val result = InlinePictures.inserting(take.size, words, selection.min, selection.max - selection.min)
        photos.addAll(minOf(result.firstIndex, photos.size), take)
        text.edit {
            replace(0, length, result.text)
            this.selection = TextRange(result.cursor)
        }
    }

    /** The strip's remove button: the attachment and its chip. */
    fun remove(photo: PickedPhoto) {
        val index = photos.indexOfFirst { it.id == photo.id }
        if (index < 0) return
        val words = words
        photos.removeAt(index)
        photo.abandon()
        val out = InlinePictures.removingMark(index, words)
        text.edit { replace(0, length, out) }
    }

    /** Emptied after a send: the attachments have gone with it. */
    fun clear() {
        photos.clear()
        text.clearText()
    }

    /** Back as they were, after a send that didn't go. */
    fun restore(typed: String, back: List<PickedPhoto>) {
        photos.clear()
        photos.addAll(back)
        text.edit {
            replace(0, length, typed)
            selection = TextRange(length)
        }
    }

    /** The screen's gone: anything not sent is taken back, and anything being read stops. */
    fun dropAll() {
        work.cancel()
        photos.forEach { it.abandon() }
    }

    /**
     * Mike's own edits (programmatic ones skip this): a chip deleted or cut
     * takes its attachment out too, and a mark typed or pasted as text is ignored.
     */
    @OptIn(ExperimentalFoundationApi::class)
    val keepMarks = InputTransformation {
        val changes = changes
        if (changes.changeCount == 0) return@InputTransformation
        val replaced = (0 until changes.changeCount).map { i -> changes.getOriginalRange(i).let { it.min until it.max } }
        val removed = InlinePictures.removedMarks(originalText, replaced)
        val inserted = (0 until changes.changeCount).map { changes.getRange(it) }.sortedByDescending { it.min }
        for (range in inserted) {
            for (j in range.max - 1 downTo range.min) if (j < length && charAt(j) == InlinePictures.MARK) replace(j, j + 1, "")
        }
        if (removed.isNotEmpty()) {
            for (i in removed.sortedDescending()) if (i < photos.size) photos.removeAt(i).abandon()
        }
        val rewrite = pasteRewrite
        if (rewrite != null && changes.changeCount == 1) {
            val range = changes.getRange(0)
            if (range.length >= 8) rewrite(asCharSequence().substring(range.min, range.max))?.let { replace(range.min, range.max, it) }
        }
    }

    var pasteRewrite: ((String) -> String?)? = null

    /** Each mark drawn as "Picture N" or "Video N" in a chip's colours; a spare mark isn't drawn. */
    @OptIn(ExperimentalFoundationApi::class)
    fun chips(style: SpanStyle) = OutputTransformation { drawChips(this, style) }

    @OptIn(ExperimentalFoundationApi::class)
    private fun drawChips(buffer: TextFieldBuffer, style: SpanStyle) = with(buffer) {
        val count = photos.size
        var i = 0
        var seen = 0
        var photoNumber = 0
        var videoNumber = 0
        while (i < length) {
            if (charAt(i) != InlinePictures.MARK) { i++; continue }
            if (seen >= count) { replace(i, i + 1, ""); continue }
            val isVideo = photos[seen].isVideo
            seen++
            val label = if (isVideo) {
                videoNumber++
                " Video $videoNumber "
            } else {
                photoNumber++
                " Picture $photoNumber "
            }
            replace(i, i + 1, label)
            addStyle(style, i, i + label.length)
            i += label.length
        }
    }
}
