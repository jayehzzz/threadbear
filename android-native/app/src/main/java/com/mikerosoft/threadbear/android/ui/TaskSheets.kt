package com.mikerosoft.threadbear.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.mikerosoft.threadbear.android.LocalModel
import com.mikerosoft.threadbear.kit.FlexibleDate
import com.mikerosoft.threadbear.kit.PhoneTask
import com.mikerosoft.threadbear.kit.PhoneTaskActivity
import com.mikerosoft.threadbear.kit.RelativeTime
import com.mikerosoft.threadbear.kit.TaskActivityWords
import com.mikerosoft.threadbear.kit.TaskDates
import com.mikerosoft.threadbear.kit.TaskEdit
import com.mikerosoft.threadbear.kit.TaskPair
import com.mikerosoft.threadbear.kit.TaskStatus
import com.mikerosoft.threadbear.kit.TaskView
import com.mikerosoft.threadbear.kit.TasksState
import com.mikerosoft.threadbear.kit.TasksStore
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The server's comment limit (TASK_TEXT_MAX). */
private const val COMMENT_MAX = 2000

/**
 * An open task (the iPhone's TaskDetailSheet): its title, a chip for each of
 * status, priority, due date, projects and tags (each changes it), its
 * details, its subtasks with their own marks, then a comment box and its
 * activity. Live: a change from anywhere shows here.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TaskSheet(id: String, state: TasksState, actions: TaskActions, show: (String) -> Unit, close: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    ModalBottomSheet(onDismissRequest = close, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = colors.surfaceContainerLow) {
        val pair = state.tasks[id]
        // The page's own note is under this sheet.
        state.editNote?.let { EditNote(it, actions.store) }
        if (pair == null) {
            Text("This task is gone", Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = 24.dp, bottom = 64.dp), color = colors.onSurfaceVariant)
            return@ModalBottomSheet
        }
        key(id) {
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 32.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                TaskHead(pair, state, actions, show)
                val runnerId = state.runnerId
                if (runnerId != null) TaskActivity(runnerId, id)
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TaskHead(pair: TaskPair, state: TasksState, actions: TaskActions, show: (String) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val signals = LocalSignals.current
    val store = actions.store
    val (task, status, needsYou) = pair
    val canEdit = state.input.canEdit
    task.parentId?.let { state.tasks[it] }?.task?.let { parent ->
        Row(
            Modifier.clip(RoundedCornerShape(8.dp)).clickable(onClickLabel = "open it") { show(parent.id) }.heightIn(min = 32.dp).padding(end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Line.ArrowUp, "Part of", Modifier.size(14.dp), tint = signals.accent)
            Spacer(Modifier.width(6.dp))
            Text(parent.title, style = MaterialTheme.typography.bodyMedium, color = signals.accent, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
    Text(task.title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
    if (task.id in state.finished) Text("● Agent finished", style = MaterialTheme.typography.bodyMedium, color = signals.done)
    if (needsYou && !task.isClosed) NeedsYouBadge()
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val now = statusNow(task, status)
        // Tall enough for all seven without scrolling.
        MenuChip("Status: ${now.title}", canEdit, { TaskStatusMark(now, 17.dp); ChipText(now.title) }, maxHeight = 520.dp) { close ->
            StatusItems(task, store, close)
        }
        val priority = priorityPicks.firstOrNull { it.second == task.priority }?.first ?: "No priority"
        MenuChip("Priority: $priority", canEdit, { if (task.priority == null) ChipIcon(Line.Flag) else PriorityMark(task.priority); ChipText(priority) }) { close ->
            PriorityItems(task, store, close)
        }
        val due = TaskDates.findDueDay(task.due)?.let { TaskDates.getDueLabel(it, state.today) }
        DetailChip("Due: ${due?.text ?: "none"}", canEdit, { actions.showDue(task) }) {
            val tint = due?.let { dueColor(it.tone, task.isClosed) }
            ChipIcon(Line.Calendar, tint)
            ChipText(due?.text ?: "No due date", tint)
        }
        val ids = TaskView.memberships(task)
        val projects = if (ids.isEmpty()) "No project" else ids.joinToString(", ", transform = state::projectTitle)
        MenuChip("Projects: $projects", canEdit, { ChipIcon(Line.Layers); ChipText(projects) }) { close ->
            PickItem("No project", ids.isEmpty()) { close(); store.change(task, listOf(TaskEdit.Projects(emptyList()))) }
            for (p in state.input.projects) PickItem(p.title, p.id in ids) { store.change(task, listOf(TaskEdit.Projects(if (p.id in ids) ids - p.id else ids + p.id))) }
        }
        val tags = task.tags ?: emptyList()
        val known = remember(state.tasks) { state.tasks.values.flatMap { it.task.tags ?: emptyList() }.distinct().sorted() }
        var adding by remember { mutableStateOf(false) }
        MenuChip("Tags: ${tags.joinToString(", ").ifEmpty { "none" }}", canEdit, { ChipIcon(Line.Hash); ChipText(tags.joinToString(", ").ifEmpty { "No tags" }) }) { close ->
            for (tag in known) PickItem(tag, tag in tags) { store.change(task, listOf(TaskEdit.Tags(if (tag in tags) tags - tag else tags + tag))) }
            ActionItem("New tag…", Line.Plus) { close(); adding = true }
        }
        if (adding) NewTagDialog({ adding = false }) { tag -> if (tag !in tags) store.change(task, listOf(TaskEdit.Tags(tags + tag))) }
    }
    if (!canEdit) {
        Text(
            "Update Threadbear on your Mac to change these here. Ticking a task off works already.",
            style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
        )
    }
    task.details?.takeIf { it.isNotBlank() }?.let { SelectionContainer { Text(it, style = MaterialTheme.typography.bodyLarge) } }
    val kids = state.listSubtasks(task)
    if (kids.isNotEmpty()) {
        Column {
            SheetHeading("Subtasks", "${kids.count { it.task.state == PhoneTask.State.DONE }} of ${kids.count { it.task.state != PhoneTask.State.DROPPED }}")
            kids.forEachIndexed { i, (kid, kidStatus, kidNeedsYou) ->
                if (i > 0) HorizontalDivider(Modifier.padding(start = 40.dp), color = colors.outlineVariant)
                Row(Modifier.offset(x = (-10).dp), verticalAlignment = Alignment.CenterVertically) {
                    TickButton(kid, kidStatus, store)
                    Text(
                        kid.title, Modifier.weight(1f).clickable(onClickLabel = "open the subtask") { show(kid.id) }.padding(start = 4.dp, top = 11.dp, bottom = 11.dp),
                        style = MaterialTheme.typography.bodyLarge, color = if (kid.isClosed) colors.onSurfaceVariant else colors.onSurface,
                        textDecoration = if (kid.state == PhoneTask.State.DONE) TextDecoration.LineThrough else null,
                    )
                    if (kidNeedsYou && !kid.isClosed) NeedsYouBadge(Modifier.padding(start = 8.dp))
                }
            }
        }
    }
}

@Composable
private fun SheetHeading(text: String, detail: String? = null) {
    Row(Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 4.dp).semantics(mergeDescendants = true) { heading() }) {
        Text(text, Modifier.weight(1f), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        detail?.let { Text(it, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant) }
    }
}

@Composable
private fun ChipIcon(icon: ImageVector, tint: Color? = null) = Icon(icon, null, Modifier.size(16.dp), tint = tint ?: MaterialTheme.colorScheme.onSurfaceVariant)

@Composable
private fun RowScope.ChipText(text: String, tint: Color? = null) =
    Text(text, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodyMedium, color = tint ?: MaterialTheme.colorScheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)

/** A rounded chip on the open task. */
@Composable
private fun DetailChip(spoken: String, enabled: Boolean, onClick: () -> Unit, content: @Composable RowScope.() -> Unit) {
    Row(
        Modifier.clip(RoundedCornerShape(10.dp)).background(MaterialTheme.colorScheme.surfaceContainerHighest)
            .clickable(enabled, role = Role.Button, onClick = onClick).semantics(mergeDescendants = true) { contentDescription = spoken }
            .heightIn(min = 38.dp).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp), content = content,
    )
}

