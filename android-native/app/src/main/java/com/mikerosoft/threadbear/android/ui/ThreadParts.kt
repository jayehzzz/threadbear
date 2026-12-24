package com.mikerosoft.threadbear.android.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import com.mikerosoft.threadbear.kit.AgentHeader
import com.mikerosoft.threadbear.kit.CardMentions
import com.mikerosoft.threadbear.kit.DraftBlock
import com.mikerosoft.threadbear.kit.FoldedMessage
import com.mikerosoft.threadbear.kit.LabReviewText
import com.mikerosoft.threadbear.kit.PhoneLabReview
import com.mikerosoft.threadbear.kit.InlinePictures
import com.mikerosoft.threadbear.kit.MessageImage
import com.mikerosoft.threadbear.kit.NoteView
import com.mikerosoft.threadbear.kit.PhoneMessage
import com.mikerosoft.threadbear.kit.ReviewAnswer
import com.mikerosoft.threadbear.kit.ScheduledHeader
import com.mikerosoft.threadbear.kit.Role
import com.mikerosoft.threadbear.kit.ThreadItem
import com.mikerosoft.threadbear.kit.TurnGap
import com.mikerosoft.threadbear.kit.WaitingSend
import com.mikerosoft.threadbear.kit.WaitingSends
import com.mikerosoft.threadbear.kit.WorkedTurn
import com.mikerosoft.threadbear.kit.agentHeader
import com.mikerosoft.threadbear.kit.isFromSchedule
import com.mikerosoft.threadbear.kit.scheduledCard
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// The transcript's rows, as ThreadView.swift and AsksCard.swift draw them.

/**
 * One row of a thread, a turn's working, or a work: link's sheet. `review`
 * is another lab's review, drawn over the reply it goes with; `unread`,
 * for the message that woke the thread, that its agent hasn't seen it.
 */
@Composable
fun ItemView(item: ThreadItem, pinned: Map<Int, List<MessageImage>> = emptyMap(), nested: Boolean = false, review: PhoneLabReview? = null, unread: Boolean = false) {
    if (review != null && item is ThreadItem.Message) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            ReviewRow(review)
            ItemView(item, pinned, nested)
        }
        return
    }
    when (item) {
        is ThreadItem.Message -> when {
            item.message.plan -> PlanCard(item.message)
            nested && item.message.role == Role.ASSISTANT -> StepLine(item.message.seq) {
                MarkdownText(item.message.text, Modifier.fillMaxWidth(), MaterialTheme.typography.bodyMedium.copy(color = MaterialTheme.colorScheme.onSurfaceVariant),
                    seq = item.message.seq)
            }
            else -> MessageView(item.message, pinned[item.message.seq].orEmpty())
        }
        is ThreadItem.Tools -> ToolRunView(item.items)
        is ThreadItem.Worked -> WorkedView(item.worked)
        is ThreadItem.Gap -> GapView(item.gap)
        is ThreadItem.Note -> LoginNoteView(item.message)
        is ThreadItem.Reply -> WokenByRow(item.message, unread)
    }
}

@Composable
fun MessageView(m: PhoneMessage, pinned: List<MessageImage> = emptyList()) {
    when (m.role) {
        Role.USER -> UserMessageView(m)
        Role.ASSISTANT -> Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            MarkdownText(m.text, Modifier.fillMaxWidth(), seq = m.seq, buttons = m.buttons)
            for (image in pinned) PinnedPicture(image)
        }
        Role.TOOL -> ToolRunView(listOf(m))
        // Drawn by the thread as an item of its own (ThreadItem.Note); here for a work: link's sheet.
        Role.NOTE -> LoginNoteView(m)
    }
}

/**
 * "Hibernating until 11:37 am", "Moved to alex@example.org: mike@example.net
 * hit its 5-hour limit", or "Your stopped message and pictures are saved":
 * the runner's own note, as a pill on its line that opens to the whole
 * sentence and its facts (NotePills.kt), as on the Mac. Its pill comes from
 * the runner's `noteCard`, or else from the sentence.
 */
