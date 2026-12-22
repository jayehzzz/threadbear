package com.mikerosoft.threadbear.android

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.mikerosoft.threadbear.kit.Answers
import com.mikerosoft.threadbear.kit.ApprovalOption
import com.mikerosoft.threadbear.kit.AskAnswer
import com.mikerosoft.threadbear.kit.BackendApi
import com.mikerosoft.threadbear.kit.CarryOnRow
import com.mikerosoft.threadbear.kit.PendingApproval
import com.mikerosoft.threadbear.kit.PendingCommand
import com.mikerosoft.threadbear.kit.PhoneBackend
import com.mikerosoft.threadbear.kit.PhoneThread
import com.mikerosoft.threadbear.kit.Question
import com.mikerosoft.threadbear.kit.RunnerKeyPins
import com.mikerosoft.threadbear.kit.SecretAnswer
import com.mikerosoft.threadbear.kit.SecretSeal
import com.mikerosoft.threadbear.kit.CommandKey
import com.mikerosoft.threadbear.kit.CommandState
import com.mikerosoft.threadbear.kit.CommandStatus
import com.mikerosoft.threadbear.kit.MarkSeenGate
import com.mikerosoft.threadbear.kit.MessageHistory
import com.mikerosoft.threadbear.kit.MessageImage
import com.mikerosoft.threadbear.kit.MessagePage
import com.mikerosoft.threadbear.kit.PhoneMessage
import com.mikerosoft.threadbear.kit.ThreadChange
import com.mikerosoft.threadbear.kit.ThreadDetail
import com.mikerosoft.threadbear.kit.TransportError
import com.mikerosoft.threadbear.kit.WaitingSend
import com.mikerosoft.threadbear.kit.WaitingSends
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What the thread screen shows: still loading, the thread, or gone. */
sealed class Loaded {
    data object Loading : Loaded()
    data object Gone : Loaded()
    data class Here(val detail: ThreadDetail) : Loaded()
}

/** A message sent from here that the backend hasn't listed as waiting yet: shown at once. */
data class LocalSend(val key: Long, val text: String, val commandId: String? = null, val failed: String? = null)