/** One that opens a menu. */
@Composable
private fun MenuChip(
    spoken: String, enabled: Boolean, face: @Composable RowScope.() -> Unit, maxHeight: Dp = 420.dp, items: @Composable ColumnScope.(close: () -> Unit) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    Box {
        DetailChip(spoken, enabled, { open = true }, face)
        DropdownMenu(open, onDismissRequest = { open = false }, modifier = Modifier.heightIn(max = maxHeight)) { items { open = false } }
    }
}

@Composable
fun NewTagDialog(dismiss: () -> Unit, add: (String) -> Unit) {
    var text by rememberSaveable { mutableStateOf("") }
    val tag = text.trim().lowercase()
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("New tag") },
        text = { OutlinedTextField(text, { text = it }, singleLine = true, label = { Text("Tag") }, modifier = Modifier.fillMaxWidth()) },
        confirmButton = { TextButton(onClick = { dismiss(); add(tag) }, enabled = tag.isNotEmpty()) { Text("Add") } },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}

// Due

/**
 * A task's due date in a few taps: Today, Tomorrow, the coming Monday, Next
 * week, a day from the calendar, or none. From a row's swipe, its menu's Pick
 * a day and the open task's Due chip.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DueSheet(task: PhoneTask, today: LocalDate, store: TasksStore, close: () -> Unit) {
    val current = TaskDates.findDueDay(task.due)
    var picking by rememberSaveable { mutableStateOf(false) }
    fun choose(due: String?) {
        if (due != task.due) store.change(task, listOf(TaskEdit.Due(due)))
        close()
    }
    ModalBottomSheet(onDismissRequest = close, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = MaterialTheme.colorScheme.surfaceContainerLow) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 24.dp)) {
            Text(
                task.title, Modifier.padding(start = 20.dp, end = 20.dp, bottom = 8.dp).semantics { heading() },
                style = MaterialTheme.typography.titleLarge, maxLines = 2, overflow = TextOverflow.Ellipsis,
            )
            for (pick in TaskDates.listDuePicks(today)) DueRow(pick.title, TaskDates.shortTitle(pick.day), current == pick.day) { choose(pick.day.toString()) }
            DueRow("Pick a day", "Calendar", false) { picking = !picking }
            if (picking) DayPicker(current ?: today) { choose(it.toString()) }
            if (task.due != null) DueRow("No due date", "", false, LocalSignals.current.failed) { choose(null) }
        }
    }
}

@Composable
private fun DueRow(title: String, detail: String, chosen: Boolean, tint: Color? = null, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick).heightIn(min = 50.dp).padding(horizontal = 20.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(title, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, color = tint ?: MaterialTheme.colorScheme.onSurface)
        if (chosen) Icon(Line.Check, "Picked", Modifier.size(18.dp), tint = LocalSignals.current.accent)
        Text(detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** A calendar, and a button that says the day it will set. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DayPicker(start: LocalDate, set: (LocalDate) -> Unit) {
    // Material's days are midnights in UTC.
    val state = rememberDatePickerState(start.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli())
    val day = state.selectedDateMillis?.let { Instant.ofEpochMilli(it).atZone(ZoneOffset.UTC).toLocalDate() }
    DatePicker(state, title = null, headline = null, showModeToggle = false, colors = DatePickerDefaults.colors(containerColor = Color.Transparent))
    Pill(if (day == null) "Pick a day" else "Set ${TaskDates.mediumTitle(day)}", { day?.let(set) }, Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp), filled = true, enabled = day != null)
}

// Comments and activity

@Composable
private fun TaskActivity(runnerId: String, taskId: String) {
    val model = LocalModel.current
    val colors = MaterialTheme.colorScheme
    val backend by model.backend.collectAsStateWithLifecycle()
    var items by remember { mutableStateOf<List<PhoneTaskActivity>?>(null) }
    var unread by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(backend) {
        val b = backend ?: return@LaunchedEffect
        while (true) {
            try {
                b.taskActivity(runnerId, taskId).collect { items = it; unread = null }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                unread = e.message ?: "Couldn't read this task's activity"
            }
            delay(2000)
        }
    }
    var comment by rememberSaveable { mutableStateOf("") }
    var posting by remember { mutableStateOf(false) }
    var refused by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    fun post() {
        val b = backend ?: run { refused = "Not connected."; return }
        posting = true
        refused = null
        scope.launch {
            try {
                b.commentTask(runnerId, taskId, comment)
                comment = ""
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                refused = e.message ?: "Couldn't post that comment"
            } finally {
                posting = false
            }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            comment, { comment = it }, Modifier.fillMaxWidth(), readOnly = posting, maxLines = 8, shape = RoundedCornerShape(12.dp),
            placeholder = { Text("Add a comment") }, isError = comment.length > COMMENT_MAX,
            supportingText = if (comment.length > COMMENT_MAX) ({ Text("Keep the comment to 2,000 characters or fewer.") }) else null,
        )
        refused?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = LocalSignals.current.failed) }
        if (comment.isNotBlank()) Pill("Post comment", ::post, spinning = posting, enabled = comment.length <= COMMENT_MAX)
    }
    Column {
        SheetHeading("Activity")
        unread?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant) }
        val list = items
        when {
            list == null -> if (unread == null) CircularProgressIndicator(Modifier.padding(8.dp).size(18.dp), strokeWidth = 2.dp)
            list.isEmpty() -> Text("No activity yet", style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
            else -> {
                // Newest first, under the comment box.
                val turns = remember(list) { TaskActivityWords.turns(list).asReversed() }
                val now = rememberNow(30_000)
                turns.forEachIndexed { i, turn -> key(turn.head.id) { ActivityRow(turn, last = i == turns.lastIndex, now) } }
            }
        }
    }
}

/**
 * One row on a task's activity timeline, as the Mac's drawer: a mark on a
 * rail (an agent comment's model logo, a status move's status, else what the
 * change touched), a sentence ("Opus 5.5 moved this to Waiting from To do
 * and commented") and the comment under it.
 */