@Composable
fun LoginNoteView(m: PhoneMessage) {
    val view = remember(m) { NoteView.of(m) }
    val actions = LocalNoteActions.current
    val buttons = actions?.buttons?.invoke(m, view).orEmpty()
    val push = LocalPushThread.current
    NoteLine(
        view, m.at, "note-${m.seq}", buttons = buttons, press = { actions?.press?.invoke(it) },
        link = m.startedThreadId?.let { id -> { push(id) } },
    )
}

/**
 * Another lab's review as a quiet row over its turn's reply, as the Mac
 * (rows/lab_review.rs), the iPhone (ReviewRow.swift) and the website draw
 * it: who reviewed and how it came out, folded to that one line until
 * tapped, then each finding with what was done about it and a line to the
 * review's thread. A review with no findings doesn't open: its line goes
 * straight to the review's thread. Folded since 28 Nov 2026, open findings
 * too: nine unanswered ones ran a screen tall over the reply. The words are
 * LabReviewText's.
 */
@Composable
fun ReviewRow(review: PhoneLabReview) {
    val colors = MaterialTheme.colorScheme
    val signals = LocalSignals.current
    val push = LocalPushThread.current
    var open by remember(review.threadId) { mutableStateOf(false) }
    val folds = review.findings.isNotEmpty()
    Column(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            when {
                folds -> Modifier.clip(RoundedCornerShape(6.dp))
                    .clickable(onClickLabel = if (open) "Hide the findings" else "Show every finding") { open = !open }
                review.threadId.isEmpty() -> Modifier
                else -> Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClickLabel = "Open the review's thread") { push(review.threadId) }
            },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(LabReviewText.heading(review), style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
            if (folds) {
                Spacer(Modifier.width(3.dp))
                Icon(Line.ChevronRight, null, Modifier.size(14.dp).rotate(if (open) 90f else 0f), tint = signals.faint)
            }
        }
        if (open) {
            for (finding in review.findings) {
                val kind = LabReviewText.outcome(finding)
                val (icon, tint) = when (kind) {
                    LabReviewText.Outcome.FIXED -> Line.CheckCircle to signals.done
                    LabReviewText.Outcome.DISPUTED -> Line.MessageAlert to signals.needsYou
                    LabReviewText.Outcome.LEFT -> Line.UserCircle to signals.accent
                    LabReviewText.Outcome.PARKED, LabReviewText.Outcome.NONE -> Line.Circle to colors.onSurfaceVariant
                }
                Row(Modifier.semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.Top) {
                    Icon(icon, kind.words, Modifier.padding(top = 2.dp).size(16.dp), tint = tint)
                    Spacer(Modifier.width(8.dp))
                    Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                        Text(finding.claim, style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
                        Text(LabReviewText.detail(finding), style = MaterialTheme.typography.bodySmall, color = signals.faint)
                    }
                }
            }
            if (review.threadId.isNotEmpty()) {
                Text(
                    "Open the review's thread", style = MaterialTheme.typography.bodySmall, color = signals.faint,
                    modifier = Modifier.padding(start = 24.dp).clip(RoundedCornerShape(6.dp))
                        .clickable(onClickLabel = "Open the review's thread") { push(review.threadId) },
                )
            }
        }
    }
}

/**
 * A draft Mike changed on the Mac and sent with a message: "Your edited
 * email", whose Show opens the draft he sent (the Mac's bubble chip, the
 * iPhone's EditedDraftChip).
 */
