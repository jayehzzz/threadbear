package com.mikerosoft.threadbear.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.mikerosoft.threadbear.kit.DueTone
import com.mikerosoft.threadbear.kit.PhoneTask
import com.mikerosoft.threadbear.kit.SubtaskCount
import com.mikerosoft.threadbear.kit.TaskDates
import com.mikerosoft.threadbear.kit.TaskEdit
import com.mikerosoft.threadbear.kit.TaskLine
import com.mikerosoft.threadbear.kit.TaskStatus
import com.mikerosoft.threadbear.kit.TaskView
import com.mikerosoft.threadbear.kit.TasksState
import com.mikerosoft.threadbear.kit.TasksStore

// What a task's row is made of, in every layout of the Tasks page (the
// iPhone's TaskRowParts.swift): its tick button, its quiet line and its menu.

/** What a row can do, the same in every layout. */
class TaskActions(val store: TasksStore, val open: (PhoneTask) -> Unit, val showDue: (PhoneTask) -> Unit)

private val Orange = Color(0xFFFF9500)

/** The status to show: closed at once, while the row keeps its place for a moment. */
fun statusNow(task: PhoneTask, status: TaskStatus): TaskStatus = when (task.state) {
    PhoneTask.State.DONE -> TaskStatus.DONE
    PhoneTask.State.DROPPED -> TaskStatus.DROPPED
    else -> status
}

/** The status mark as a button: ticks the task off, or opens a closed one again. */
@Composable
fun TickButton(task: PhoneTask, status: TaskStatus, store: TasksStore) {
    val haptics = LocalHapticFeedback.current
    Box(
        Modifier.size(44.dp).clip(CircleShape)
            .clickable(role = Role.Button, onClickLabel = if (task.isClosed) "open again" else "tick off") {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                store.tick(task)
            }
            .semantics { contentDescription = if (task.isClosed) "Open ${task.title} again" else "Tick off ${task.title}" },
        contentAlignment = Alignment.Center,
    ) { TaskStatusMark(statusNow(task, status)) }
}

/** The Mac's priority bars: three for high, two medium, one low; urgent is an orange mark. */
@Composable
fun PriorityMark(priority: String?) {
    val grey = MaterialTheme.colorScheme.onSurfaceVariant
    if (priority == "urgent") {
        Box(Modifier.size(13.dp).clip(RoundedCornerShape(3.dp)).background(Orange), contentAlignment = Alignment.Center) {
            Canvas(Modifier.size(13.dp)) {
                val w = 1.8.dp.toPx()
                drawLine(Color.White, Offset(center.x, 3.dp.toPx()), Offset(center.x, 7.2.dp.toPx()), w, StrokeCap.Round)
                drawCircle(Color.White, w / 2, Offset(center.x, 10.dp.toPx()))
            }
        }
        return
    }
    val filled = mapOf("high" to 3, "medium" to 2, "low" to 1)[priority] ?: return
    Row(Modifier.height(11.dp), horizontalArrangement = Arrangement.spacedBy(1.5.dp), verticalAlignment = Alignment.Bottom) {
        repeat(3) { i -> Box(Modifier.width(3.dp).height((5 + i * 3).dp).clip(RoundedCornerShape(1.dp)).background(if (i < filled) grey else grey.copy(alpha = 0.3f))) }
    }
}

/** The small "1/3" of a task's subtasks done. */
@Composable
private fun SubtaskBadge(count: SubtaskCount) {
    val grey = MaterialTheme.colorScheme.onSurfaceVariant
    Text(
        "${count.done}/${count.total}", style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum", fontSize = 11.sp), color = grey, maxLines = 1,
        modifier = Modifier.border(1.dp, grey.copy(alpha = 0.45f), RoundedCornerShape(5.dp)).padding(horizontal = 5.dp),
    )
}

@Composable
fun dueColor(tone: DueTone, closed: Boolean): Color = when {
    closed || tone == DueTone.UPCOMING -> MaterialTheme.colorScheme.onSurfaceVariant
    tone == DueTone.LATE -> LocalSignals.current.failed
    else -> LocalSignals.current.accent
}

