package com.mikerosoft.threadbear.kit

import java.net.HttpURLConnection
import java.net.URL
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.flow.transformWhile
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * What the app needs from Threadbear's Convex mirror (convex/phone.ts),
 * called with the phone token (Backend.swift's ConvexBackend). Reads are
 * live; writes are commands the owning runner picks up, each answering a
 * command id to watch.
 */
class PhoneBackend(
    private val transport: ConvexTransport,
    private val token: String,
    private val httpQuery: (suspend (String, Map<String, JsonElement>) -> String)? = null,
) {
    val connected: StateFlow<Boolean> get() = transport.connected

    private fun args(vararg extra: Pair<String, JsonElement>): Map<String, JsonElement> =
        mapOf(*extra) + ("token" to JsonPrimitive(token))

    private fun withNotes(notes: Boolean, vararg pairs: Pair<String, JsonElement>): Array<Pair<String, JsonElement>> =
        if (notes) arrayOf(*pairs, "notes" to JsonPrimitive(true)) else arrayOf(*pairs)

    private fun <T> live(name: String, args: Map<String, JsonElement>, read: (JsonElement) -> T): Flow<T> =
        transport.subscribe(name, args).map { text ->
            try {
                read(parseJson(text))
            } catch (e: TransportError) {
                throw e
            } catch (e: Exception) {
                throw TransportError.Server("Couldn't read the server's answer: ${e.message}")
            }
        }

    /** A live query that can say "not found": that becomes null, and the flow ends. */
    private fun <T : Any> liveOrGone(name: String, args: Map<String, JsonElement>, read: (JsonObject) -> T): Flow<T?> =
        flow {
            try {
                live(name, args) { if (it is JsonNull) null else read(it as JsonObject) }.collect { emit(it) }
            } catch (_: TransportError.NotFound) {
                emit(null)
            }
        }

    private suspend fun command(name: String, args: Map<String, JsonElement>): String {
        val answer = parseJson(transport.mutation(name, args))
        return (answer as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: throw TransportError.Server("Couldn't read the server's answer")
    }

    suspend fun me(): PhoneIdentity =
        PhoneIdentity.read(parseJson(transport.query("phone:me", args())) as? JsonObject ?: throw TransportError.Server("No identity"))

    fun runners(): Flow<List<PhoneRunner>> = live("phone:runners", args()) { it.lossyList(PhoneRunner::read) }

    /** One-shot `phone:runners` read for ConnectionWatchdog liveness probes (uncached HTTP when configured). */
    suspend fun runnersSnapshot(): List<PhoneRunner> = try {
        val raw = httpQuery?.invoke("phone:runners", args()) ?: transport.query("phone:runners", args())
        parseJson(raw).lossyList(PhoneRunner::read)
    } catch (e: TransportError) {
        throw e
    } catch (e: Exception) {
        throw TransportError.Server("Couldn't read the server's answer: ${e.message}")
    }

    fun projects(): Flow<List<PhoneProject>> = live("phone:projects", args()) { it.lossyList(PhoneProject::read) }

    fun threads(view: ThreadsView): Flow<List<PhoneThread>> =
        live("phone:threads", args("view" to JsonPrimitive(view.wire))) { it.lossyList(PhoneThread::read) }

    fun counts(): Flow<PhoneCounts> = live("phone:counts", args()) { PhoneCounts.read(it as JsonObject) }

    fun wakes(): Flow<List<ScheduleWake>> = live("phone:wakes", args()) { it.lossyList(ScheduleWake::read) }

    /**
     * The inbox, read whole once and then only the rows written since
     * (backend API 43), so a phone left open doesn't read the whole list for
     * every row a runner writes.
     */
    fun inboxChanges(): Flow<List<PhoneThread>> = flow {
        suspend fun readAt(): InboxChanges {
            val o = parseJson(transport.query("phone:threadsAt", args("view" to JsonPrimitive(ThreadsView.INBOX.wire)))) as JsonObject
            return InboxChanges.fresh(o.arr("rows")?.lossy { PhoneThread.read(it as JsonObject) } ?: emptyList(), o.needNum("at"))
        }
        var list = readAt()
        emit(list.rows)
        while (true) {
            val since = list.since
            var reload = false
            var ended = true
            transport.subscribe("phone:threadsSince", args("since" to JsonPrimitive(since)))
                .transformWhile { text ->
                    val answer = ThreadsSinceAnswer.read(parseJson(text) as JsonObject)
                    if (answer.more) {
                        reload = true
                        return@transformWhile false
                    }
                    list = list.merge(answer)
                    emit(list.rows)
                    // A new place to ask from is a new subscription.
                    if (list.since != since) { ended = false; false } else true
                }
                .collect { emit(it) }
            if (reload) {
                // After the margin: loading now would hear `more` again.
                delay(InboxChanges.MARGIN_MS.toLong() + 1000)
                list = readAt()
                emit(list.rows)
            } else if (ended && list.since == since) {
                // The subscription ended with nothing new: nothing more will come.
                break
            }
        }
    }

    /** Null once the thread's gone from the mirror. */
    fun thread(threadId: String): Flow<ThreadDetail?> =
        liveOrGone("phone:thread", args("threadId" to JsonPrimitive(threadId)), ThreadDetail::read)

    /**
     * The newest `limit` messages, tool lines included, live (backend API 2).
     * `notes` asks for the runner's notes too (role note, backend API 79):
     * an older backend refuses an argument it doesn't know, so only from 79.
     */
    fun messages(threadId: String, limit: Int, notes: Boolean = false): Flow<MessagePage> = live(
        "phone:messages",
        args(*withNotes(notes, "threadId" to JsonPrimitive(threadId), "limit" to JsonPrimitive(limit), "tools" to JsonPrimitive(true))),
    ) { MessagePage.read(it as JsonObject) }

    suspend fun olderMessages(threadId: String, beforeSeq: Int, limit: Int, notes: Boolean = false): MessagePage {
        val text = transport.query(
            "phone:messages",
            args(*withNotes(notes, "threadId" to JsonPrimitive(threadId), "beforeSeq" to JsonPrimitive(beforeSeq), "limit" to JsonPrimitive(limit), "tools" to JsonPrimitive(true))),
        )
        return MessagePage.read(parseJson(text) as JsonObject)
    }

    fun command(commandId: String): Flow<CommandStatus?> =
        liveOrGone("phone:command", args("commandId" to JsonPrimitive(commandId)), CommandStatus::read)

    /** The thread's messages from the phone its runner hasn't taken yet (backend API 57). */
    fun waiting(threadId: String): Flow<List<WaitingSend>> =
        live("phone:waiting", args("threadId" to JsonPrimitive(threadId))) { it.lossyList(WaitingSend::read) }

    /** Takes back a waiting message. False once the runner has it. */
    suspend fun cancel(commandId: String): Boolean =
        (parseJson(transport.mutation("phone:cancel", args("commandId" to JsonPrimitive(commandId)))) as? JsonPrimitive)?.content == "true"

    private fun videoArgs(videos: List<PhoneVideoUpload>): JsonArray = JsonArray(
        videos.map { video ->
            buildJsonObject {
                put("chunks", JsonArray(video.chunks.map(::JsonPrimitive)))
                video.name?.let { put("name", it) }
            }
        },
    )

    suspend fun send(
        threadId: String,
        text: String,
        answers: List<AskAnswer> = emptyList(),
        images: List<String> = emptyList(),
        videos: List<PhoneVideoUpload> = emptyList(),
    ): String {
        val a = mutableListOf<Pair<String, JsonElement>>("threadId" to JsonPrimitive(threadId), "text" to JsonPrimitive(text))
        // Only when there are some: an older backend refuses the fields.
        if (images.isNotEmpty()) a += "images" to JsonArray(images.map(::JsonPrimitive))
        if (videos.isNotEmpty()) a += "videos" to videoArgs(videos)
        if (answers.isNotEmpty()) a += "answers" to JsonArray(answers.map {
            buildJsonObject { put("action", it.action); put("answer", it.answer) }
        })
        return command("phone:send", args(*a.toTypedArray()))
    }

    /** Stop (backend API 69): ends the thread's running turn. */
    suspend fun interrupt(threadId: String): String = command("phone:interrupt", args("threadId" to JsonPrimitive(threadId)))

    suspend fun respond(threadId: String, approvalId: String, decision: ApprovalOption): String = command(
        "phone:respond",
        args("threadId" to JsonPrimitive(threadId), "approvalId" to JsonPrimitive(approvalId), "decision" to JsonPrimitive(decision.wire)),
    )

    suspend fun answer(threadId: String, approvalId: String, answers: Map<String, String>, summary: String): String = command(
        "phone:answer",
        args(
            "threadId" to JsonPrimitive(threadId), "approvalId" to JsonPrimitive(approvalId),
            "answers" to JsonObject(answers.mapValues { JsonPrimitive(it.value) }), "message" to JsonPrimitive(summary),
        ),
    )

    /** A secret card's answer (backend API 35): sealed to the runner's key, or declined. */
    suspend fun secret(threadId: String, approvalId: String, answer: SecretAnswer): String {
        val extra = when (answer) {
            is SecretAnswer.Sealed -> "sealed" to buildJsonObject {
                put("epk", answer.sealed.epk); put("nonce", answer.sealed.nonce); put("box", answer.sealed.box)
            }
            SecretAnswer.Decline -> "decline" to JsonPrimitive(true)
        }
        return command("phone:secret", args("threadId" to JsonPrimitive(threadId), "approvalId" to JsonPrimitive(approvalId), extra))
    }

    suspend fun press(threadId: String, buttonId: String): String =
        command("phone:press", args("threadId" to JsonPrimitive(threadId), "buttonId" to JsonPrimitive(buttonId)))

    suspend fun update(threadId: String, change: ThreadChange): String =
        command("phone:update", args("threadId" to JsonPrimitive(threadId), "change" to change.json))

    /**
     * Shares the thread by link, stops sharing it, or gives it a new link
     * (backend API 8), as the website's Share button. `newLink` goes only
     * when asked for.
     */
    suspend fun share(threadId: String, ask: ShareAsk): String {
        val a = mutableListOf<Pair<String, JsonElement>>("threadId" to JsonPrimitive(threadId), "access" to JsonPrimitive(ask.access))
        if (ask is ShareAsk.NewLink) a += "newLink" to JsonPrimitive(true)
        return command("phone:share", args(*a.toTypedArray()))
    }

    suspend fun create(text: String, runnerId: String? = null, cwd: String? = null): String {
        val a = mutableListOf<Pair<String, JsonElement>>("text" to JsonPrimitive(text))
        runnerId?.let { a += "runnerId" to JsonPrimitive(it) }
        cwd?.let { a += "cwd" to JsonPrimitive(it) }
        return command("phone:create", args(*a.toTypedArray()))
    }

    /**
     * A done card's follow-up started in a new thread of its own (API 166):
     * `text` is the row's own words, `next[index]`, which the runner checks
     * are still on the card. A create command on the thread's runner, whose
     * result names the new thread.
     */
    suspend fun carryOn(threadId: String, index: Int, text: String): String = command(
        "phone:carryOn",
        args("threadId" to JsonPrimitive(threadId), "index" to JsonPrimitive(index), "text" to JsonPrimitive(text)),
    )

    /**
     * API 37: pictures of rows read once, from `from` on. A picture can
     * finish uploading after its row went into a chunk or slid off the live
     * page, and neither is read again.
     */
    fun images(threadId: String, from: Int): Flow<List<MessageImage>> =
        live("phone:images", args("threadId" to JsonPrimitive(threadId), "from" to JsonPrimitive(from))) { it.lossyList(MessageImage::read) }

    /** Asks the thread's runner for its slash commands (API 62): the list comes back as the command's result. */
    suspend fun slashCommands(threadId: String): String = command("phone:slashCommands", args("threadId" to JsonPrimitive(threadId)))

    /**
     * Asks the thread's runner for its pending design reviews, or one of
     * them (API 86): the answer comes back as the command's result
     * (CommandStatus.designReviews).
     */
    suspend fun designReviews(threadId: String, reviewId: String?): String {
        val a = mutableListOf<Pair<String, JsonElement>>("threadId" to JsonPrimitive(threadId))
        reviewId?.let { a += "reviewId" to JsonPrimitive(it) }
        return command("phone:designReviews", args(*a.toTypedArray()))
    }

    /** Answers a review at the revision it was read at (API 86; marks from 106). */
    suspend fun respondReview(threadId: String, review: PhoneDesignReview, draft: DesignReviewDraft): String {
        // A whole number: Convex's v.number() takes it either way, and the backend checks it's whole.
        val revision = if (review.revision == Math.rint(review.revision) && Math.abs(review.revision) < 9e15) JsonPrimitive(review.revision.toLong()) else JsonPrimitive(review.revision)
        return command(
            "phone:respondReview",
            args("threadId" to JsonPrimitive(threadId), "reviewId" to JsonPrimitive(review.id), "revision" to revision, "draft" to draft.arguments),
        )
    }

    /** A review's stills, videos and sounds as storage addresses, live, as the runner uploads them (API 86, media from 106). */
    fun reviewImages(threadId: String, sources: List<String>): Flow<List<MessageImage>> =
        live("phone:reviewImages", args("threadId" to JsonPrimitive(threadId), "sources" to JsonArray(sources.map(::JsonPrimitive)))) { it.lossyList(MessageImage::read) }

    /** Before API 2: asks the runner to page older messages into phone:thread. */
    suspend fun loadEarlier(threadId: String, beforeSeq: Int): String =
        command("phone:loadEarlier", args("threadId" to JsonPrimitive(threadId), "beforeSeq" to JsonPrimitive(beforeSeq)))

    /**
     * `platform` "android" for a Firebase token, or (API 93) "webpush" for a
     * UnifiedPush endpoint URL in `pushToken` with its `webPush` keys.
     */
    suspend fun registerDevice(pushToken: String, environment: String, platform: String, pushKey: String?, webPush: WebPush.Keys? = null) {
        val a = mutableListOf<Pair<String, JsonElement>>(
            "apnsToken" to JsonPrimitive(pushToken), "environment" to JsonPrimitive(environment), "platform" to JsonPrimitive(platform),
        )
        pushKey?.let { a += "pushKey" to JsonPrimitive(it) }
        webPush?.let { a += "webPush" to buildJsonObject { put("p256dh", it.p256dh); put("auth", it.auth) } }
        transport.mutation("phone:registerDevice", args(*a.toTypedArray()))
    }

    /** The backend's VAPID public key for Web Push (API 93, an action): base64url, no padding. */
    suspend fun webPushKey(): String =
        (parseJson(transport.action("phone:webPushKey", args())) as? JsonObject)?.str("vapid")
            ?: throw TransportError.Server("Couldn't read the server's push key")

    // New threads and photos (NewThreadScreen, the composers' photos).

    /** Every runner's logins with the models they offer (backend API 20), for the new thread pickers. */
    fun accounts(): Flow<List<PhoneAccount>> = live("phone:accounts", args()) { it.lossyList(PhoneAccount::read) }

    /** `settings` (backend API 20 for effort, API 107 for pool/login/provider): the model/effort/pool it starts on; `images` (API 18) its photos; `videos` (API 114) its videos. */
    suspend fun create(
        text: String,
        runnerId: String?,
        cwd: String?,
        images: List<String>,
        settings: NewThreadSettings,
        videos: List<PhoneVideoUpload> = emptyList(),
        startKey: String? = null,
    ): String {
        val a = mutableListOf<Pair<String, JsonElement>>("text" to JsonPrimitive(text))
        startKey?.let { a += "startKey" to JsonPrimitive(it) }
        settings.model?.let { a += "model" to JsonPrimitive(it) }
        settings.effort?.let { a += "effort" to JsonPrimitive(it) }
        settings.accountId?.let { a += "accountId" to JsonPrimitive(it) }
        settings.poolId?.let {
            a += "poolId" to JsonPrimitive(it)
            settings.provider?.let { p -> a += "provider" to JsonPrimitive(p) }
        }
        // Only when there are some: a backend before API 18/114 refuses the field.
        if (images.isNotEmpty()) a += "images" to JsonArray(images.map(::JsonPrimitive))
        if (videos.isNotEmpty()) a += "videos" to videoArgs(videos)
        runnerId?.let { a += "runnerId" to JsonPrimitive(it) }
        cwd?.let { a += "cwd" to JsonPrimitive(it) }
        return command("phone:create", args(*a.toTypedArray()))
    }

    /** A photo's bytes into file storage (backend API 18): its storage id, for send or create. */
    suspend fun uploadPhoto(jpeg: ByteArray, post: PhotoPost = HttpPhotoPost, progress: (Float) -> Unit = {}): String =
        uploadBytes(jpeg, "image/jpeg", MediaPost { url, bytes, _, p -> post.post(url, bytes, p) }, progress)

    /** A photo, video, or video chunk into file storage with the given Content-Type (backend API 114). */
    suspend fun uploadBytes(bytes: ByteArray, contentType: String, post: MediaPost = HttpPhotoPost, progress: (Float) -> Unit = {}): String {
        val label = if (contentType.startsWith("image/")) "photo" else "video"
        val url = (parseJson(transport.mutation("phone:imageUploadUrl", args())) as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: throw TransportError.Server("Couldn't upload the $label.")
        val body = post.post(url, bytes, contentType, progress)
        val answer = runCatching { parseJson(body) as? JsonObject }.getOrNull()
        return answer?.str("storageId") ?: throw TransportError.Server("Couldn't upload the $label.")
    }

    /** Takes back a photo that was uploaded and then never sent (backend API 25). */
    suspend fun discardPhoto(storageId: String) {
        transport.mutation("phone:discardImage", args("storageId" to JsonPrimitive(storageId)))
    }

    /** Archived threads past the den's newest 100 with these words in (backend API 16). */
    suspend fun search(text: String): List<PhoneThread> =
        parseJson(transport.query("phone:search", args("text" to JsonPrimitive(text)))).lossyList(PhoneThread::read)

    /** When this phone is notified (backend API 3), by its push token. */
    suspend fun setNotifications(pushToken: String, notify: NotifyMode) {
        transport.mutation("phone:setNotifications", args("apnsToken" to JsonPrimitive(pushToken), "notify" to JsonPrimitive(notify.wire)))
    }

    /**
     * This phone has [threadId] open on screen ([open]), or has left it: no
     * push for that thread comes to this phone while it's open. Sent again
     * every half minute while it stays open; the backend stops counting it
     * after 90 seconds without one. A backend without it refuses the call,
     * and pushes come as before.
     */
    suspend fun setViewing(pushToken: String, threadId: String, open: Boolean) {
        transport.mutation("phone:setViewing", args("apnsToken" to JsonPrimitive(pushToken), "threadId" to JsonPrimitive(threadId), "open" to JsonPrimitive(open)))
    }

    /** New threads start on the first of these that's online (backend API 56). */
    suspend fun setRunnerOrder(runnerIds: List<String>) {
        transport.mutation("phone:setRunnerOrder", args("runnerIds" to JsonArray(runnerIds.map(::JsonPrimitive))))
    }

    /** Models starred in the model picker (backend API 116), live. Null until first saved. */
    fun starredModels(): Flow<StarredModelsSnapshot?> = live("phone:starredModels", args()) { el ->
        if (el is JsonNull) null
        else StarredModelsSnapshot.read(el as? JsonObject ?: throw TransportError.Server("Couldn't read starred models"))
    }

    /** Saves starred model keys ("<provider>:<id>", backend API 116). */
    suspend fun setStarredModels(models: List<String>, onlyIfUnset: Boolean = false): StarredModelsSnapshot {
        val pairs = buildList {
            add("models" to JsonArray(models.map(::JsonPrimitive)))
            if (onlyIfUnset) add("onlyIfUnset" to JsonPrimitive(true))
        }
        val raw = transport.mutation("phone:setStarredModels", args(*pairs.toTypedArray()))
        return StarredModelsSnapshot.read(
            parseJson(raw) as? JsonObject ?: throw TransportError.Server("Couldn't read starred models"),
        )
    }

    /** Cross-device user preferences (backend API 118), live. Null until any field is saved. */
    fun userPrefs(): Flow<UserPrefsSnapshot?> = live("phone:userPrefs", args()) { el ->
        if (el is JsonNull) null
        else UserPrefsSnapshot.read(el as? JsonObject ?: throw TransportError.Server("Couldn't read user preferences"))
    }

    /** Patches cross-device user preferences (backend API 118). */
    suspend fun setUserPrefs(patch: UserPrefsPatch, onlyIfUnset: Boolean = false): UserPrefsSnapshot {
        val pairs = buildList {
            add("patch" to patch.toJson())
            if (onlyIfUnset) add("onlyIfUnset" to JsonPrimitive(true))
        }
        val raw = transport.mutation("phone:setUserPrefs", args(*pairs.toTypedArray()))
        return UserPrefsSnapshot.read(
            parseJson(raw) as? JsonObject ?: throw TransportError.Server("Couldn't read user preferences"),
        )
    }

    // Tasks (docs/protocol/projects.md, "Tasks"). Written straight to Convex, so a sleeping Mac still gets them.

    /** Every task of a runner with Tasks on, live. */
    fun allTasks(runnerId: String): Flow<List<PhoneTask>> =
        live("phone:allTasks", args("runnerId" to JsonPrimitive(runnerId))) { it.lossyList(PhoneTask::read) }

    /** A task's newest history, oldest first, live. */
    fun taskActivity(runnerId: String, taskId: String): Flow<List<PhoneTaskActivity>> =
        live("phone:taskActivity", args("runnerId" to JsonPrimitive(runnerId), "taskId" to JsonPrimitive(taskId))) { el ->
            (el as JsonObject).arr("items")?.lossy { PhoneTaskActivity.read(it as JsonObject) } ?: emptyList()
        }

    suspend fun commentTask(runnerId: String, taskId: String, body: String) {
        transport.mutation("phone:commentTask", args("runnerId" to JsonPrimitive(runnerId), "taskId" to JsonPrimitive(taskId), "body" to JsonPrimitive(body)))
    }

    /** Ticks a task off or opens it again from the rev shown: the new rev, or null when it changed elsewhere since. */
    suspend fun setTaskState(runnerId: String, taskId: String, rev: Int, done: Boolean): Int? = newRev(
        transport.mutation(
            "phone:setTaskState",
            args("runnerId" to JsonPrimitive(runnerId), "taskId" to JsonPrimitive(taskId), "rev" to JsonPrimitive(rev), "state" to JsonPrimitive(if (done) "done" else "todo")),
        ),
    )

    /** Changes a task's fields from the rev shown (backend API 155): the new rev, or null when it changed elsewhere since. */
    suspend fun updateTask(runnerId: String, taskId: String, rev: Int, edits: List<TaskEdit>): Int? = newRev(
        transport.mutation(
            "phone:updateTask",
            args("runnerId" to JsonPrimitive(runnerId), "taskId" to JsonPrimitive(taskId), "rev" to JsonPrimitive(rev), "patch" to TaskEdits.getPatch(edits)),
        ),
    )

    private fun newRev(answer: String): Int? {
        val el = parseJson(answer)
        if (el is JsonNull) return null
        return (el as? JsonObject)?.num("rev")?.toInt() ?: throw TransportError.Server("Couldn't read the server's answer")
    }

    /** Adds a task. Fields an older backend refuses are left out when they're null (TaskCapture.kt). */
    suspend fun createTask(runnerId: String, task: NewTask): PhoneTask {
        fun texts(l: List<String>) = JsonArray(l.map(::JsonPrimitive))
        val a = mutableListOf<Pair<String, JsonElement>>(
            "runnerId" to JsonPrimitive(runnerId), "projectId" to JsonPrimitive(task.projectIds.firstOrNull() ?: "unfiled"),
            "projectIds" to texts(task.projectIds), "title" to JsonPrimitive(task.title),
        )
        task.tags?.let { a += "tags" to texts(it) }
        if (task.autoFields.isNotEmpty()) a += "autoFields" to texts(task.autoFields)
        for ((name, value) in listOf("details" to task.details, "list" to task.list, "priority" to task.priority, "due" to task.due, "kind" to task.kind)) {
            value?.let { a += name to JsonPrimitive(it) }
        }
        return PhoneTask.read(parseJson(transport.mutation("phone:createTask", args(*a.toTypedArray()))) as? JsonObject ?: throw TransportError.Server("Couldn't read the server's answer"))
    }

    companion object {
        /**
         * Uncached HTTP `POST <deploymentUrl>/api/query` directly to Convex,
         * bypassing `MobileConvexClient`'s local subscription cache so liveness
         * probes always perform a real server round trip.
         */
        fun httpQueryFor(
            deploymentUrl: String,
            timeoutMs: Int = ConnectionWatchdog.PROBE_TIMEOUT.toMillis().toInt(),
        ): suspend (String, Map<String, JsonElement>) -> String {
            val endpoint = deploymentUrl.trimEnd('/') + "/api/query"
            return { name, args ->
                withContext(Dispatchers.IO) {
                    val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                        requestMethod = "POST"
                        connectTimeout = timeoutMs
                        readTimeout = timeoutMs
                        useCaches = false
                        doOutput = true
                        setRequestProperty("Content-Type", "application/json")
                    }
                    try {
                        val payload = buildJsonObject {
                            put("path", name)
                            put("args", JsonObject(args))
                            put("format", "json")
                        }.toString().toByteArray(Charsets.UTF_8)
                        conn.outputStream.use { it.write(payload) }
                        val code = conn.responseCode
                        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                        val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                        unwrapHttpQuery(body, code)
                    } catch (e: TransportError) {
                        throw e
                    } catch (e: Exception) {
                        throw TransportError.Network(e.message ?: "Network error")
                    } finally {
                        conn.disconnect()
                    }
                }
            }
        }

        /**
         * Parses Convex's `/api/query` JSON envelope (`{"status":"success","value":...}` or `{"status":"error",...}`).
         * Accepts HTTP 200 and Convex's HTTP 560 function-error status.
         */
        internal fun unwrapHttpQuery(body: String, statusCode: Int = 200): String {
            if (statusCode != 200 && statusCode != 560) {
                throw TransportError.Network("Server returned HTTP $statusCode")
            }
            val o = parseJson(body) as? JsonObject ?: throw TransportError.Server("Couldn't read the server's answer.")
            return when (o.str("status")) {
                "success" -> {
                    val value = o["value"] ?: throw TransportError.Server("Couldn't read the server's answer: missing value")
                    value.toString()
                }
                "error" -> {
                    val errData = o["errorData"]
                    if (errData != null && errData !is JsonNull) {
                        throw TransportError.fromConvexError(errData.toString())
                    }
                    throw TransportError.Server(o.str("errorMessage") ?: "Server error")
                }
                else -> throw TransportError.Server("Couldn't read the server's answer.")
            }
        }
    }
}

/** phone:threadsSince: rows written since, in any view, and threads gone. */
internal data class ThreadsSinceAnswer(val rows: List<Row>, val gone: List<String>, val more: Boolean) {
    data class Row(val thread: PhoneThread, val view: String, val updatedMs: Double)

    companion object {
        fun read(o: JsonObject) = ThreadsSinceAnswer(
            rows = o.arr("rows")?.lossy { val r = it as JsonObject; Row(PhoneThread.read(r), r.needStr("view"), r.needNum("updatedMs")) } ?: emptyList(),
            gone = o.strings("gone") ?: emptyList(),
            more = o.bool("more") ?: false,
        )
    }
}

/** The inbox as a phone holds it while following phone:threadsSince. */
internal data class InboxChanges(val rows: List<PhoneThread>, val since: Double) {
    fun merge(answer: ThreadsSinceAnswer): InboxChanges {
        val byId = LinkedHashMap<String, PhoneThread>()
        rows.forEach { byId[it.threadId] = it }
        var since = this.since
        for (row in answer.rows) {
            if (row.view == ThreadsView.INBOX.wire) byId[row.thread.threadId] = row.thread else byId.remove(row.thread.threadId)
            since = maxOf(since, row.updatedMs - MARGIN_MS)
        }
        answer.gone.forEach { byId.remove(it) }
        return InboxChanges(byId.values.sortedByDescending { it.lastActivityAt }, since)
    }

    companion object {
        /** A row can commit just after one stamped later, so ask from a little before. */
        const val MARGIN_MS = 5000.0

        fun fresh(rows: List<PhoneThread>, at: Double) = InboxChanges(rows, at - MARGIN_MS)
    }
}