@Composable
private fun EditedDraftChip(draft: DraftBlock) {
    val colors = MaterialTheme.colorScheme
    var open by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        val shape = RoundedCornerShape(8.dp)
        Row(
            Modifier.clip(shape).border(1.dp, colors.outlineVariant, shape)
                .clickable(onClickLabel = if (open) "Hide your version of the draft" else "Show your version of the draft") { open = !open }
                .padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                when (draft.kind) { DraftBlock.Kind.EMAIL -> Line.Mail; DraftBlock.Kind.SLACK -> Line.Message; DraftBlock.Kind.DRAFT -> Line.FileText },
                null, Modifier.size(14.dp), tint = colors.onSurfaceVariant,
            )
            Spacer(Modifier.width(6.dp))
            Text(draft.editedLabel, style = MaterialTheme.typography.bodySmall, color = colors.onSurface)
            Spacer(Modifier.width(6.dp))
            Text(if (open) "Hide" else "Show", style = MaterialTheme.typography.bodySmall, color = LocalSignals.current.accent)
        }
        if (open) SelectionContainer { DraftBlockView(draft) }
    }
}

/**
 * Mike's message: the photos he sent over his words as the Mac shows them
 * (Mike, 8 Nov: a bare "[2 pictures]" looked like they'd been lost), an
 * answer to a review as what he picked, [Picture N] markers and Notion cards
 * and threads as chips, and under it where it came from.
 */
@Composable
private fun UserBubble(m: PhoneMessage) {
    val colors = MaterialTheme.colorScheme
    val pictures = LocalThreadPictures.current
    // His words and the drafts he changed on the Mac, sent on their end.
    val edited = remember(m.text) { DraftBlock.splitEdited(m.text) ?: DraftBlock.Edited(m.text, emptyList()) }
    val shown = remember(edited, pictures) { pictures.words(edited.words, m.seq) }
    Column(Modifier.fillMaxWidth().padding(start = 40.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        for (image in pictures.pasted(m.seq)) ReplyPicture(image.url, "", image.width, image.height, tallest = 220.dp, alignEnd = true)
        if (shown.isNotEmpty()) {
            SelectionContainer {
                Box(Modifier.clip(RoundedCornerShape(16.dp)).background(colors.surfaceContainerHigh).padding(horizontal = 14.dp, vertical = 10.dp)) {
                    val review = remember(edited) { ReviewAnswer.parse(edited.words) }
                    if (review != null) ReviewLines(review) else ChipText(shown)
                }
            }
        }
        for (draft in edited.drafts) EditedDraftChip(draft)
        when (m.origin) {
            "phone" -> PhoneMark()
            "runner" -> Text("From the runner", style = MaterialTheme.typography.labelSmall, color = LocalSignals.current.faint)
        }
    }
}

/** An answer to a review as the Mac shows it: the review's title small, then what he picked and his notes (Mike, 29 Oct). */
@Composable
private fun ReviewLines(review: ReviewAnswer) {
    val faint = MaterialTheme.colorScheme.onSurfaceVariant
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        review.lines.forEachIndexed { i, line ->
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                // The same mark as the Mac's review card. A reply under its pick has no label of its own.
                if (i == 0 || line.label.isNotEmpty()) Row(verticalAlignment = Alignment.CenterVertically) {
                    if (i == 0) {
                        Icon(Line.Layers, null, Modifier.size(13.dp), tint = faint)
                        Spacer(Modifier.width(5.dp))
                    }
                    Text(line.label, style = MaterialTheme.typography.labelMedium, color = faint)
                }
                Text(line.text, style = MaterialTheme.typography.bodyLarge)
            }
        }
    }
}

private val VIDEO_FILE_PATTERN = Regex("""`((?:~|/)[^`\n]+\.(?:mp4|mov|m4v))`""", RegexOption.IGNORE_CASE)

private data class InlineWordChip(
    val start: Int,
    val end: Int,
    val title: String,
    val icon: androidx.compose.ui.graphics.vector.ImageVector,
    val threadTarget: String? = null,
)