/**
 * A task's title and its one quiet line: Needs you, priority, projects, the
 * status when its group doesn't say it ("Agent finished" when an agent says
 * so), the due date and the subtasks done. `showsProjects`: not under its
 * parent, where the project is the parent's. `showsDue`: not under a day's
 * heading, where the day says it. `showsStatus`: not on the Board, whose
 * column says it.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TaskRowLabel(
    line: TaskLine, state: TasksState, modifier: Modifier = Modifier, showsProjects: Boolean = true, showsDue: Boolean = true, showsStatus: Boolean = true,
) {
    val colors = MaterialTheme.colorScheme
    val signals = LocalSignals.current
    val t = line.task
    val due = if (showsDue) TaskDates.findDueDay(t.due)?.let { TaskDates.getDueLabel(it, state.today) } else null
    val dueTint = due?.let { dueColor(it.tone, t.isClosed) }
    val projects = TaskView.memberships(t).takeIf { showsProjects && it.isNotEmpty() }?.joinToString(", ", transform = state::projectTitle)
    val parts = listOfNotNull(
        when {
            t.id in state.finished -> tinted("● Agent finished", signals.done)
            showsStatus -> line.status.rowTitle?.let(::AnnotatedString)
            else -> null
        },
        due?.let { tinted(it.text, dueTint!!) },
    )
    Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
            t.title, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis,
            color = if (t.isClosed) colors.onSurfaceVariant else colors.onSurface,
            textDecoration = if (t.state == PhoneTask.State.DONE) TextDecoration.LineThrough else null,
        )
        val hasDetails = t.priority != null || projects != null || parts.isNotEmpty() || line.subtasks != null
        val needsYou = line.needsYou && !t.isClosed
        // The rest goes on a line of its own rather than being cut short beside the badge.
        if (hasDetails || needsYou) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (needsYou) NeedsYouBadge(Modifier.align(Alignment.CenterVertically))
            if (hasDetails) Row(Modifier.align(Alignment.CenterVertically), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                PriorityMark(t.priority)
                // Short of room, the project's name gives way before the due date does.
                if (projects != null) {
                    Text(
                        projects, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant,
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
                if (parts.isNotEmpty()) {
                    Text(
                        buildAnnotatedString {
                            parts.forEachIndexed { i, p -> if (i > 0 || projects != null) withStyle(SpanStyle(signals.faint)) { append(if (i > 0) "  ·  " else "·  ") }; append(p) }
                        },
                        style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant, maxLines = 1,
                    )
                }
                line.subtasks?.let { SubtaskBadge(it) }
            }
        }
    }
}

private fun tinted(text: String, color: Color) = buildAnnotatedString { withStyle(SpanStyle(color)) { append(text) } }

/** One thing to TalkBack: the title, then its line in words, with what a tap, a hold and a swipe do as actions. */
fun Modifier.taskSemantics(line: TaskLine, state: TasksState, actions: TaskActions, menu: () -> Unit): Modifier = clearAndSetSemantics {
    val t = line.task
    contentDescription = t.title
    stateDescription = spoken(line, state)
    role = Role.Button
    onClick("open the task") { actions.open(t); true }
    customActions = listOfNotNull(
        CustomAccessibilityAction(if (t.isClosed) "Reopen" else "Mark done") { actions.store.tick(t); true },
        if (state.input.canEdit) CustomAccessibilityAction("Due date") { actions.showDue(t); true } else null,
        CustomAccessibilityAction("More") { menu(); true },
    )
}

private fun spoken(line: TaskLine, state: TasksState): String {
    val t = line.task
    val due = TaskDates.findDueDay(t.due)?.let { TaskDates.getDueLabel(it, state.today) }
    return listOfNotNull(
        t.priority?.let { "$it priority" },
        TaskView.memberships(t).takeIf { it.isNotEmpty() }?.joinToString(", ", transform = state::projectTitle),
        statusNow(t, line.status).title,
        if (line.needsYou && !t.isClosed) "Needs you" else null,
        if (t.id in state.finished) "an agent says it's finished" else null,
        due?.let { if (it.text == "Yesterday") "due yesterday" else if (it.tone == DueTone.LATE) it.text else "due ${it.text}" },
        line.subtasks?.let { "${it.done} of ${it.total} subtasks done" },
    ).joinToString(", ")
}

// Menus

/** A menu's row with what's picked now ticked. */
@Composable
fun PickItem(text: String, picked: Boolean, enabled: Boolean = true, detail: String? = null, leading: (@Composable () -> Unit)? = null, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(text, maxLines = 1, overflow = TextOverflow.Ellipsis) },
        enabled = enabled,
        leadingIcon = leading,
        trailingIcon = {
            if (picked) Icon(Line.Check, "Picked", Modifier.size(16.dp), tint = LocalSignals.current.accent)
            else if (detail != null) Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        },
        onClick = onClick,
    )
}

