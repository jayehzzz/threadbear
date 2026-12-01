package com.mikerosoft.threadbear.android

import android.content.Context
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.OpenableColumns
import androidx.annotation.OptIn
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.Metadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.Presentation
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.DefaultMuxer
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.Muxer
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import com.google.common.collect.ImmutableList
import com.mikerosoft.threadbear.kit.PhotoPrep
import com.mikerosoft.threadbear.kit.TransportError
import com.mikerosoft.threadbear.kit.VideoPrep
import java.io.File
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * A compressed MP4 ready to upload from disk (either in one <= 10 MB POST or
 * sliced into 9 MB chunks), plus its poster frame for the composer strip.
 */
class PreparedVideo(
    val file: File,
    val thumbnail: ImageBitmap,
    val durationSeconds: Double,
    val byteCount: Long,
    val name: String?,
)

/**
 * Compresses picked or recorded videos with Jetpack Media3 Transformer (H.264
 * MP4 + AAC, scaled to 720p/540p/480p; writing a fresh MP4 via MediaMuxer also
 * leaves GPS/location metadata behind).
 */
object VideoExporter {
    private fun outputDir(context: Context): File = File(context.cacheDir, "videos").apply { mkdirs() }

    /** Removes stale temp video files older than 24 hours left behind by a killed process. */
    fun pruneOld(context: Context) {
        val cutoff = System.currentTimeMillis() - 24L * 60 * 60 * 1000
        outputDir(context).listFiles()?.forEach { file ->
            if (file.isFile && file.lastModified() < cutoff) file.delete()
        }
    }

    private const val QUERY_MS = 5_000L
    private const val METADATA_MS = 20_000L
    private const val TURN_WAIT_MS = 30_000L

    suspend fun prepareFromUri(context: Context, uri: Uri): PreparedVideo {
        val appContext = context.applicationContext
        val displayName = PhotoDecoding.within(QUERY_MS) { queryDisplayName(appContext, uri) }
        return prepare(appContext, uri, displayName)
    }

    suspend fun prepareFromFile(context: Context, file: File, name: String?): PreparedVideo {
        val appContext = context.applicationContext
        return try {
            prepare(appContext, Uri.fromFile(file), name ?: file.name)
        } finally {
            file.delete()
        }
    }

    private data class VideoMetadata(
        val durationSeconds: Double,
        val displayWidth: Int,
        val displayHeight: Int,
        val thumbnail: ImageBitmap,
    )

    private suspend fun prepare(context: Context, uri: Uri, rawName: String?): PreparedVideo {
        val releaseTurn = withTimeoutOrNull(TURN_WAIT_MS) { PhotoPrep.takeTurn() }
            ?: throw TransportError.Server("Busy preparing other attachments; try again in a moment.")
        try {
            withContext(Dispatchers.IO) { pruneOld(context) }
            val meta = PhotoDecoding.within(METADATA_MS) { readMetadata(context, uri) }
                ?: throw TransportError.Server("Couldn't read that video.")
            val initialTier = VideoPrep.initialTier(meta.durationSeconds)
            var exportedFile: File? = export(context, uri, meta, initialTier)
            var keepOutput = false
            try {
                var byteCount = exportedFile?.length() ?: 0L
                if (VideoPrep.shouldRetryAtMedium(initialTier, byteCount, meta.durationSeconds)) {
                    val smaller = export(context, uri, meta, VideoPrep.QualityTier.MEDIUM)
                    val smallerBytes = smaller.length()
                    if (smallerBytes > 0L && smallerBytes < byteCount) {
                        exportedFile?.delete()
                        exportedFile = smaller
                        byteCount = smallerBytes
                    } else {
                        smaller.delete()
                    }
                }
                val finalFile = exportedFile ?: throw TransportError.Server("Couldn't prepare that video.")
                if (byteCount <= 0L) throw TransportError.Server("Couldn't prepare that video.")
                if (byteCount > VideoPrep.MAX_VIDEO_BYTES) {
                    val limitMB = VideoPrep.MAX_VIDEO_BYTES / (1024 * 1024)
                    throw TransportError.Server("That video is too big to send even compressed (over $limitMB MB). Try trimming it first.")
                }
                keepOutput = true
                return PreparedVideo(
                    file = finalFile,
                    thumbnail = meta.thumbnail,
                    durationSeconds = meta.durationSeconds,
                    byteCount = byteCount,
                    name = VideoPrep.cleanName(rawName),
                )
            } finally {
                if (!keepOutput) exportedFile?.delete()
            }
        } finally {
            releaseTurn()
        }
    }