private fun findWordChips(words: String): List<InlineWordChip> {
    val mentions = CardMentions.find(words).map { m ->
        InlineWordChip(
            start = m.start,
            end = m.end,
            title = m.title,
            icon = if (m.isThread) Line.Message else Line.FileText,
            threadTarget = if (m.isThread) m.url.removePrefix("thread:") else null,
        )
    }
    val all = mentions.toMutableList()
    for (match in VIDEO_FILE_PATTERN.findAll(words)) {
        val start = match.range.first
        val end = match.range.last + 1
        if (mentions.any { it.start < end && start < it.end }) continue
        val path = match.groupValues[1]
        val name = path.substringAfterLast('/')
        if (name.isNotEmpty()) all += InlineWordChip(start, end, name, Line.Film)
    }
    return all.sortedBy { it.start }
}

/**
 * A message's words with its [Picture N], [Video N], Notion cards and
 * backticked local video file paths drawn as chips, as the Mac and iPhone draw
 * them; a thread's chip opens it.
 */
@Composable
private fun ChipText(text: String) {
    val pieces = remember(text) { InlinePictures.pieces(text) }
    val allWordChips = remember(text) { findWordChips(text) }
    val hasChip = pieces.any { it is InlinePictures.Piece.Picture || it is InlinePictures.Piece.Video } || allWordChips.isNotEmpty()
    val style = MaterialTheme.typography.bodyLarge
    if (!hasChip) {
        Text(text, style = style)
        return
    }
    val push = LocalPushThread.current
    val chips = HashMap<String, InlineTextContent>()
    val annotated = buildAnnotatedString {
        for (piece in pieces) when (piece) {
            is InlinePictures.Piece.Words -> {
                var last = 0
                for (item in findWordChips(piece.text)) {
                    append(piece.text.substring(last, item.start))
                    val id = "c${chips.size}"
                    val words = item.title.take(28)
                    chips[id] = InlineTextContent(Placeholder((words.length * 0.55 + 2.4).em, 1.45.em, PlaceholderVerticalAlign.TextCenter)) {
                        val target = item.threadTarget
                        Chip(item.title, item.icon, if (target != null) ({ push(target) }) else null)
                    }
                    appendInlineContent(id, item.title)
                    last = item.end
                }
                append(piece.text.substring(last))
            }
            is InlinePictures.Piece.Picture -> {
                val id = "c${chips.size}"
                val words = "Picture ${piece.number}"
                chips[id] = InlineTextContent(Placeholder((words.length * 0.55 + 2.4).em, 1.45.em, PlaceholderVerticalAlign.TextCenter)) {
                    Chip(words, Line.Photo, null)
                }
                appendInlineContent(id, InlinePictures.marker(piece.number))
            }
            is InlinePictures.Piece.Video -> {
                val id = "c${chips.size}"
                val words = "Video ${piece.number}"
                chips[id] = InlineTextContent(Placeholder((words.length * 0.55 + 2.4).em, 1.45.em, PlaceholderVerticalAlign.TextCenter)) {
                    Chip(words, Line.Film, null)
                }
                appendInlineContent(id, InlinePictures.videoMarker(piece.number))
            }
        }
    }
    Text(annotated, style = style, inlineContent = chips)
}

@Composable
private fun Chip(title: String, icon: androidx.compose.ui.graphics.vector.ImageVector, open: (() -> Unit)?) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxSize().padding(horizontal = 1.dp).clip(RoundedCornerShape(6.dp)).background(colors.onSurface.copy(alpha = 0.10f))
            .border(0.5.dp, colors.outline, RoundedCornerShape(6.dp))
            .then(if (open != null) Modifier.clickable(onClickLabel = "Open the thread", onClick = open) else Modifier)
            .padding(horizontal = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, null, Modifier.size(12.dp), tint = colors.onSurfaceVariant)
        Spacer(Modifier.width(4.dp))
        Text(title, style = MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp), color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** Under a message sent from a phone: a small phone in place of a line of text, as on the Mac, that says what it means when held. */
@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
private fun PhoneMark() {
    val state = rememberTooltipState()
    val scope = rememberCoroutineScope()
    TooltipBox(TooltipDefaults.rememberPlainTooltipPositionProvider(), { PlainTooltip { Text("Sent from the phone app") } }, state) {
        Box(Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClickLabel = "Sent from the phone app") { scope.launch { state.show() } }.padding(4.dp)) {
            Icon(Line.Phone, "Sent from the phone app", Modifier.size(12.dp), tint = LocalSignals.current.faint)
        }
    }
}