/** A row that opens more of the menu, saying what's picked there now. */
@Composable
fun MoreItem(text: String, icon: ImageVector? = null, now: String? = null, onClick: () -> Unit) {
    DropdownMenuItem(
        text = { Text(text) },
        leadingIcon = icon?.let { { Icon(it, null, Modifier.size(18.dp)) } },
        trailingIcon = {
            Row(verticalAlignment = Alignment.CenterVertically) {
                now?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1) }
                Icon(Line.ChevronRight, null, Modifier.size(16.dp), tint = LocalSignals.current.faint)
            }
        },
        onClick = onClick,
    )
}

/** The way back from there. */
@Composable
fun BackItem(title: String, onClick: () -> Unit) {
    DropdownMenuItem(text = { Text(title, style = MaterialTheme.typography.titleMedium) }, leadingIcon = { Icon(Line.ChevronLeft, "Back", Modifier.size(18.dp)) }, onClick = onClick)
    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
}

val priorityPicks = listOf("Urgent" to "urgent", "High" to "high", "Medium" to "medium", "Low" to "low", "No priority" to null)

@Composable
fun PriorityItems(task: PhoneTask, store: TasksStore, close: () -> Unit) {
    for ((title, value) in priorityPicks) PickItem(title, task.priority == value) { close(); store.change(task, listOf(TaskEdit.Priority(value))) }
}

private enum class MenuPage { MAIN, STATUS, PRIORITY, DUE }

/** The menu a row shows when held, the Mac's right-click menu less what the phone can't do yet. */
@Composable
fun TaskMenu(task: PhoneTask, state: TasksState, actions: TaskActions, expanded: Boolean, close: () -> Unit) {
    var page by remember { mutableStateOf(MenuPage.MAIN) }
    LaunchedEffect(expanded) { if (expanded) page = MenuPage.MAIN }
    val context = LocalContext.current
    val store = actions.store
    DropdownMenu(expanded = expanded, onDismissRequest = close) {
        when (page) {
            MenuPage.MAIN -> {
                ActionItem("Open", Line.ArrowUpRight) { close(); actions.open(task) }
                ActionItem(if (task.isClosed) "Reopen" else "Mark done", if (task.isClosed) Line.Reload else Line.CheckCircle) { close(); store.tick(task) }
                if (state.input.canEdit) {
                    if (task.id in state.finished && state.input.canSettle) ActionItem("It isn't finished", Line.Close) { close(); store.notFinished(task) }
                    MoreItem("Status", Line.Circle) { page = MenuPage.STATUS }
                    MoreItem("Priority", Line.Flag) { page = MenuPage.PRIORITY }
                    MoreItem("Due", Line.Calendar) { page = MenuPage.DUE }
                }
                ActionItem("Copy title", Line.Copy) { close(); copyText(context, "Task", task.title) }
                if (!state.input.canEdit) {
                    Text(
                        "Update Threadbear on your Mac to change status, priority and due dates here.", Modifier.width(240.dp).padding(horizontal = 16.dp, vertical = 8.dp),
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            MenuPage.STATUS -> { BackItem("Status") { page = MenuPage.MAIN }; StatusItems(task, store, close) }
            MenuPage.PRIORITY -> { BackItem("Priority") { page = MenuPage.MAIN }; PriorityItems(task, store, close) }
            MenuPage.DUE -> {
                BackItem("Due") { page = MenuPage.MAIN }
                val now = TaskDates.findDueDay(task.due)
                for (pick in TaskDates.listDuePicks(state.today)) {
                    PickItem(pick.title, now == pick.day, detail = TaskDates.shortTitle(pick.day)) { close(); store.change(task, listOf(TaskEdit.Due(pick.day.toString()))) }
                }
                PickItem("Pick a day…", false) { close(); actions.showDue(task) }
                if (task.due != null) PickItem("No due date", false) { close(); store.change(task, listOf(TaskEdit.Due(null))) }
            }
        }
    }
}

/** A line with its icon: the Mac offline, tasks that couldn't load, a change put back. */
@Composable
fun TaskNote(text: String, icon: ImageVector, modifier: Modifier = Modifier) {
    val grey = MaterialTheme.colorScheme.onSurfaceVariant
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, Modifier.size(16.dp), tint = grey)
        Spacer(Modifier.width(8.dp))
        Text(text, style = MaterialTheme.typography.bodySmall, color = grey)
    }
}
