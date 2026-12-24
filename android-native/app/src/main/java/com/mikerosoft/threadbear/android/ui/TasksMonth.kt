package com.mikerosoft.threadbear.android.ui

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import com.mikerosoft.threadbear.kit.MonthPanel
import com.mikerosoft.threadbear.kit.PhoneTask
import com.mikerosoft.threadbear.kit.TaskDates
import com.mikerosoft.threadbear.kit.TaskDot
import com.mikerosoft.threadbear.kit.TaskEdit
import com.mikerosoft.threadbear.kit.TaskLine
import com.mikerosoft.threadbear.kit.TaskMonthLayout
import com.mikerosoft.threadbear.kit.TasksState
import java.time.LocalDate
import kotlin.math.roundToInt

/** Somewhere a dragged task can be let go: a day, or no due date. */
private data class DropSpot(val due: String?)

/** A task picked up from under the grid, on its way to a day. */
@Stable
private class MonthDrag {
    var task by mutableStateOf<PhoneTask?>(null)
    /** Where the finger is, in the window. */
    var at by mutableStateOf(Offset.Zero)
    var over by mutableStateOf<DropSpot?>(null)
    val spots = HashMap<DropSpot, Rect>()

    fun move(to: Offset) {
        at = to
        look()
    }

    /** What's under the finger now: the grid may have scrolled there by itself. */
    fun look() { over = spots.entries.firstOrNull { it.value.contains(at) }?.key }
}

/**
 * The Month: a Monday-first grid with a dot for each task due (late red,
 * urgent orange, today's in the accent, the rest grey), the Mac's two buttons
 * for tasks due before the month and with no date, then the chosen day's
 * tasks and the days after that have some. Hold a task and drag it onto a day
 * to move it there, or let go without moving for its menu. A plain column,
 * not a lazy one: a dragged row has to stay while the grid scrolls into view.
 */