/**
 * A user message: Mike's bubble, or a card for one a schedule or an agent
 * wrote. A schedule's or another thread's folds to one line until tapped
 * (FoldedMessage), and its card's top line folds it again. Open or not is
 * the row's own, kept while it scrolls away, never saved.
 */
@Composable
private fun UserMessageView(m: PhoneMessage) {
    val folds = FoldedMessage.folds(m) && LocalOpeningMessage.current != m.seq
    var open by rememberSaveable(m.seq) { mutableStateOf(false) }
    val fold: (() -> Unit)? = if (folds) ({ open = false }) else null
    val schedule = m.scheduledCard
    val header = m.agentHeader
    when {
        // A schedule's is a note's pill and box, open or not.
        folds && m.isFromSchedule -> ScheduledMessagePill(m)
        folds && !open -> FoldedMessageLine(m) { open = true }
        schedule != null -> ScheduledMessageCard(schedule.first, schedule.second, m.seq, fold)
        header != null -> AgentMessageCard(header, m.seq, fold)
        else -> UserBubble(m)
    }
}

/**
 * A schedule's message to the thread: a blue "Scheduled message" pill on its
 * line that opens into a note's box, the message in it as a reply's words
 * and the schedule and when it runs under that (the Mac's
 * `schedule_message_pill`). Mike picked option A of review 8e97aa7f on 19
 * Dec 2026: the old calendar pill read like a change to the thread, and
 * opened into the old message card. An older runner's with no header line
 * has no name, so it says Untitled over its whole text.
 */
@Composable
private fun ScheduledMessagePill(m: PhoneMessage) {
    val header = remember(m.text) { ScheduledHeader.parse(m.text) }
    val view = remember(m.text) { NoteView.schedule(header?.title.orEmpty(), header?.whenText.orEmpty(), FoldedMessage.checkFound(m)) }
    val words = (header?.body ?: m.text).trim()
    NoteLine(view, m.at, "schedule-${m.seq}", body = if (words.isEmpty()) null else ({ MarkdownText(words, Modifier.fillMaxWidth(), seq = m.seq) }))
}

/**
 * Another thread's message folded to one line, as the Mac draws it
 * (rows/folded_message.rs): that thread's chip, the gist (its first
 * sentence) and a chevron; its name keeps its width up to 40% of the line.
 */
@Composable
private fun FoldedMessageLine(m: PhoneMessage, open: () -> Unit) {
    val signals = LocalSignals.current
    val gist = remember(m.text) { FoldedMessage.gist(m) }
    val header = m.agentHeader ?: return
    val style = MaterialTheme.typography.bodyMedium
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val most = maxWidth * 0.4f
        Row(
            Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClickLabel = "Show the whole message", onClick = open)
                .padding(horizontal = 2.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Line.CornerDownRight, null, Modifier.size(14.dp), tint = signals.faint)
            Spacer(Modifier.width(6.dp))
            Text(
                header.title.ifEmpty { header.threadId }, style = style, color = signals.accent, maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = most).clip(RoundedCornerShape(5.dp)).background(signals.accent.copy(alpha = 0.16f)).padding(horizontal = 5.dp),
            )
            if (gist.isNotEmpty()) {
                Spacer(Modifier.width(6.dp))
                Text(gist, style = style, color = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.72f), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
            }
            Spacer(Modifier.width(3.dp))
            Icon(Line.ChevronRight, null, Modifier.size(14.dp), tint = signals.faint)
        }
    }
}

/**
 * A message an agent wrote, not Mike: another thread's (its send_message or
 * create_thread) or this thread's own before a move. Full width in a quiet
 * card with who sent it on top, as the Mac draws it, so it never reads as
 * his bubble. `fold`: opened from its folded line, whose top line folds it.
 */
