package com.mikerosoft.threadbear.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.border
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.mikerosoft.threadbear.android.AppModel
import com.mikerosoft.threadbear.android.LocalModel
import com.mikerosoft.threadbear.android.LocalSend
import com.mikerosoft.threadbear.android.LocalSnackbar
import com.mikerosoft.threadbear.android.knows
import com.mikerosoft.threadbear.android.Push
import com.mikerosoft.threadbear.android.Loaded
import com.mikerosoft.threadbear.android.ThreadExtras
import com.mikerosoft.threadbear.android.ThreadViewModel
import com.mikerosoft.threadbear.android.knownThread
import com.mikerosoft.threadbear.kit.ApprovalOption
import com.mikerosoft.threadbear.kit.BackendApi
import com.mikerosoft.threadbear.kit.CarryOnOffer
import com.mikerosoft.threadbear.kit.CarryOnRow
import com.mikerosoft.threadbear.kit.DoneCardPicks
import com.mikerosoft.threadbear.kit.PhoneRunner
import com.mikerosoft.threadbear.kit.CardMentions
import com.mikerosoft.threadbear.kit.FoldedMessage
import com.mikerosoft.threadbear.kit.Hibernate
import com.mikerosoft.threadbear.kit.LabReviewText
import com.mikerosoft.threadbear.kit.MessageImage
import com.mikerosoft.threadbear.kit.NoteButton
import com.mikerosoft.threadbear.kit.PendingApproval
import com.mikerosoft.threadbear.kit.PhoneMessage
import com.mikerosoft.threadbear.kit.PhoneSection
import com.mikerosoft.threadbear.kit.PhoneThread
import com.mikerosoft.threadbear.kit.Plans
import com.mikerosoft.threadbear.kit.Role
import com.mikerosoft.threadbear.kit.SlashPalette
import com.mikerosoft.threadbear.kit.ThreadChange
import com.mikerosoft.threadbear.kit.ThreadItem
import com.mikerosoft.threadbear.kit.ThreadLinks
import com.mikerosoft.threadbear.kit.ThreadPictures
import com.mikerosoft.threadbear.kit.ThreadStatus
import com.mikerosoft.threadbear.kit.Turns
import com.mikerosoft.threadbear.kit.WaitingSend
import com.mikerosoft.threadbear.kit.WaitingSends
import java.time.Instant
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ThreadScreen(threadId: String, back: () -> Unit, open: (String) -> Unit) {
    val model = LocalModel.current
    val vm: ThreadViewModel = viewModel(key = threadId) { ThreadViewModel(model, threadId) }
    val loaded by vm.loaded.collectAsStateWithLifecycle()
    val runners by model.runners.collectAsStateWithLifecycle()
    val accounts by model.accounts.collectAsStateWithLifecycle()
    // The reply's words and photos (Composer.kt).
    val box = rememberPhotoBox("photoBox:$threadId")
    // Refused sends: this page checks those it didn't send itself (followWaiting)
    // while it's in sight, as the other lists are (collectAsStateWithLifecycle),
    // and takes back a refused one's words only while it's the page in front
    // (resumed): one sliding out, or under another, stays started a while.
    val life = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(vm, life) {
        life.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) { vm.followWaiting() }
    }
    LaunchedEffect(life) {
        life.repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.RESUMED) {
            model.refusedWords.collect { all ->
                val words = all[threadId] ?: return@collect
                model.refusedWords.update { it - threadId }
                if (box.isEmpty) box.text.setTextAndPlaceCursorAtEnd(words)
            }
        }
    }
    val rawThread = (loaded as? Loaded.Here)?.detail?.thread
    val pending by model.commands.entries.collectAsStateWithLifecycle()
    val thread = rawThread?.let { model.shown(it, pending) }
    val gate = rememberLinkGate()
    val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
    var pickerOpen by remember { mutableStateOf(false) }
    // A design review open over the thread: its id, or "" for the list (backend API 86).
    var reviewShown by remember { mutableStateOf<String?>(null) }
    val reviewDrafts = remember { mutableStateMapOf<String, com.mikerosoft.threadbear.kit.DesignReviewDraft>() }
    val openReview = { id: String ->
        if (model.apiVersion >= BackendApi.DESIGN_REVIEWS) reviewShown = id else model.note("That review opens on the Mac.")
    }

    LaunchedEffect(thread?.isBusy) { if (thread?.isBusy == false) model.stopped(threadId) }

    // Every thread opened from the transcript (a thread: link, a chip, a reply
    // button) comes here, and its id from content: only one that can be a
    // thread's id becomes a route, the same rule as a notification's, as
    // "thread:a/b" made a route the navigation threw on (Codex review, 11 Nov).
    val push = remember(open) { { id: String -> Push.validThreadId(id)?.let(open) ?: model.note("That isn't a thread on this phone.") } }
    // A done card follow-up started in a new thread: say so here, with a way
    // to open it, and stay on this one (he may start two or three).
    val snackbar = LocalSnackbar.current
    LaunchedEffect(vm, push) {
        vm.carriedOn.collect { id ->
            launch {
                val opened = snackbar.showSnackbar("Started a new thread", actionLabel = id?.let { "Open" }, duration = SnackbarDuration.Short)
                if (opened == SnackbarResult.ActionPerformed && id != null) {
                    if (model.knows(id)) push(id) else model.note("That thread isn't on this phone yet.")
                }
            }
        }
    }
    val pickerContext = thread?.let { model.modelPickerContext(it, runners, accounts) }
    val canChangeModel = model.canChangeThreadSettings
    CompositionLocalProvider(LocalPushThread provides push, LocalButtonThread provides threadId) {
    Scaffold(
        snackbarHost = { SnackbarHost(LocalSnackbar.current) },
        topBar = { ThreadBar(thread, back) { openReview("") } },
        bottomBar = {
            if (thread != null) Column {
                OverTheBox(
                    thread = thread,
                    draft = box.text.text.toString(),
                    gate = gate,
                    modelContext = pickerContext,
                    modelPending = model.changingSettings(threadId, pending),
                    canChangeModel = canChangeModel,
                    onTapModel = {
                        keyboard?.hide()
                        pickerOpen = true
                    },
                ) { box.text.setTextAndPlaceCursorAtEnd(it) }
                val offline = model.offlineRunner(thread)
                Composer(
                    box = box,
                    placeholder = when {
                        offline != null -> "$offline is offline, this will wait"
                        thread.isBusy -> "Steer the agent"
                        else -> "Reply"
                    },
                    running = thread.isBusy,
                    canStop = model.apiVersion >= BackendApi.STOP,
                    stopping = model.stopping(threadId, pending),
                    onSend = send@{ message, photos ->
                        // A second tap before Send hides: the box is empty by then.
                        if (box.isEmpty) return@send
                        // Cleared at once, as the message shows below as it goes;
                        // a send that fails puts it all back if nothing's been typed since.
                        val typed = box.text.text.toString()
                        box.clear()
                        // Refused after it went: the words come back, as the iPhone's.
                        vm.send(message, photos = photos, wordsBack = true) {
                            if (box.isEmpty) box.restore(typed, photos) else photos.forEach { it.abandon() }
                        }
                    },
                    onStop = { model.stop(threadId) },
                )
            }
        },
    ) { inner ->
        when (val l = loaded) {
            Loaded.Loading -> Box(Modifier.padding(inner).fillMaxWidth()) {
                LinearProgressIndicator(Modifier.fillMaxWidth().height(1.dp), color = MaterialTheme.colorScheme.outline)
            }
            Loaded.Gone -> Box(Modifier.padding(inner).fillMaxSize(), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("This thread's gone", style = MaterialTheme.typography.titleMedium)
                    Text("It may have been deleted on the Mac.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            is Loaded.Here -> Transcript(
                vm, l.detail.thread, l.detail.messages, inner, back, gate, openReview,
                // An Out of note's Move to… opens the composer's own picker, when its chip would.
                pickModel = if (pickerContext != null && canChangeModel) ({ keyboard?.hide(); pickerOpen = true }) else null,
            ) { if (box.isEmpty) box.text.setTextAndPlaceCursorAtEnd(it) }
        }
    }
    }
    if (pickerOpen && pickerContext != null && canChangeModel) {
        ModelPickerSheet(
            context = pickerContext,
            starredModels = model.starredModels,
            onToggleStar = { prov, id -> model.toggleStarredModel(prov, id) },
            onDismiss = { pickerOpen = false },
            onPickModel = { row, column, pickedProvider ->
                pickerContext.changeForPickingModel(row, column, pickedProvider)?.let {
                    model.updateSettings(threadId, it)
                }
            },
            onPickEffort = { level ->
                pickerContext.changeForEffort(level)?.let {
                    model.updateSettings(threadId, it)
                }
            },
            onPickLogin = { pickedAccountId, column ->
                pickerContext.changeForLogin(pickedAccountId, column)?.let {
                    model.updateSettings(threadId, it)
                }
            },
        )
    }
    LinkGateDialog(gate)
    reviewShown?.let { id -> DesignReviewsDialog(threadId, id, reviewDrafts) { reviewShown = null } }
}