@Composable
fun TasksMonth(state: TasksState, actions: TaskActions) {
    val layout = state.monthLayout ?: return
    val store = actions.store
    val drag = remember { MonthDrag() }
    val scroll = rememberScrollState()
    var frame by remember { mutableStateOf(Rect.Zero) }
    DragScroll(drag, scroll) { frame }
    Box(Modifier.fillMaxSize().onGloballyPositioned { frame = it.boundsInRoot() }) {
        Column(Modifier.fillMaxSize().verticalScroll(scroll).padding(bottom = 24.dp)) {
            Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(TaskDates.monthTitle(layout.month), Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleLarge)
                IconButton(onClick = { store.showMonth(-1) }) { Icon(Line.ChevronLeft, "Previous month", Modifier.size(22.dp)) }
                IconButton(onClick = { store.showMonth(1) }) { Icon(Line.ChevronRight, "Next month", Modifier.size(22.dp)) }
                TextButton(onClick = store::showToday) { Text("Today") }
            }
            Column(Modifier.padding(horizontal = 8.dp)) {
                Row(Modifier.clearAndSetSemantics {}.padding(bottom = 4.dp)) {
                    for (name in TaskDates.weekdayNames) {
                        Text(name.take(1), Modifier.weight(1f), textAlign = TextAlign.Center, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                for (week in layout.weeks) Row { for (day in week) DayCell(day, layout, state, actions, drag, Modifier.weight(1f)) }
            }
            Row(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                val late = layout.overdueFromBefore.size
                if (late > 0) MonthPill("$late overdue from before", LocalSignals.current.failed, state, MonthPanel.OVERDUE_FROM_BEFORE, actions)
                val none = layout.undated.size
                val spot = DropSpot(null)
                MonthPill(
                    if (none > 0) "$none with no due date" else "No due date", MaterialTheme.colorScheme.onSurface, state, MonthPanel.UNDATED, actions,
                    Modifier.dropSpot(drag, spot), lit = drag.over == spot,
                )
            }
            UnderTheGrid(layout, state, actions, drag)
        }
        drag.task?.let { DraggedTask(it, drag.at - frame.topLeft) }
    }
}

/** Scrolls the grid back into view while a task's held near the top, and on down near the bottom. */
@Composable
private fun DragScroll(drag: MonthDrag, scroll: ScrollState, frame: () -> Rect) {
    val dragging = drag.task != null
    LaunchedEffect(dragging) {
        while (dragging) {
            withFrameNanos { }
            val f = frame()
            val edge = f.height * 0.18f
            val y = drag.at.y
            val by = if (y < f.top + edge) -EDGE_SPEED else if (y > f.bottom - edge) EDGE_SPEED else continue
            if (scroll.scrollBy(by) != 0f) drag.look()
        }
    }
}

private const val EDGE_SPEED = 18f

@Composable
private fun DraggedTask(task: PhoneTask, at: Offset) {
    Surface(
        Modifier.offset { IntOffset((at.x - 40.dp.toPx()).roundToInt().coerceAtLeast(0), (at.y - 64.dp.toPx()).roundToInt()) }.widthIn(max = 260.dp),
        shape = RoundedCornerShape(14.dp), color = MaterialTheme.colorScheme.surfaceContainerHighest, shadowElevation = 8.dp,
    ) {
        Text(task.title, Modifier.padding(horizontal = 14.dp, vertical = 10.dp), style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun Modifier.dropSpot(drag: MonthDrag, spot: DropSpot): Modifier {
    DisposableEffect(drag, spot) { onDispose { drag.spots -= spot } }
    return onGloballyPositioned { drag.spots[spot] = it.boundsInRoot() }
}

/** A day in the grid: today ringed, the chosen day filled, up to three dots, and lit up while a task's dragged over it. */
@Composable
private fun DayCell(day: LocalDate, layout: TaskMonthLayout, state: TasksState, actions: TaskActions, drag: MonthDrag, modifier: Modifier) {
    val colors = MaterialTheme.colorScheme
    val signals = LocalSignals.current
    val isToday = day == state.today
    val selected = day == state.selectedDay && state.monthPanel == null
    val spot = DropSpot(day.toString())
    val lit = drag.over == spot
    val count = layout.days[day]?.size ?: 0
    val shape = RoundedCornerShape(12.dp)
    Column(
        modifier.dropSpot(drag, spot).clip(shape)
            .then(if (lit) Modifier.background(signals.accent.copy(alpha = 0.22f)).border(2.dp, signals.accent, shape) else Modifier)
            .selectable(selected, role = Role.Button) { actions.store.showDay(day) }
            .semantics {
                contentDescription = "${if (isToday) "Today, " else ""}${TaskDates.mediumTitle(day)}${if (count == 0) "" else ", $count ${if (count == 1) "task" else "tasks"}"}"
            }
            .heightIn(min = 52.dp).padding(vertical = 3.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(
            Modifier.size(36.dp).then(
                if (selected) Modifier.background(colors.onSurface, CircleShape) else if (isToday) Modifier.border(2.dp, signals.accent, CircleShape) else Modifier,
            ),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                "${day.dayOfMonth}", style = MaterialTheme.typography.bodyLarge, fontWeight = if (isToday || selected) FontWeight.SemiBold else null,
                color = if (selected) colors.background else if (day.month == layout.month.month) colors.onSurface else signals.faint, modifier = Modifier.clearAndSetSemantics {},
            )
        }
        Row(Modifier.height(5.dp), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
            for (dot in layout.listDots(day, state.today)) {
                val color = when (dot) {
                    TaskDot.LATE -> signals.failed
                    TaskDot.URGENT -> Color(0xFFFF9500)
                    TaskDot.TODAY -> signals.accent
                    TaskDot.OTHER -> colors.onSurfaceVariant
                }
                Box(Modifier.size(5.dp).background(color, CircleShape))
            }
        }
    }
}

/** One of the two buttons under the grid: lists its tasks in place of the days. */
@Composable
private fun MonthPill(text: String, tint: Color, state: TasksState, panel: MonthPanel, actions: TaskActions, modifier: Modifier = Modifier, lit: Boolean = false) {
    val on = state.monthPanel == panel
    Box(
        modifier.clip(CircleShape).background(tint.copy(alpha = if (on || lit) 0.3f else 0.12f)).then(if (on || lit) Modifier.border(1.dp, tint, CircleShape) else Modifier)
            .selectable(on, role = Role.Button) { actions.store.showPanel(if (on) null else panel) }.heightIn(min = 36.dp).padding(horizontal = 14.dp),
        contentAlignment = Alignment.Center,
    ) { Text(text, style = MaterialTheme.typography.bodyMedium, color = tint, maxLines = 1) }
}

@Composable
private fun UnderTheGrid(layout: TaskMonthLayout, state: TasksState, actions: TaskActions, drag: MonthDrag) {
    val grey = MaterialTheme.colorScheme.onSurfaceVariant
    @Composable
    fun part(title: String, lines: List<TaskLine>, tint: Color, none: String, showsDue: Boolean) {
        Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = 14.dp, bottom = 4.dp).semantics(mergeDescendants = true) { heading() }) {
            Text(title, Modifier.weight(1f), style = MaterialTheme.typography.labelLarge, color = tint)
            if (lines.isNotEmpty()) Text("${lines.size}", style = MaterialTheme.typography.labelLarge, color = grey)
        }
        if (lines.isEmpty()) Text(none, Modifier.padding(horizontal = 20.dp, vertical = 8.dp), style = MaterialTheme.typography.bodyMedium, color = grey)
        for (line in lines) key(title, line.task.id) { MonthRow(line, state, actions, drag, showsDue) }
    }
    when (state.monthPanel) {
        MonthPanel.UNDATED -> part("No due date", layout.undated, grey, "None", showsDue = true)
        MonthPanel.OVERDUE_FROM_BEFORE -> part("Overdue from before", layout.overdueFromBefore, LocalSignals.current.failed, "None", showsDue = true)
        null -> for ((day, lines) in layout.listAgenda(state.selectedDay)) {
            val isToday = day == state.today
            val title = TaskDates.mediumTitle(day)
            part(if (isToday) "Today, $title" else title, lines, if (isToday) LocalSignals.current.accent else grey, "Nothing due", showsDue = false)
        }
    }
}

/** A task under the grid: tap to open, hold for its menu, hold and move to drag it onto a day. */
@Composable
private fun MonthRow(line: TaskLine, state: TasksState, actions: TaskActions, drag: MonthDrag, showsDue: Boolean) {
    val t = line.task
    val haptics = LocalHapticFeedback.current
    var menu by remember { mutableStateOf(false) }
    var place by remember { mutableStateOf<LayoutCoordinates?>(null) }
    val task by rememberUpdatedState(t)
    val canEdit by rememberUpdatedState(state.input.canEdit)
    DisposableEffect(t.id) { onDispose { if (drag.task?.id == t.id) { drag.task = null; drag.over = null } } }
    Column(Modifier.alpha(if (drag.task?.id == t.id) 0.4f else 1f)) {
        Row(Modifier.fillMaxWidth().padding(start = 6.dp, end = 16.dp), verticalAlignment = Alignment.Top) {
            Box(Modifier.padding(top = 2.dp)) { TickButton(t, line.status, actions.store) }
            Box(Modifier.weight(1f)) {
                TaskRowLabel(
                    line, state, showsDue = showsDue,
                    modifier = Modifier.fillMaxWidth().onGloballyPositioned { place = it }.clickable { actions.open(t) }
                        .pointerInput(t.id) {
                            fun root(p: Offset) = (place?.takeIf { it.isAttached }?.positionInRoot() ?: Offset.Zero) + p
                            var moved = false
                            detectDragGesturesAfterLongPress(
                                onDragStart = { moved = false; haptics.performHapticFeedback(HapticFeedbackType.LongPress) },
                                onDrag = { change, _ ->
                                    if (canEdit) {
                                        moved = true
                                        drag.task = task
                                        drag.move(root(change.position))
                                    }
                                },
                                onDragCancel = { drag.task = null; drag.over = null },
                                onDragEnd = {
                                    val spot = drag.over
                                    if (!moved) menu = true
                                    else if (spot != null && spot.due != task.due) actions.store.change(task, listOf(TaskEdit.Due(spot.due)))
                                    drag.task = null
                                    drag.over = null
                                },
                            )
                        }
                        .taskSemantics(line, state, actions) { menu = true }.heightIn(min = 48.dp).padding(start = 4.dp, top = 11.dp, bottom = 11.dp),
                )
                TaskMenu(t, state, actions, menu) { menu = false }
            }
        }
        HorizontalDivider(Modifier.padding(start = 54.dp), color = MaterialTheme.colorScheme.outlineVariant)
    }
}