@Composable
private fun AgentMessageCard(header: AgentHeader, seq: Int, fold: (() -> Unit)?) {
    val from = header.movedTo?.let { "Left by this thread's agent when it moved to ${abbreviate(it)}" }
        ?: "From the agent in ${header.title.ifEmpty { header.threadId }}"
    MessageCard(if (header.movedTo == null) Line.CornerDownRight else Line.Folder, from, header.body, seq, fold)
}

/** A schedule's message: the clock, its name and when it runs on top, then its words, as the Mac and iPhone draw it. */
@Composable
private fun ScheduledMessageCard(label: String, body: String, seq: Int, fold: (() -> Unit)?) =
    MessageCard(Line.Clock, label, body, seq, fold)

@Composable
private fun MessageCard(icon: androidx.compose.ui.graphics.vector.ImageVector, title: String, body: String, seq: Int, fold: (() -> Unit)?) {
    val colors = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(16.dp)
    Column(
        Modifier.fillMaxWidth().clip(shape).background(colors.surfaceContainer.copy(alpha = 0.5f)).border(1.dp, colors.surfaceContainerHigh, shape).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            if (fold != null) Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClickLabel = "Fold to one line", onClick = fold) else Modifier,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(icon, null, Modifier.size(14.dp), tint = colors.onSurfaceVariant)
            Spacer(Modifier.width(6.dp))
            Text(title, style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
            if (fold != null) {
                Spacer(Modifier.width(3.dp))
                Icon(Line.ChevronDown, null, Modifier.size(13.dp), tint = LocalSignals.current.faint)
            }
        }
        val words = body.trim()
        if (words.isNotEmpty()) MarkdownText(words, Modifier.fillMaxWidth(), seq = seq)
    }
}

/** The home folder as ~, as the Mac writes a path. */
private fun abbreviate(path: String): String = path.replace(Regex("^/Users/[^/]+"), "~")

/** A picture the agent pinned rather than wrote into its reply. */
@Composable
fun PinnedPicture(image: MessageImage) = ReplyPicture(image.url, "", image.width, image.height)

/**
 * Tool calls between two messages: up to three as small lines, more folded
 * into "12 tool calls" that opens to them. What they printed stays on the Mac.
 */
@Composable
fun ToolRunView(lines: List<PhoneMessage>) {
    val lit = LocalLitStep.current
    var open by remember { mutableStateOf(false) }
    LaunchedEffect(lit) { if (lit != null && lines.any { it.seq == lit }) open = true }
    val faint = MaterialTheme.colorScheme.onSurfaceVariant
    @Composable
    fun Lines() = Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        for (m in lines) StepLine(m.seq) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Line.tool(m.toolKind), null, Modifier.size(13.dp), tint = faint)
                Spacer(Modifier.width(7.dp))
                Text(middle(m.text), style = MaterialTheme.typography.bodySmall, color = faint, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
    if (lines.size <= 3) {
        Lines()
        return
    }
    Column(Modifier.fillMaxWidth()) {
        Disclosure("${lines.size} tool calls", open) { open = !open }
        AnimatedVisibility(open, enter = expandVertically() + fadeIn(), exit = shrinkVertically() + fadeOut()) {
            Box(Modifier.padding(top = 4.dp)) { Lines() }
        }
    }
}

/** A long line cut in the middle, as the iPhone truncates it, so its end shows. */
private fun middle(text: String, limit: Int = 90): String {
    val line = text.lineSequence().firstOrNull().orEmpty()
    if (line.length <= limit) return line
    return line.take(limit / 2) + "…" + line.takeLast(limit / 2 - 1)
}