    private fun queryDisplayName(context: Context, uri: Uri): String? = runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    }.getOrNull()

    private fun readMetadata(context: Context, uri: Uri): VideoMetadata {
        val retriever = MediaMetadataRetriever()
        try {
            retriever.setDataSource(context, uri)
            val durationMs = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
            val rawW = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
            val rawH = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
            val rotation = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0
            val (displayW, displayH) = if (rotation == 90 || rotation == 270) rawH to rawW else rawW to rawH
            val frame = retriever.getScaledFrameAtTime(
                0L,
                MediaMetadataRetriever.OPTION_CLOSEST_SYNC,
                PhotoPrep.THUMBNAIL_PIXELS,
                PhotoPrep.THUMBNAIL_PIXELS,
            ) ?: retriever.getScaledFrameAtTime(
                -1L,
                MediaMetadataRetriever.OPTION_CLOSEST_SYNC,
                PhotoPrep.THUMBNAIL_PIXELS,
                PhotoPrep.THUMBNAIL_PIXELS,
            ) ?: throw TransportError.Server("Couldn't read that video.")
            return VideoMetadata(
                durationSeconds = durationMs / 1000.0,
                displayWidth = if (displayW > 0) displayW else frame.width,
                displayHeight = if (displayH > 0) displayH else frame.height,
                thumbnail = frame.asImageBitmap(),
            )
        } catch (e: TransportError) {
            throw e
        } catch (_: Throwable) {
            throw TransportError.Server("Couldn't read that video.")
        } finally {
            runCatching { retriever.release() }
        }
    }

    /** Target display height capping the video's short side to `tier.shortSide`, or null when already small enough. */
    private fun targetHeight(meta: VideoMetadata, tier: VideoPrep.QualityTier): Int? {
        val w = meta.displayWidth
        val h = meta.displayHeight
        if (w <= 0 || h <= 0) return tier.shortSide
        val shortSide = minOf(w, h)
        if (shortSide <= tier.shortSide) return null
        val scaled = Math.round(h.toDouble() * tier.shortSide / shortSide).toInt()
        // Even dimensions keep hardware H.264 encoders happy across OEMs.
        return (scaled and 1.inv()).coerceAtLeast(2)
    }

    @OptIn(UnstableApi::class)
    private suspend fun export(context: Context, uri: Uri, meta: VideoMetadata, tier: VideoPrep.QualityTier): File {
        val outFile = File(outputDir(context), "out-${UUID.randomUUID()}.mp4")
        var succeeded = false
        try {
            withContext(Dispatchers.Main.immediate) {
                suspendCancellableCoroutine { cont ->
                    val encoderFactory = DefaultEncoderFactory.Builder(context)
                        .setRequestedVideoEncoderSettings(
                            VideoEncoderSettings.Builder()
                                .setBitrate(tier.videoBitrate)
                                .build(),
                        )
                        .setEnableFallback(true)
                        .build()
                    val transformer = Transformer.Builder(context)
                        .setVideoMimeType(MimeTypes.VIDEO_H264)
                        .setAudioMimeType(MimeTypes.AUDIO_AAC)
                        .setEncoderFactory(encoderFactory)
                        .setMuxerFactory(MetadataStrippingMuxerFactory())
                        .addListener(object : Transformer.Listener {
                            override fun onCompleted(composition: Composition, exportResult: ExportResult) {
                                if (cont.isActive) cont.resume(Unit)
                            }

                            override fun onError(composition: Composition, exportResult: ExportResult, exportException: ExportException) {
                                if (cont.isActive) cont.resumeWithException(TransportError.Server("Couldn't compress that video."))
                            }
                        })
                        .build()
                    val videoEffects = targetHeight(meta, tier)?.let { listOf(Presentation.createForHeight(it)) }.orEmpty()
                    val edited = EditedMediaItem.Builder(MediaItem.fromUri(uri))
                        .setEffects(Effects(emptyList(), videoEffects))
                        .build()
                    cont.invokeOnCancellation {
                        runCatching { transformer.cancel() }
                    }
                    transformer.start(edited, outFile.absolutePath)
                }
            }
            succeeded = true
            return outFile
        } catch (e: CancellationException) {
            throw e
        } catch (e: TransportError) {
            throw e
        } catch (_: Throwable) {
            throw TransportError.Server("Couldn't compress that video.")
        } finally {
            if (!succeeded) outFile.delete()
        }
    }
}

/**
 * Wraps Media3's DefaultMuxer to strip container and track metadata (including
 * Mp4LocationData / udta ©xyz GPS coordinates) before writing the exported MP4.
 * Video orientation stays on `Format.rotationDegrees`, not in metadata entries.
 */
@OptIn(UnstableApi::class)
private class MetadataStrippingMuxerFactory(
    private val inner: Muxer.Factory = DefaultMuxer.Factory(),
) : Muxer.Factory {
    override fun create(path: String): Muxer = MetadataStrippingMuxer(inner.create(path))
    override fun getSupportedSampleMimeTypes(trackType: Int): ImmutableList<String> =
        inner.getSupportedSampleMimeTypes(trackType)
}

@OptIn(UnstableApi::class)
private class MetadataStrippingMuxer(private val inner: Muxer) : Muxer by inner {
    override fun addTrack(format: Format): Int = inner.addTrack(format.buildUpon().setMetadata(null).build())

    override fun addMetadataEntry(metadataEntry: Metadata.Entry) {
        // Intentionally dropped so GPS coordinates and device metadata never leave the phone.
    }
}