/**
 * Over the reply box: the slash palette while what's typed is a command
 * being typed, and the horizontal chip row with the thread's ModelChip
 * and patch link buttons, as the iPhone stacks them over its composer.
 */
@Composable
private fun OverTheBox(
    thread: PhoneThread,
    draft: String,
    gate: LinkGate,
    modelContext: com.mikerosoft.threadbear.kit.ModelPickerContext?,
    modelPending: Boolean,
    canChangeModel: Boolean,
    onTapModel: () -> Unit,
    fill: (String) -> Unit,
) {
    val model = LocalModel.current
    val extras = ThreadExtras.of(model, LocalContext.current)
    Column(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.background), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        val query = SlashPalette.query(draft)
        if (query != null && extras.canUseSlashCommands) {
            SlashPaletteList(thread.threadId, thread.provider, query) { command ->
                fill(SlashPalette.fill(command, forArguments = !command.argumentHint.isNullOrBlank()))
            }
        }
        val chipContext = modelContext?.takeIf { canChangeModel || it.effectiveModel != null }
        val hasLinks = thread.links.orEmpty().any { it.page != null }
        if (chipContext != null || hasLinks) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .horizontalScroll(androidx.compose.foundation.rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (chipContext != null) {
                    ModelChip(
                        context = chipContext,
                        pending = modelPending,
                        interactive = canChangeModel,
                        onClick = onTapModel,
                    )
                }
                if (hasLinks) {
                    LinkChipButtons(thread.links.orEmpty()) { gate.decide(it) }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ThreadBar(thread: PhoneThread?, back: () -> Unit, reviews: () -> Unit) {
    val model = LocalModel.current
    val context = LocalContext.current
    var menu by remember { mutableStateOf(false) }
    var hibernate by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    var sharing by remember { mutableStateOf(false) }
    // The thread with the changes tapped here on top, so the menu says Remove
    // Star (or Wake) at once rather than after the runner's done it.
    val pending by model.commands.entries.collectAsStateWithLifecycle()
    val thread = thread?.let { model.shown(it, pending) }
    val projects by model.projects.collectAsStateWithLifecycle()
    if (renaming && thread != null) RenameDialog(thread) { renaming = false }
    if (sharing && thread != null) ShareThreadSheet(thread) { sharing = false }
    TopAppBar(
        navigationIcon = { IconButton(onClick = back) { Icon(Line.Back, "Back", Modifier.size(22.dp)) } },
        title = {
            if (thread != null) Row(verticalAlignment = Alignment.CenterVertically) {
                val ref = thread.projects?.firstOrNull()
                ProjectTile(ref?.let { r -> projects.firstOrNull { it.runnerId == thread.runnerId && it.id == r.id } }, ref?.title ?: thread.folderName, 26.dp)
                Spacer(Modifier.width(10.dp))
                Text(model.title(thread, pending), style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        },
        actions = {
            // The pending design reviews, as the iPhone's Reviews button (backend API 86).
            if (thread != null && model.apiVersion >= BackendApi.DESIGN_REVIEWS && (thread.pendingReviews ?: 0.0) > 0) {
                IconButton(onClick = reviews) { Icon(Line.Gallery, "Reviews", Modifier.size(20.dp)) }
            }
            if (thread != null) Box {
                IconButton(onClick = { menu = true }) { Icon(Line.More, "More", Modifier.size(20.dp)) }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    if (thread.archivedAt != null) {
                        MenuItem("Back to the inbox", Line.Inbox) { menu = false; model.change(thread.threadId, ThreadChange.Unarchive) }
                    } else {
                        val asleep = thread.snoozedUntil != null || thread.snoozedUntilRestart == true
                        if (asleep) {
                            MenuItem("Wake", Line.Sun) { menu = false; model.change(thread.threadId, ThreadChange.Wake) }
                        } else {
                            MenuItem("Hibernate…", Line.Moon) { menu = false; hibernate = true }
                        }
                        MenuItem("Archive", Line.Archive) { menu = false; model.change(thread.threadId, ThreadChange.Archive); back() }
                        val starred = thread.starredAt != null
                        if (model.apiVersion >= BackendApi.STARS) {
                            MenuItem(if (starred) "Remove Star" else "Star", if (starred) Line.StarFilled else Line.Star) {
                                menu = false; model.change(thread.threadId, ThreadChange.Star(!starred))
                            }
                        }
                    }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    MenuItem("Rename…", Line.Pencil) { menu = false; renaming = true }
                    // To point another thread at this one: pasted into a message
                    // here or on the Mac, it goes in as a link to it.
                    MenuItem("Copy Thread ID", Line.Copy) {
                        menu = false
                        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        clipboard.setPrimaryClip(ClipData.newPlainText("Thread ID", thread.threadId))
                    }
                    // Sharing by link, as the website's Share button (backend API 8).
                    if (model.apiVersion >= BackendApi.SHARING) {
                        MenuItem(if (thread.share?.byLink == true) "Shared by link…" else "Share…", Line.Share) { menu = false; sharing = true }
                    }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    Info(Line.Folder, thread.cwd)
                    Info(Line.Paw, listOfNotNull(thread.accountId, thread.model).joinToString(" · "))
                    thread.costUsd?.takeIf { it > 0 }?.let { Info(Line.Zap, "$%.2f so far".format(it)) }
                }
                DropdownMenu(expanded = hibernate, onDismissRequest = { hibernate = false }) {
                    for (p in Hibernate.presets(Instant.now())) {
                        MenuItem(p.title, Line.Moon) { hibernate = false; model.change(thread.threadId, ThreadChange.Snooze(p.date)); back() }
                    }
                    MenuItem("Until the runner restarts", Line.Moon) {
                        hibernate = false; model.change(thread.threadId, ThreadChange.SnoozeUntilRestart); back()
                    }
                }
            }
        },
        colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
    )
}

@Composable
private fun MenuItem(text: String, icon: androidx.compose.ui.graphics.vector.ImageVector, onClick: () -> Unit) {
    DropdownMenuItem(text = { Text(text) }, leadingIcon = { Icon(icon, null, Modifier.size(18.dp)) }, onClick = onClick)
}

/** A line of what the thread is, under the menu's actions: not something to tap. */
@Composable
private fun Info(icon: androidx.compose.ui.graphics.vector.ImageVector, text: String) {
    DropdownMenuItem(
        text = { Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) },
        leadingIcon = { Icon(icon, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant) },
        onClick = {}, enabled = false,
    )
}

/** One row of the transcript, bottom first (the list is drawn upside down so it sits on the newest). */
private sealed class Row_ {
    abstract val key: String
    data class Item(val item: ThreadItem) : Row_() { override val key get() = "i:${item.id}" }
    data class Pinned(val image: MessageImage) : Row_() { override val key get() = "p:${image.seq}:${image.url}" }
    data class Waiting(val send: WaitingSend, val says: Boolean) : Row_() { override val key get() = "w:${send.commandId}" }
    data class Local(val send: LocalSend) : Row_() { override val key get() = "l:${send.key}" }
    data object Card : Row_() { override val key get() = "card" }
    data object Earlier : Row_() { override val key get() = "earlier" }
}

@Composable
private fun Transcript(
    vm: ThreadViewModel,
    thread: PhoneThread,
    threadMessages: List<PhoneMessage>,
    inner: PaddingValues,
    leave: () -> Unit,
    gate: LinkGate,
    openReview: (String) -> Unit,
    pickModel: (() -> Unit)?,
    giveBack: (String) -> Unit,
) {
    val model = LocalModel.current
    val extras = ThreadExtras.of(model, LocalContext.current)
    val push = LocalPushThread.current
    val page by vm.page.collectAsStateWithLifecycle()
    LaunchedEffect(page) { page?.let(vm::takeLive) }
    val history by vm.history.collectAsStateWithLifecycle()
    val late by vm.lateImages.collectAsStateWithLifecycle()
    LaunchedEffect(late) { vm.takeLateImages(late) }
    val loadingChunk by vm.loadingChunk.collectAsStateWithLifecycle()
    val loadingBefore by vm.loadingBefore.collectAsStateWithLifecycle()
    val waiting by vm.waiting.collectAsStateWithLifecycle()
    val locals by vm.locals.collectAsStateWithLifecycle()
    val cancelling by vm.cancelling.collectAsStateWithLifecycle()
    val answering by vm.answering.collectAsStateWithLifecycle()
    val runners by model.runners.collectAsStateWithLifecycle()
    val now = rememberNow(1000)

    // From API 2 the history (the live page, tool lines too, with older
    // chunks before it); until it arrives, and on an older backend,
    // phone:thread's messages.
    val h = history
    val messages = h?.messages ?: threadMessages
    val keepTurn = remember(thread.status, thread.needs, thread.cardTurn, thread.review, messages) {
        when (thread.status) {
            ThreadStatus.ERROR, ThreadStatus.STOPPED, ThreadStatus.WAITING ->
                messages.lastOrNull { it.role != Role.NOTE }?.turn
            else ->
                if (thread.needs == "you" || thread.review?.findings?.any { it.outcome == "left" } == true) {
                    thread.cardTurn ?: messages.lastOrNull { it.role != Role.NOTE }?.turn
                } else {
                    null
                }
        }
    }
    val items = remember(messages, thread.isBusy, keepTurn) { Turns.fold(messages, thread.isBusy, keepTurn) }
    val pictures = remember(h) { ThreadPictures(h?.images.orEmpty()) }
    val pins = remember(pictures, items) { pictures.pinned(items) }
    // Another lab's review goes over its turn's reply, as on the Mac (backend API 76).
    val reviewAt = remember(thread.review, thread.cardTurn, messages, items) { thread.review?.let { LabReviewText.replySeq(messages, thread.cardTurn, items) } }
    val paged = h != null
    val canLoadMore = if (h != null) h.hasMore else thread.hasEarlier(threadMessages.firstOrNull()?.seq)
    val loadingMore = if (paged) loadingChunk else loadingBefore != null && loadingBefore == threadMessages.firstOrNull()?.seq
    val loadMore = { if (paged) vm.loadChunk() else vm.loadEarlier(threadMessages.firstOrNull()?.seq) }
    val offline = remember(runners, thread.runnerId, now) { WaitingSends.offlineRunner(thread.runnerId, runners, now) }
    val macAsleep = runners.isNotEmpty() && runners.none { it.isOnline(now) }
    val opening = remember(messages, canLoadMore) { FoldedMessage.opening(messages, canLoadMore) }
    val shown = remember(waiting, messages) { WaitingSends.shown(waiting, messages) }
    val listed = shown.map { it.commandId }.toSet()
    val pendingLocals = locals.filter { it.commandId == null || it.commandId !in listed }

    var workLink by remember { mutableStateOf<ThreadLinks.Hit?>(null) }
    var planShown by remember { mutableStateOf<PhoneMessage?>(null) }

    /**
     * A link in a message. A work: link opens the turn's working over the
     * thread with the step lit; a thread: link opens that thread on top of
     * this one; a review opens its board (on a backend before API 86 it says
     * it opens on the Mac rather than doing nothing); anything else goes
     * through the link gate.
     */
    fun follow(url: String, seq: Int?) {
        when (val target = ThreadLinks.target(url)) {
            null -> {
                // A relative link (`[plan](shorts-plan/candidates.md)`) is a
                // file in the thread's folder on the Mac; the phone can't open it.
                if (!Regex("^[A-Za-z][A-Za-z0-9+.-]*:").containsMatchIn(url) || url.startsWith("file:", ignoreCase = true)) {
                    model.note("That file opens on the Mac.")
                } else {
                    gate.decide(url)
                }
            }
            // Agents may give only the start of the id.
            is ThreadLinks.Target.Thread -> push(model.inbox.value?.firstOrNull { it.threadId.startsWith(target.id) }?.threadId ?: target.id)
            is ThreadLinks.Target.Review -> openReview(target.id)
            is ThreadLinks.Target.Button -> {
                // One partway through a line, drawn as a link. An id the row doesn't carry is just its words.
                val button = messages.firstOrNull { it.seq == seq }?.buttons?.firstOrNull { it.id == target.id } ?: return
                extras.tap(button, thread.threadId, push)
            }
            is ThreadLinks.Target.Step -> workLink = ThreadLinks.find(target.quote, seq, items) ?: return
        }
    }

    val rows = remember(items, shown, pendingLocals, canLoadMore, pins) {
        buildList {
            add(Row_.Card)
            pendingLocals.reversed().forEach { add(Row_.Local(it)) }
            shown.reversed().forEachIndexed { i, s -> add(Row_.Waiting(s, says = i == 0)) }
            pins.trailing.reversed().forEach { add(Row_.Pinned(it)) }
            items.reversed().forEach { add(Row_.Item(it)) }
            if (canLoadMore) add(Row_.Earlier)
        }
    }
    val state = rememberLazyListState()
    val lastSeq = messages.lastOrNull()?.seq
    LaunchedEffect(lastSeq, pendingLocals.size) {
        if (state.firstVisibleItemIndex <= 2) state.animateScrollToItem(0)
    }

    // A note's Wake now or Should've shown me goes from the thread as shown
    // here, so a tap takes its button away at once (and back if refused).
    // Move to… opens the composer's model picker, whose pick moves the
    // thread as the chip's does.
    val changing by model.commands.entries.collectAsStateWithLifecycle()
    val asShown = model.shown(thread, changing)
    val lastSleep = remember(messages) { NoteButton.lastSleepNote(messages) }
    val api = model.apiVersion
    val canPickModel = pickModel != null
    val latestPickModel by rememberUpdatedState(pickModel)
    val noteActions = remember(asShown, lastSleep, api, canPickModel) {
        NoteActions(
            buttons = { m, view -> NoteButton.of(view, m.seq, asShown, lastSleep, api, java.time.Instant.now(), canPickModel) },
            press = { button ->
                val change = button.change
                if (change != null) model.change(asShown.threadId, change) else latestPickModel?.invoke()
            },
        )
    }

    CompositionLocalProvider(
        LocalThreadLink provides ::follow,
        LocalThreadPictures provides pictures,
        LocalOpenPlan provides { planShown = it },
        LocalOpeningMessage provides opening,
        LocalNoteActions provides noteActions,
    ) {
        PageSwipes(back = leave) {
            LazyColumn(
                state = state,
                reverseLayout = true,
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = inner.calculateTopPadding() + 8.dp, bottom = inner.calculateBottomPadding() + 12.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.Bottom),
            ) {
                items(rows, key = { it.key }) { row ->
                    when (row) {
                        Row_.Card -> StatusCard(vm, thread, messages, pendingLocals.isEmpty() && shown.isEmpty(), h != null, leave)
                        is Row_.Local -> WaitingMessageView(row.send.text, null, offline, says = true, cancelling = false, cancel = null)
                        is Row_.Waiting -> WaitingMessageView(
                            WaitingSends.mirrored(row.send), row.send, offline, says = row.says,
                            cancelling = row.send.commandId in cancelling,
                            cancel = { vm.cancel(row.send, giveBack) },
                        )
                        is Row_.Pinned -> PinnedPicture(row.image)
                        is Row_.Item -> ItemView(
                            row.item, pins.under,
                            review = thread.review.takeIf { (row.item as? ThreadItem.Message)?.message?.seq == reviewAt },
                            unread = (row.item as? ThreadItem.Reply)?.let { Turns.replyUnread(it.message, messages) } == true,
                        )
                        Row_.Earlier -> {
                            EarlierButton(loadingMore, waitingForMac = !paged && macAsleep, load = loadMore)
                            // Scrolling up to it loads by itself, like any chat. Not on a
                            // short thread, where it's on screen at once and nobody asked.
                            // Rows, not messages: one long finished turn is dozens of
                            // messages folded into a line.
                            LaunchedEffect(Unit) { if (items.size >= 20) loadMore() }
                        }
                    }
                }
            }
        }
    }

    workLink?.let { hit ->
        CompositionLocalProvider(LocalThreadPictures provides pictures, LocalThreadLink provides ::follow) {
            WorkingSheet(hit) { workLink = null }
        }
    }
    planShown?.let { plan ->
        val pending = thread.pendingApproval
        // Go ahead only on the card that waits on this very plan, when it can be allowed from here.
        val waitsOnIt = Plans.plan(pending, messages)?.seq == plan.seq
        val approvalId = if (waitsOnIt && Plans.canGoAhead(pending)) pending?.id else null
        CompositionLocalProvider(LocalThreadPictures provides pictures, LocalThreadLink provides ::follow) {
            PlanSheet(
                plan, approvalId,
                approving = approvalId != null && approvalId in answering,
                canSendBack = Plans.canSendBack(plan, pending, messages),
                goAhead = { vm.respond(it, ApprovalOption.ALLOW) },
                sendBack = { text, done -> vm.send(text, onSent = { done(true) }, onFailed = { done(false) }) },
            ) { planShown = null }
        }
    }
}

/**
 * Below the newest message: what the thread is doing, or the card waiting on
 * Mike, then a running council's stage bar, just above the message box as on
 * the Mac and the iPhone.
 */
@Composable
private fun StatusCard(vm: ThreadViewModel, thread: PhoneThread, messages: List<PhoneMessage>, nothingOnItsWay: Boolean, live: Boolean, leave: () -> Unit) {
    Column {
        StatusCardBody(vm, thread, messages, nothingOnItsWay, live, leave)
        thread.council?.takeIf { thread.archivedAt == null }?.let { council ->
            Spacer(Modifier.height(10.dp))
            CouncilBar(council) { press, failed -> vm.send(press.command, onFailed = { failed() }) }
        }
    }
}

@Composable
private fun StatusCardBody(vm: ThreadViewModel, thread: PhoneThread, messages: List<PhoneMessage>, nothingOnItsWay: Boolean, live: Boolean, leave: () -> Unit) {
    val model = LocalModel.current
    val signals = LocalSignals.current
    val colors = MaterialTheme.colorScheme
    val answering by vm.answering.collectAsStateWithLifecycle()
    val answeredAsks by vm.answeredAsks.collectAsStateWithLifecycle()
    val answeredDone by vm.answeredDone.collectAsStateWithLifecycle()
    val pending = thread.pendingApproval
    // The choice tapped on this card, spinning until it goes.
    fun tapped(id: String) = answering[id]
    // Past notes: a follow-up started in a new thread notes it here, which mustn't clear the done card's ticks.
    val lastSeq = Turns.doneCardSeq(messages)
    val asks = thread.asks.orEmpty()
    // Whenever there are some, as the iPhone and the Mac: the runner sends them
    // while sub-agents still work (needs isn't "you" yet), and they stay on a
    // thread put away or with every ask ticked.
    val showsAsks = asks.isNotEmpty() && nothingOnItsWay && answeredAsks != thread.asksSeq
    // Waiting on its own work isn't done, as on the Mac.
    val done = thread.status == ThreadStatus.IDLE && !thread.needsYou && thread.archivedAt == null && !thread.jobGoing &&
        thread.waitState?.section != PhoneSection.RUNNING &&
        Turns.lastShown(messages)?.role == Role.ASSISTANT && nothingOnItsWay && answeredDone != lastSeq
    val plan = remember(pending, messages) { Plans.plan(pending, messages) }
    // CardDrafts: what's picked or typed on a card is saveable, as the card is a
    // row of the transcript's lazy list (which forgets plain state once it
    // scrolls out of sight) and a rotation makes the screen again; each kept
    // with the card it's for, as a saveable's own inputs don't check what's
    // restored. The asks and done cards' are kept out here, so they outlive the
    // card hiding while its answer goes, and are there if it's refused.
    // Read when they're used, not when drawn: a one-ask card picks and sends in one tap.
    var picksFor by rememberSaveable { mutableStateOf<Pair<Double?, Map<Int, Int>>>(null to emptyMap()) }
    fun picks() = picksFor.second.takeIf { picksFor.first == thread.asksSeq } ?: emptyMap()
    var noteFor by rememberSaveable { mutableStateOf<Pair<Double?, String>>(null to "") }
    fun note() = noteFor.second.takeIf { noteFor.first == thread.asksSeq } ?: ""
    val doneCard = lastSeq to thread.nextPick
    var tickedFor by rememberSaveable { mutableStateOf<Pair<Pair<Int?, String?>, Set<Int>>>(doneCard to emptySet()) }
    fun ticked() = tickedFor.second.takeIf { tickedFor.first == doneCard } ?: emptySet()
    var explainedFor by rememberSaveable { mutableStateOf<Pair<Pair<Int?, String?>, Set<Int>>>(doneCard to emptySet()) }
    fun explained() = explainedFor.second.takeIf { explainedFor.first == doneCard } ?: emptySet()
    val carrying by vm.carryingOn.collectAsStateWithLifecycle()
    val carried by vm.carried.collectAsStateWithLifecycle()
    // Rows started from any device, by the notes they left.
    val started = remember(thread.next, messages, lastSeq) { Turns.startedRows(thread.next.orEmpty(), messages, lastSeq) }
    // Read by a start's late failure: it puts picks back only on the card it was started from.
    val currentCard by rememberUpdatedState(doneCard)
    LaunchedEffect(lastSeq) { vm.keepCarriedFor(lastSeq) }
    val runners by model.runners.collectAsStateWithLifecycle()
    val push = LocalPushThread.current
    when {
        pending is PendingApproval.Approval && plan != null -> PlanApprovalCard(pending, plan, tapped(pending.id)) { vm.respond(pending.id, it) }
        pending is PendingApproval.Approval -> ApprovalCard(pending, tapped(pending.id)) { vm.respond(pending.id, it) }
        // Keyed by the card (CardDrafts); it stays up while its answer goes.
        pending is PendingApproval.Questions -> androidx.compose.runtime.key(pending.id) {
            QuestionCard(pending, tapped(pending.id)) { chosen, typed -> vm.answer(pending.id, pending.questions, chosen, typed) }
        }
        pending is PendingApproval.Secret -> SecretCard(
            pending,
            com.mikerosoft.threadbear.kit.RunnerKeyPins.check(pending.key, model.runnerKey(thread.runnerId)),
            tapped(pending.id),
        ) { vm.secret(pending, thread.runnerId, it) }
        // A kind this build doesn't know.
        pending is PendingApproval.Other -> CardFrame(signals.needsYou) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Line.Laptop, null, Modifier.size(16.dp), tint = colors.onSurfaceVariant)
                Spacer(Modifier.width(8.dp))
                Text("Answer this on the Mac.", style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
            }
        }
        // Its own id per status, so the seconds start again when a stopped one runs.
        thread.isBusy || (thread.jobGoing && !showsAsks) -> androidx.compose.runtime.key(thread.status == ThreadStatus.RUNNING) { WorkingLine(thread.working, if (thread.isBusy) thread.turnStart() ?: (if (live) Turns.liveStart(messages) else null) else null) }
        // A finished turn's card shows while its sub-agents still work, with
        // their line above it (the working line alone hid it, ThreadView.swift).
        showsAsks -> Column {
            thread.working?.let { WorkingLine(it) }
            AsksCard(
                asks, picks(), busy = answeredAsks == thread.asksSeq,
                pick = { i, c -> picksFor = thread.asksSeq to picks().let { if (c == null) it - i else it + (i to c) } },
                send = { vm.sendAsks(thread, picks(), note()) },
                // The card's Add details box: kept if the send's refused, as the card comes back.
                note = note(), onNote = { noteFor = thread.asksSeq to it },
            )
        }
        thread.status == ThreadStatus.ERROR -> Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Line.Alert, null, Modifier.size(16.dp), tint = signals.failed)
            Spacer(Modifier.width(8.dp))
            Text(
                if (thread.waitingForNetwork != null) "Lost the connection. It carries on by itself." else "The last turn failed. Send a message to try again.",
                style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant,
            )
        }
        done -> DoneCard(
            thread.next.orEmpty(), ticked(), busy = answeredDone == lastSeq,
            nextPick = thread.nextPick, nextSuggested = thread.nextSuggestedIndex,
            looseEnds = thread.looseEnds.orEmpty(), openThread = LocalPushThread.current,
            tick = { i ->
                val now = ticked()
                tickedFor = doneCard to when {
                    i in now -> now - i
                    thread.nextPickOne -> setOf(i)
                    else -> now + i
                }
            },
            // Ask what this means: its own set, apart from the ticks, as the Mac's.
            explained = explained(),
            explain = { i -> explainedFor = doneCard to explained().let { if (i in it) it - i else it + i } },
            carryOn = if (PhoneRunner.takesCarryOn(model.apiVersion, thread.runnerId, runners)) { i ->
                thread.next?.getOrNull(i)?.let { text ->
                    // Off the next message as it goes, so this thread isn't sent the same work;
                    // back only if the start fails, and only on this card and this row.
                    val card = doneCard
                    val pickOne = thread.nextPickOne
                    val before = DoneCardPicks(ticked(), explained())
                    val during = before.starting(i)
                    tickedFor = card to during.ticked
                    explainedFor = card to during.explained
                    val putBack = {
                        if (currentCard == card) {
                            val back = DoneCardPicks(ticked(), explained()).restored(i, before, pickOne)
                            tickedFor = card to back.ticked
                            explainedFor = card to back.explained
                        }
                    }
                    if (!vm.carryOn(CarryOnRow(lastSeq, i, text), putBack)) putBack()
                }
            } else null,
            carryOnOffer = { i ->
                thread.next?.getOrNull(i)?.let { CarryOnOffer.of(CarryOnRow(lastSeq, i, it), carrying, carried, started[i]) } ?: CarryOnOffer.Start
            },
            // One its note names opens as the note's pill does: put away, it's on no list here.
            openCarried = { id -> if (id in started.values || model.knows(id)) push(id) else model.note("That thread isn't on this phone yet.") },
            send = {
                val next = thread.next.orEmpty()
                vm.sendFollowUps(ticked().sorted().mapNotNull { next.getOrNull(it) }, explained().sorted().mapNotNull { next.getOrNull(it) }, lastSeq)
            },
            archive = { model.change(thread.threadId, ThreadChange.Archive); leave() },
        )
        else -> Spacer(Modifier.height(1.dp))
    }
}