@Composable
private fun Disclosure(title: String, open: Boolean, toggle: () -> Unit) {
    val turn by animateFloatAsState(if (open) 90f else 0f, label = "chevron")
    val faint = MaterialTheme.colorScheme.onSurfaceVariant
    Row(
        Modifier.clip(RoundedCornerShape(8.dp)).clickable(onClickLabel = if (open) "Hide" else "Show", onClick = toggle).padding(vertical = 4.dp, horizontal = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(title, style = MaterialTheme.typography.labelLarge, color = faint)
        Spacer(Modifier.width(4.dp))
        Icon(Line.ChevronRight, null, Modifier.size(14.dp).rotate(turn), tint = faint)
    }
}

/** A finished turn's work, folded into one line that opens to it, as the Mac shows it. */
@Composable
fun WorkedView(worked: WorkedTurn) {
    var open by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth()) {
        Disclosure(worked.title, open) { open = !open }
        AnimatedVisibility(open, enter = expandVertically() + fadeIn(), exit = shrinkVertically() + fadeOut()) {
            // The line drawn behind: a turn's working can hold pictures and rich
            // blocks, which can't be measured intrinsically (sideBar).
            Box(Modifier.padding(top = 6.dp).sideBar(MaterialTheme.colorScheme.outlineVariant, 1.dp).padding(start = 13.dp)) {
                WorkedItems(worked)
            }
        }
    }
}

/** What a turn's working is made of, in its fold or a work: link's sheet. */
@Composable
fun WorkedItems(worked: WorkedTurn) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        for (item in worked.items) ItemView(item, nested = true)
    }
}

/**
 * Marks a line of a turn's working as step `seq`, for a work: link to
 * scroll to and light up: the accent behind it, past the words' edges.
 */
@Composable
private fun StepLine(seq: Int, content: @Composable () -> Unit) {
    val lit = LocalLitStep.current == seq
    val at = LocalStepAt.current
    val color by animateColorAsState(if (lit) LocalSignals.current.accent.copy(alpha = 0.25f) else Color.Transparent, label = "lit")
    Box(
        Modifier.then(if (lit && at != null) Modifier.onGloballyPositioned { at.value = it.positionInRoot().y } else Modifier)
            .clip(RoundedCornerShape(6.dp)).background(color).padding(horizontal = 6.dp, vertical = 3.dp),
    ) { content() }
}

/**
 * "6 min later · Mine the repo finished" before a turn the agent started by
 * itself: a clock pill on its line, as on
 * the Mac. It opens only when more finished than the pill can say.
 */
@Composable
fun GapView(gap: TurnGap) {
    val view = remember(gap) { NoteView.gap(gap) }
    NoteLine(view, gap.to, "gap-${gap.seq}")
}

/**
 * "Bear with me · 12s" while a turn runs, or what it's doing. The seconds
 * count from the turn's start (`Turns.liveStart`), or else from when the
 * phone first saw it working.
 */