@Composable
private fun ActivityRow(turn: TaskActivityWords.Turn, last: Boolean, now: Instant) {
    val colors = MaterialTheme.colorScheme
    val head = turn.head
    val said = remember(turn) { turn.change?.let { TaskActivityWords.phrases(it.body) } ?: emptyList() }
    Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min)) {
        Column(Modifier.width(24.dp).fillMaxHeight(), horizontalAlignment = Alignment.CenterHorizontally) {
            Spacer(Modifier.height(6.dp))
            Box(Modifier.size(24.dp).background(colors.surfaceContainerHighest, CircleShape).border(1.dp, colors.outline, CircleShape), contentAlignment = Alignment.Center) {
                ActivityMark(turn, said.firstOrNull()?.tone)
            }
            if (!last) Box(Modifier.padding(top = 4.dp).width(1.dp).weight(1f).background(colors.outline))
        }
        Column(Modifier.weight(1f).padding(start = 10.dp, top = 8.dp, bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row {
                Text(activitySentence(turn, said), Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                FlexibleDate.parseIso(head.createdAt)?.let {
                    Text(RelativeTime.short(it, now), Modifier.padding(start = 8.dp), style = MaterialTheme.typography.labelSmall, color = LocalSignals.current.faint)
                }
            }
            turn.comment?.let {
                SelectionContainer {
                    Text(it.body, Modifier.fillMaxWidth().background(colors.surfaceContainerHighest, RoundedCornerShape(10.dp)).padding(10.dp), style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }
}

@Composable
private fun ActivityMark(turn: TaskActivityWords.Turn, tone: String?) {
    val head = turn.head
    val provider = head.provider
    if (turn.comment != null && head.by == "agent" && provider != null) {
        return ProviderMark(if (provider == "antigravity") "gemini" else provider, MaterialTheme.colorScheme.onSurface, 13.dp)
    }
    val change = turn.change ?: return SmallMark(Line.Message)
    when (TaskActivityWords.mark(change.kind, change.body)) {
        TaskActivityWords.Mark.STATUS -> TaskStatusMark(TaskStatus.entries.firstOrNull { tone == "status:${it.word}" } ?: TaskStatus.TODO, 14.dp, turns = false)
        TaskActivityWords.Mark.CREATED -> SmallMark(Line.Plus)
        TaskActivityWords.Mark.PRIORITY -> SmallMark(Line.Flag)
        TaskActivityWords.Mark.DUE -> SmallMark(Line.Calendar)
        TaskActivityWords.Mark.LINK -> SmallMark(Line.LinkChain)
        TaskActivityWords.Mark.TAGS -> SmallMark(Line.Hash)
        TaskActivityWords.Mark.OTHER -> SmallMark(Line.Pencil)
    }
}

@Composable
private fun SmallMark(icon: ImageVector) = Icon(icon, null, Modifier.size(13.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)

@Composable
private fun activitySentence(turn: TaskActivityWords.Turn, said: List<TaskActivityWords.Phrase>): AnnotatedString {
    val colors = MaterialTheme.colorScheme
    val signals = LocalSignals.current
    val quiet = SpanStyle(colors.onSurfaceVariant)
    val faint = SpanStyle(signals.faint)
    // As the Mac's status_color and priority_color.
    fun color(tone: String?) = when (tone) {
        "status:doing", "priority:low", "date" -> signals.accent
        "status:done" -> signals.done
        "priority:urgent", "priority:high" -> signals.failed
        "priority:medium" -> signals.needsYou
        else -> colors.onSurface
    }
    return buildAnnotatedString {
        withStyle(SpanStyle(colors.onSurface, fontWeight = FontWeight.SemiBold)) {
            append(turn.head.let { TaskActivityWords.actor(it.by, it.provider, it.model) })
        }
        said.forEachIndexed { i, p ->
            withStyle(faint) { append(if (i > 0) " · " else " ") }
            withStyle(quiet) { append(p.verb) }
            p.value?.let {
                append(" ")
                val tint = color(p.tone)
                withStyle(SpanStyle(tint, background = tint.copy(alpha = 0.12f))) { append("\u2009$it\u2009") }
            }
            p.rest?.let { withStyle(faint) { append(" $it") } }
        }
        if (turn.comment != null) withStyle(quiet) { append(if (said.isEmpty()) " commented" else " and commented") }
    }
}