/**
 * One open thread (the iPhone's ThreadView state): the thread's row, its
 * newest messages live, what's waiting to send, and sending and stopping.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ThreadViewModel(private val model: AppModel, val threadId: String) : ViewModel() {
    private val markSeenGate = MarkSeenGate()

    val loaded: StateFlow<Loaded> = model.backend.flatMapLatest { b ->
        if (b == null) flowOf(Loaded.Gone) else flow {
            // A thread made a moment ago can open before its row is written:
            // "not found" means "not yet" for a while before it means gone.
            var seen = false
            var waited = 0
            while (true) {
                var gone = false
                b.thread(threadId).collect { d ->
                    if (d == null) {
                        gone = true
                        if (seen || waited >= 15) emit(Loaded.Gone)
                    } else {
                        seen = true
                        emit(Loaded.Here(d))
                        markSeen(d)
                    }
                }
                if (!gone || seen || waited >= 15) break
                waited++
                delay(1000)
            }
        }.retryWhen { cause, _ -> if (cause is TransportError.Unauthorized) false else { delay(2000); true } }
            .catch { model.report(it) }
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), Loaded.Loading)

    /**
     * API 2: the newest messages and tool lines, live from Convex. From API
     * 79 with the runner's notes (a login that ran out, a stopped message
     * saved), asked for again once phone:me says the backend has them.
     */
    val page: StateFlow<MessagePage?> = model.backendAnd { (it in 1 until BackendApi.MESSAGE_PAGES) to (it >= BackendApi.LOGIN_NOTES) }.flatMapLatest { (b, gate) ->
        val (older, notes) = gate
        // Asked for again with notes once phone:me answers: start the history
        // over, or the note-less rows above the new page's top would stay as
        // older ones and the notes among them never be read.
        if (notes && askedWithoutNotes) { h.startOver(); history.value = null }
        askedWithoutNotes = !notes
        if (b == null || older) flowOf(null)
        else b.messages(threadId, FIRST_PAGE, notes).retryWhen { cause, _ -> cause !is TransportError.Unauthorized && run { delay(2000); true } }
            .catch { model.report(it) }
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), null)

    /** API 57: this thread's messages from the phone the runner hasn't taken. */
    val waiting: StateFlow<List<WaitingSend>> = model.backendAnd { it in 1 until BackendApi.WAITING_SENDS }.flatMapLatest { (b, older) ->
        if (b == null || older) flowOf(emptyList())
        else b.waiting(threadId).retryWhen { cause, _ -> cause !is TransportError.Unauthorized && run { delay(2000); true } }
            .catch { emit(emptyList()) }
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), emptyList())

    /**
     * From API 2: the thread's messages as far back as it's been scrolled
     * (the kit's MessageHistory): the live page above, taken in by the
     * screen as it comes (takeLive, so the page stays a WhileSubscribed
     * query), and older chunks read once each (loadChunk). Published as a
     * copy after each change; null until the first page.
     */
    private val h = MessageHistory()
    /** The live page was last asked for without notes (before phone:me answered). */
    private var askedWithoutNotes = false
    val history = MutableStateFlow<MessageHistory?>(null)
    /** A chunk of older rows has been asked for and hasn't come yet. */
    val loadingChunk = MutableStateFlow(false)
    /** Before API 2: the oldest seq when Load earlier was tapped, until older messages arrive or the runner says it couldn't. */
    val loadingBefore = MutableStateFlow<Int?>(null)

    fun takeLive(page: MessagePage) {
        h.takeLive(page)
        history.value = h.copy()
    }

    /**
     * API 37: pictures of rows read once. A picture can finish uploading
     * after its row went into a chunk or slid off the live page, and neither
     * is read again. This follows only from the first row read once.
     */
    val lateImages: StateFlow<List<MessageImage>> = combine(model.backendAnd { it in 1 until BackendApi.IMAGES }, history.map { it?.lateImagesFrom }.distinctUntilChanged()) { (b, older), from -> Triple(b, older, from) }
        .flatMapLatest { (b, older, from) ->
            if (b == null || from == null || older) flowOf(emptyList())
            else b.images(threadId, from).retryWhen { cause, _ -> cause !is TransportError.Unauthorized && run { delay(2000); true } }
                .catch { emit(emptyList()) }
        }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), emptyList())

    fun takeLateImages(images: List<MessageImage>) {
        if (h.live == null) return
        h.takeLateImages(images)
        history.value = h.copy()
    }

    /** Older rows than the live page holds, read once (MessageHistory). */
    fun loadChunk() {
        val b = model.backend.value ?: return
        if (loadingChunk.value) return
        val before = h.nextBefore ?: return
        loadingChunk.value = true
        viewModelScope.launch {
            try {
                val chunk = b.olderMessages(threadId, before, MORE_PER_PAGE, model.apiVersion >= BackendApi.LOGIN_NOTES)
                if (h.takeOlder(chunk, before)) history.value = h.copy()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                model.report(e)
            } finally {
                loadingChunk.value = false
            }
        }
    }

    /**
     * A backend before API 2: the runner pages older messages in, and they
     * turn up in the thread's own query; this only watches for a failure,
     * or the Mac being asleep.
     */
    fun loadEarlier(before: Int?) {
        val b = model.backend.value ?: return
        if (before == null || loadingBefore.value == before) return
        loadingBefore.value = before
        viewModelScope.launch {
            try {
                val id = b.loadEarlier(threadId, before)
                val status = b.command(id).first { it == null || it.state == CommandState.DONE || it.state == CommandState.FAILED }
                if (status?.state == CommandState.FAILED) {
                    model.note(status.note ?: "The Mac couldn't send older messages.")
                    loadingBefore.value = null
                    return@launch
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                model.report(e)
            }
            // Done (or gone): if nothing older arrived, let it be tapped again.
            delay(2000)
            if (loadingBefore.value == before) loadingBefore.value = null
        }
    }

    val locals = MutableStateFlow<List<LocalSend>>(emptyList())
    private var nextKey = 0L

    private fun markSeen(d: ThreadDetail) {
        if (markSeenGate.shouldSend(d.thread)) {
            // Opening it reads it, as on the Mac. Once per visit.
            viewModelScope.launch { runCatching { model.backend.value?.update(threadId, ThreadChange.MarkSeen) } }
        }
    }

    /**
     * Sends what's typed. It shows straight away under the transcript, then
     * as the backend's waiting row, then as the message itself. [onFailed]
     * is a send the backend never got; [cardBack] is one it got that the
     * runner then refused or that was cancelled, and [wordsBack] puts a
     * refused one's words back in the reply box (AppModel.refused).
     */
    fun send(
        text: String,
        answers: List<AskAnswer> = emptyList(),
        photos: List<PickedPhoto> = emptyList(),
        onSent: () -> Unit = {},
        cardBack: () -> Unit = {},
        wordsBack: Boolean = false,
        onFailed: (String) -> Unit,
    ) {
        val pairingEpoch = model.currentPairingEpoch
        if (model.liveBackend(pairingEpoch) == null) return
        val words = text.trim()
        if (words.isEmpty() && photos.isEmpty()) return
        val key = nextKey++
        // With photos/videos, as the transcript will have it: "[1 picture]" / "[1 video]" for unplaced ones.
        val photoCount = photos.count { !it.isVideo }
        val videoCount = photos.count { it.isVideo }
        val shown = if (photos.isEmpty()) words
            else WaitingSends.mirrored(WaitingSend("", CommandState.PENDING, words, photoCount, 0.0, videoCount.takeIf { it > 0 }))
        locals.update { it + LocalSend(key, shown) }
        viewModelScope.launch {
            try {
                // Up already, as Send waits for them; one that failed gets a fresh try.
                val uploaded = model.upload(photos, pairingEpoch)
                val live = model.liveBackend(pairingEpoch) ?: throw TransportError.Server("Not connected.")
                val id = live.send(threadId, words, answers, uploaded.images, uploaded.videos)
                if (model.currentPairingEpoch != pairingEpoch) {
                    locals.update { list -> list.filterNot { it.key == key } }
                    return@launch
                }
                sent(photos)
                onSent()
                locals.update { list -> list.map { if (it.key == key) it.copy(commandId = id) else it } }
                ownSends += id
                watch(key, id, pairingEpoch) { note ->
                    cardBack()
                    if (note != "Cancelled") model.refused(threadId, id, note, words.takeIf { wordsBack })
                }
            } catch (e: CancellationException) {
                // Left the thread mid-send: not a failure to report.
                throw e
            } catch (e: Exception) {
                locals.update { list -> list.filterNot { it.key == key } }
                if (model.currentPairingEpoch == pairingEpoch) {
                    model.report(e)
                    onFailed(words)
                }
            }
        }
    }

    // Cards. A tapped answer spins until its card goes (the thread's row
    // moves on, or five seconds after it's done), and comes back with why if
    // the runner refuses it, or saying so if the Mac hasn't picked it up.
    // Kept in AppModel.commands, so leaving the thread and coming back doesn't
    // offer the buttons again meanwhile.

    /** The cards being answered, by approval id, and the choice tapped on each. */
    val answering: StateFlow<Map<String, String>> = model.commands.entries.map { pending ->
        pending.entries.mapNotNull { (key, entry) -> if (key is CommandKey.Card && entry.state.locked) key.approvalId to (entry.value ?: "") else null }.toMap()
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), emptyMap())
    /** The card of asks (by its asksSeq) and the done card (by the reply's seq) answered from here. */
    val answeredAsks = MutableStateFlow<Double?>(null)
    val answeredDone = MutableStateFlow<Int?>(null)

    private fun answerCard(cardId: String, choice: String, call: suspend (PhoneBackend) -> String) {
        val b = model.backend.value ?: return
        model.commands.start(CommandKey.Card(cardId), choice, settleMs = 5_000, send = { call(b) }) { state ->
            val failure = state.failure("the runner refused it")
            if (failure != null) model.note("Didn't go through: $failure") else model.said(state, "")
        }
    }

    fun respond(approvalId: String, option: ApprovalOption) =
        answerCard(approvalId, option.wire) { it.respond(threadId, approvalId, option) }

    fun answer(approvalId: String, questions: List<Question>, chosen: Map<Int, Set<String>>, typed: String) {
        val answers = Answers.build(questions, chosen, typed)
        if (answers.isEmpty()) return
        answerCard(approvalId, "answer") { it.answer(threadId, approvalId, answers, Answers.summary(questions, answers)) }
    }

    /** Sealed here to the paired Mac's key; refused if the card's key isn't that one. */
    fun secret(card: PendingApproval.Secret, runnerId: String, value: String?) {
        if (value == null) {
            answerCard(card.id, "decline") { it.secret(threadId, card.id, SecretAnswer.Decline) }
            return
        }
        if (RunnerKeyPins.check(card.key, model.runnerKey(runnerId)) != RunnerKeyPins.Verdict.TRUSTED) {
            model.note("This Mac's key isn't one this phone was paired with. Answer it on the Mac.")
            return
        }
        val sealed = try { SecretSeal.seal(value, card.key, card.id) } catch (e: CancellationException) { throw e } catch (e: Exception) { model.report(e); return }
        answerCard(card.id, "secret") { it.secret(threadId, card.id, SecretAnswer.Sealed(sealed)) }
    }

    /** The picked answers on the card of asks, with anything typed, as the Mac's one message. */
    fun sendAsks(thread: PhoneThread, picks: Map<Int, Int>, extra: String = "", onFailed: (String) -> Unit = {}) {
        val asks = thread.asks ?: return
        val answers = AskAnswer.answers(asks, picks).map { it.second }
        if (answers.isEmpty() && extra.isBlank()) return
        val seq = thread.asksSeq
        answeredAsks.value = seq
        // Refused: the card comes back (unless another's been answered since).
        val back = { answeredAsks.compareAndSet(seq, null); Unit }
        send(AskAnswer.message(asks, picks, extra), answers, cardBack = back, onFailed = { back(); onFailed(extra) })
    }

    /** The ticked follow-ups, then a question about the ones asked about, as the Mac's one message. */
    fun sendFollowUps(followUps: List<String>, explain: List<String>, lastSeq: Int?) {
        if (followUps.isEmpty() && explain.isEmpty()) return
        answeredDone.value = lastSeq
        val back = { answeredDone.compareAndSet(lastSeq, null); Unit }
        send(AskAnswer.followUpMessage(followUps, explain = explain), cardBack = back, onFailed = { back() })
    }

    /**
     * The done card rows being started in new threads from here: a spinner,
     * no more taps, while the command is locked (on its way, as every
     * control's); one that's timed out stops spinning and isn't offered again.
     */
    val carryingOn: StateFlow<Set<CarryOnRow>> = model.commands.entries.map { pending ->
        pending.mapNotNullTo(HashSet()) { (key, entry) ->
            (key as? CommandKey.CarryOn)?.takeIf { it.threadId == threadId && entry.state.locked }?.row
        }
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), emptySet())

    /** A follow-up started in a new thread: that thread's id, if the runner named it, for the snackbar's Open. */
    val carriedOn = MutableSharedFlow<String?>(extraBufferCapacity = 4)

    /**
     * The done card rows started from here, with the new thread each went
     * to if the runner named it (CarryOnOffer): its menu opens that thread
     * rather than starting another. Only the card that's up keeps them.
     */
    val carried = MutableStateFlow<Map<CarryOnRow, String?>>(emptyMap())

    /** A new done card is up: the rows started from the old ones go. */
    fun keepCarriedFor(card: Int?) = carried.update { rows -> rows.filterKeys { it.card == card } }

    /**
     * Starts a done card row in a new thread of its own (API 166), staying
     * here: the row's own words, which the runner checks are still on the
     * card. False if one for that row is already on its way. [failed] hears
     * a start that failed (not one that timed out, which may well have
     * gone), to put the row's picks back.
     */
    fun carryOn(row: CarryOnRow, failed: () -> Unit): Boolean {
        val b = model.backend.value ?: return false
        // Let go once done: the snackbar says so, and the row's menu opens the new thread.
        return model.commands.start(CommandKey.CarryOn(threadId, row), row.text, settleMs = 0, send = { b.carryOn(threadId, row.index, row.text) }) { state ->
            when (state) {
                is PendingCommand.Done -> {
                    val made = state.result?.threadId?.takeIf { it.isNotEmpty() }
                    carried.update { it + (row to made) }
                    carriedOn.tryEmit(made)
                }
                is PendingCommand.Failed -> {
                    carried.update { it - row }
                    failed()
                    model.said(state, "The runner couldn't start that thread.")
                }
                // The backend has it: it may yet start, so it isn't offered again.
                is PendingCommand.TimedOut -> {
                    if (state.id != null) carried.update { if (row in it) it else it + (row to null) }
                    model.said(state, "The runner couldn't start that thread.")
                }
                else -> Unit
            }
        }
    }

    /**
     * Until the runner has it, then until it's done: [refused] gets the note
     * of a send that failed, whether before the runner took it or after (a
     * photo it couldn't fetch, the thread gone), as the iPhone's settle().
     */
    private suspend fun watch(key: Long, commandId: String, pairingEpoch: Int, refused: (note: String?) -> Unit) {
        val first = commandUntil(commandId, pairingEpoch) { it.state != CommandState.PENDING }
        // The waiting list or the transcript has it by now.
        if (first != null && first.state != CommandState.FAILED) delay(1500)
        locals.update { list -> list.filterNot { it.key == key } }
        val last = if (first?.state == CommandState.TAKEN) {
            commandUntil(commandId, pairingEpoch) { it.state == CommandState.DONE || it.state == CommandState.FAILED }
        } else first
        if (last?.state == CommandState.FAILED) refused(last.note)
    }

    /** Sends from this page, which its own [watch] follows to the end. */
    private val ownSends = HashSet<String>()
    /** The waiting list last seen, and the pairing it was for (followWaiting). */
    private var waitingSeen: Pair<Int, List<WaitingSend>>? = null

    /**
     * While the page is up: a send that leaves the waiting list is read once
     * more for how it ended (the iPhone's followWaiting and settle). One the
     * runner took and then refused says why and gives its words back. This
     * is for sends no watch of this page follows: made before it opened (the
     * thread left and opened again mid-send). A cancel from here ends as
     * "Cancelled", which says nothing; one that lost the race to the runner
     * is a refusal like any other.
     */
    suspend fun followWaiting(): Nothing {
        waiting.collect { list ->
            val pairingEpoch = model.currentPairingEpoch
            val left = waitingSeen?.takeIf { it.first == pairingEpoch }?.second.orEmpty().filter { old ->
                list.none { it.commandId == old.commandId } && old.commandId !in ownSends
            }
            waitingSeen = pairingEpoch to list
            // On the page's own scope: the page going out of sight mid-read mustn't lose it.
            for (send in left) viewModelScope.launch {
                val status = commandUntil(send.commandId, pairingEpoch) { it.state == CommandState.DONE || it.state == CommandState.FAILED }
                if (status?.state == CommandState.FAILED && status.note != "Cancelled") model.refused(threadId, send.commandId, status.note, send.text)
            }
        }
    }

    /** The command's first status that [until] takes, or null once it's gone, unpaired or unreadable. */
    private suspend fun commandUntil(commandId: String, pairingEpoch: Int, until: (CommandStatus) -> Boolean): CommandStatus? = try {
        model.backend.flatMapLatest { b ->
            if (b == null || model.currentPairingEpoch != pairingEpoch) flowOf(null)
            else b.command(commandId).retryWhen { cause, _ -> cause !is TransportError.Unauthorized && run { delay(2000); true } }
        }.first { it == null || until(it) }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }

    val cancelling = MutableStateFlow<Set<String>>(emptySet())

    /** Takes a waiting message back; its words go back in the box. */
    fun cancel(send: WaitingSend, giveBack: (String) -> Unit) {
        val b = model.backend.value ?: return
        if (send.commandId in cancelling.value) return
        cancelling.update { it + send.commandId }
        viewModelScope.launch {
            try {
                if (b.cancel(send.commandId)) {
                    locals.update { list -> list.filterNot { it.commandId == send.commandId } }
                    giveBack(send.text)
                } else {
                    model.note("Too late to cancel: it's already gone to the Mac.")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                model.report(e)
            } finally {
                cancelling.update { it - send.commandId }
            }
        }
    }

    companion object {
        const val FIRST_PAGE = 80
        const val MORE_PER_PAGE = 200
    }
}