@Composable
fun WorkingLine(text: String?, since: java.time.Instant? = null) {
    val seen = remember { System.currentTimeMillis() }
    val started = since?.toEpochMilli() ?: seen
    val now = rememberNow(1000)
    val seconds = maxOf(0L, (now.toEpochMilli() - started) / 1000)
    val elapsed = if (seconds < 60) "${seconds}s" else "${seconds / 60}m ${seconds % 60}s"
    val words = if (text.isNullOrEmpty() || text == "Bear with me") "Bear with me · $elapsed" else "$text · $elapsed"
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(vertical = 4.dp)) {
        WorkingDot(7.dp)
        Spacer(Modifier.width(10.dp))
        Text(words, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** At the top of a thread: older messages, from Convex (API 2) or from the Mac on request (before). */
@Composable
fun EarlierButton(loading: Boolean, waitingForMac: Boolean, load: () -> Unit) {
    Box(Modifier.fillMaxWidth().heightIn(min = 36.dp), contentAlignment = Alignment.Center) {
        TextButton(onClick = load, enabled = !loading) {
            if (loading) {
                CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.5.dp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.width(8.dp))
            }
            Text(
                if (!loading) "Load earlier messages" else if (waitingForMac) "Waiting for the Mac to wake up" else "Loading…",
                style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/**
 * A message the runner hasn't taken yet (or one on its way from here): the
 * bubble dimmed, and under it why it's waiting and a Cancel while it can
 * still be stopped. Why goes under the last one only, not repeated down
 * the column.
 */
@Composable
fun WaitingMessageView(text: String, send: WaitingSend?, offlineRunner: String?, says: Boolean, cancelling: Boolean, cancel: (() -> Unit)?) {
    val colors = MaterialTheme.colorScheme
    val faint = LocalSignals.current.faint
    Column(Modifier.fillMaxWidth().padding(start = 40.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            text, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface.copy(alpha = 0.55f),
            modifier = Modifier.clip(RoundedCornerShape(16.dp)).background(colors.surfaceContainerHigh.copy(alpha = 0.55f)).padding(horizontal = 14.dp, vertical = 10.dp),
        )
        val canCancel = send?.canCancel == true && cancel != null
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.heightIn(min = 28.dp)) {
            if (says || !canCancel) {
                Icon(if (offlineRunner != null && canCancel) Line.Clock else Line.ArrowUpCircle, null, Modifier.size(12.dp), tint = faint)
                Spacer(Modifier.width(5.dp))
                Text(if (send == null) "Sending…" else WaitingSends.note(send, offlineRunner), style = MaterialTheme.typography.labelSmall, color = faint)
                if (canCancel) Text(" · ", style = MaterialTheme.typography.labelSmall, color = faint)
            }
            if (canCancel) {
                if (cancelling) {
                    CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.5.dp, color = faint)
                } else {
                    // The one thing on the line to tap.
                    Text(
                        "Cancel", style = MaterialTheme.typography.labelMedium, color = LocalSignals.current.accent,
                        modifier = Modifier.clip(RoundedCornerShape(6.dp)).clickable(onClickLabel = "Takes this message back before it's sent", onClick = cancel!!)
                            .padding(horizontal = 4.dp, vertical = 4.dp),
                    )
                }
            }
        }
    }
}

/**
 * A turn's working, from a work: link: scrolled to the step, which lights
 * up for a moment. The Mac opens it in place; on this small screen a sheet
 * leaves the place in the reply alone.
 */
@Composable
fun WorkingSheet(hit: com.mikerosoft.threadbear.kit.ThreadLinks.Hit, close: () -> Unit) {
    var lit by remember { mutableStateOf<Int?>(null) }
    val scroll = androidx.compose.foundation.rememberScrollState()
    // Where the lit step and the top of the list are on screen, once drawn.
    val stepAt = remember { mutableStateOf<Float?>(null) }
    var top by remember { mutableStateOf(0f) }
    LaunchedEffect(hit) {
        val step = hit.step ?: return@LaunchedEffect
        lit = step
        // Once a folded run of tool calls has opened for it.
        delay(150)
        stepAt.value?.let { scroll.animateScrollTo((scroll.value + it - top - 240f).toInt().coerceAtLeast(0)) }
        delay(2000)
        lit = null
    }
    FullSheet(hit.turn.title, close) {
        androidx.compose.runtime.CompositionLocalProvider(LocalLitStep provides lit, LocalStepAt provides stepAt) {
            Column(
                Modifier.fillMaxSize().onGloballyPositioned { top = it.positionInRoot().y }
                    .verticalScroll(scroll).padding(16.dp),
            ) { WorkedItems(hit.turn) }
        }
    }
}

/** Where the lit step was drawn, for its sheet to scroll to. */
private val LocalStepAt = androidx.compose.runtime.compositionLocalOf<androidx.compose.runtime.MutableState<Float?>?> { null }

/** A full-screen sheet with a title and Done, as the iPhone's sheets have. */
@Composable
fun FullSheet(title: String, close: () -> Unit, actions: @Composable () -> Unit = {}, content: @Composable () -> Unit) {
    androidx.compose.ui.window.Dialog(onDismissRequest = close, properties = androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false)) {
        Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
            Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 8.dp, top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = close, contentPadding = PaddingValues(horizontal = 12.dp)) { Text("Done") }
                Text(title, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                actions()
            }
            Box(Modifier.weight(1f)) { content() }
        }
    }
}
