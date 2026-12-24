package com.mikerosoft.threadbear.android.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberSwipeToDismissBoxState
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.mikerosoft.threadbear.kit.TaskBoardColumn
import com.mikerosoft.threadbear.kit.TaskLine
import com.mikerosoft.threadbear.kit.TaskStatus
import com.mikerosoft.threadbear.kit.TaskView
import com.mikerosoft.threadbear.kit.TaskViewRow
import com.mikerosoft.threadbear.kit.TasksState
import kotlinx.coroutines.launch

/**
 * The List: every task full width under the sort's and group's headings,
 * subtasks folding under their parent. Swipe a row right to tick it off, left
 * for its due date, and hold it for the rest.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TasksList(state: TasksState, actions: TaskActions) {
    val store = actions.store
    if (state.sections.all { it.rows.isEmpty() } && state.hiddenClosedCount == 0) return NoTasks(state)
    val list = rememberLazyListState()
    // A different view, order or grouping starts at its top; coming back to this one doesn't.
    val shown = "${state.filter.storageKey} ${state.sort.wire} ${state.group.wire}"
    var last by rememberSaveable { mutableStateOf(shown) }
    LaunchedEffect(shown) {
        if (last == shown) return@LaunchedEffect
        last = shown
        list.scrollToItem(0)
    }
    LazyColumn(Modifier.fillMaxSize(), list, contentPadding = PaddingValues(bottom = 16.dp)) {
        for ((section, rows) in state.sections) {
            if (section.title.isNotEmpty()) stickyHeader(key = "h:${section.key}") { ListHeading(section.title, section.lines.size) }
            // Its heading too: a task in two projects is under both.
            items(rows, key = { "${section.key}/${it.id}" }) { row ->
                when (row) {
                    is TaskViewRow.Task -> TaskListRow(row, state, actions, Modifier.animateItem())
                    is TaskViewRow.Quiet -> Row(
                        Modifier.animateItem().fillMaxWidth().clickable { store.flip(TaskView.quietKey(row.parent.id)) }
                            .heightIn(min = 40.dp).padding(start = (56 + row.depth * 22).dp, end = 16.dp).alpha(0.7f),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        val grey = MaterialTheme.colorScheme.onSurfaceVariant
                        Icon(if (row.open) Line.ChevronDown else Line.ChevronRight, if (row.open) "Hide" else "Show", Modifier.size(14.dp), tint = grey)
                        Spacer(Modifier.width(8.dp))
                        Text("${row.count} quiet for over two weeks", style = MaterialTheme.typography.bodySmall, color = grey)
                    }
                }
            }
        }
        if (state.hiddenClosedCount > 0) {
            item(key = "closed") {
                TextButton(onClick = { store.choose(state.choices.copy(show = state.choices.show.copy(closed = true))) }, modifier = Modifier.padding(start = 8.dp)) {
                    Text("${state.hiddenClosedCount} done or dropped")
                }
            }
        }
    }
}

@Composable
private fun NoTasks(state: TasksState) {
    Text(if (state.query.isBlank()) "No tasks here" else "No tasks match", color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun ListHeading(title: String, count: Int) {
    Row(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.background).padding(start = 20.dp, top = 12.dp, bottom = 6.dp)
            .semantics(mergeDescendants = true) { heading() },
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(title, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text("$count", style = MaterialTheme.typography.labelLarge, color = LocalSignals.current.faint)
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
private fun TaskListRow(row: TaskViewRow.Task, state: TasksState, actions: TaskActions, modifier: Modifier) {
    val t = row.line.task
    val colors = MaterialTheme.colorScheme
    var menu by remember { mutableStateOf(false) }
    val swipe = rememberSwipeToDismissBoxState()
    LaunchedEffect(swipe.currentValue) {
        when (swipe.currentValue) {
            SwipeToDismissBoxValue.StartToEnd -> actions.store.tick(t)
            SwipeToDismissBoxValue.EndToStart -> actions.showDue(t)
            SwipeToDismissBoxValue.Settled -> return@LaunchedEffect
        }
        swipe.reset()
    }
    Box(modifier) {
        SwipeToDismissBox(
            state = swipe,
            enableDismissFromEndToStart = state.input.canEdit,
            backgroundContent = {
                val ticking = swipe.dismissDirection == SwipeToDismissBoxValue.StartToEnd
                Box(
                    Modifier.fillMaxSize().background(if (ticking && !t.isClosed) LocalSignals.current.done else colors.surfaceContainerHigh).padding(horizontal = 24.dp),
                    contentAlignment = if (ticking) Alignment.CenterStart else Alignment.CenterEnd,
                ) {
                    Icon(
                        if (!ticking) Line.Calendar else if (t.isClosed) Line.Reload else Line.Check, null, Modifier.size(22.dp),
                        tint = if (ticking && !t.isClosed) Color.White else colors.onSurface,
                    )
                }
            },
        ) {
            Row(
                Modifier.fillMaxWidth().background(colors.background).padding(start = (6 + row.depth * 22).dp, end = 6.dp).alpha(if (row.quiet) 0.55f else 1f),
                verticalAlignment = Alignment.Top,
            ) {
                Box(Modifier.padding(top = 2.dp)) { TickButton(t, row.line.status, actions.store) }
                TaskRowLabel(
                    row.line, state, showsProjects = row.depth == 0,
                    modifier = Modifier.weight(1f).combinedClickable(onLongClick = { menu = true }) { actions.open(t) }
                        .taskSemantics(row.line, state, actions) { menu = true }.heightIn(min = 48.dp).padding(start = 4.dp, end = 8.dp, top = 11.dp, bottom = 11.dp),
                )
                row.open?.let { open ->
                    Box(Modifier.size(44.dp).clip(CircleShape).clickable { actions.store.flip(t.id) }, contentAlignment = Alignment.Center) {
                        Icon(
                            if (open) Line.ChevronDown else Line.ChevronRight, "${if (open) "Hide" else "Show"} subtasks of ${t.title}",
                            Modifier.size(18.dp), tint = LocalSignals.current.faint,
                        )
                    }
                }
            }
        }
        Box(Modifier.padding(start = 56.dp)) { TaskMenu(t, state, actions, menu) { menu = false } }
    }
}

/**
 * The Board: one status column a screen, the next one peeking in, swiped
 * between or picked from the tabs above, which sit under their status group.
 * No swipes on the cards, which would fight the paging: tap one to open it,
 * hold for its menu.
 */
@Composable
fun TasksBoard(state: TasksState, actions: TaskActions) {
    val columns = state.columns
    if (columns.isEmpty()) return NoTasks(state)
    val pager = rememberPagerState { columns.size }
    val scope = rememberCoroutineScope()
    // The column you're on stays on screen when one before it comes or goes.
    var shown by remember { mutableStateOf<TaskStatus?>(null) }
    val statuses = columns.map { it.status }
    LaunchedEffect(statuses) { statuses.indexOf(shown).takeIf { it >= 0 && it != pager.currentPage }?.let { pager.scrollToPage(it) } }
    LaunchedEffect(pager.settledPage, statuses) { if (!pager.isScrollInProgress) shown = statuses.getOrNull(pager.settledPage) }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, top = 4.dp), horizontalArrangement = Arrangement.spacedBy(28.dp)) {
            for ((group, own) in columns.withIndex().groupBy { it.value.status.group }) {
                Column {
                    Text(group.title, Modifier.semantics { heading() }, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) {
                        for ((i, column) in own) BoardTab(column, i == pager.currentPage) { scope.launch { pager.animateScrollToPage(i) } }
                    }
                }
            }
        }
        HorizontalPager(
            pager, Modifier.weight(1f).padding(top = 8.dp), contentPadding = PaddingValues(start = 16.dp, end = 32.dp), pageSpacing = 12.dp,
            key = { columns.getOrNull(it)?.status?.word ?: it },
        ) { page -> columns.getOrNull(page)?.let { BoardColumn(it, state, actions) } }
    }
}

@Composable
private fun BoardTab(column: TaskBoardColumn, on: Boolean, pick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val view = remember { BringIntoViewRequester() }
    LaunchedEffect(on) { if (on) view.bringIntoView() }
    Column(
        Modifier.bringIntoViewRequester(view).width(IntrinsicSize.Max).selectable(on, role = Role.Tab, onClick = pick).heightIn(min = 44.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(
                column.status.title, style = MaterialTheme.typography.bodyLarge, fontWeight = if (on) FontWeight.SemiBold else null, maxLines = 1,
                color = if (on) colors.onSurface else colors.onSurfaceVariant,
            )
            Text("${column.lines.size}", style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)
        }
        Box(Modifier.padding(top = 4.dp).fillMaxWidth().height(2.5.dp).clip(CircleShape).background(if (on) colors.onSurface else Color.Transparent))
    }
}

@Composable
private fun BoardColumn(column: TaskBoardColumn, state: TasksState, actions: TaskActions) {
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxSize().clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp)).background(colors.surfaceContainerLow)) {
        Row(
            Modifier.padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 10.dp).semantics(mergeDescendants = true) { heading() },
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            TaskStatusMark(column.status, 20.dp)
            Text(column.status.title, style = MaterialTheme.typography.titleMedium)
            Text("${column.lines.size}", style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
        }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(start = 8.dp, end = 8.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(column.lines, key = { it.task.id }) { BoardCard(it, state, actions, Modifier.animateItem()) }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BoardCard(line: TaskLine, state: TasksState, actions: TaskActions, modifier: Modifier) {
    var menu by remember { mutableStateOf(false) }
    Box(modifier) {
        TaskRowLabel(
            line, state,
            Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(MaterialTheme.colorScheme.surfaceContainerHigh)
                .combinedClickable(onLongClick = { menu = true }) { actions.open(line.task) }
                .taskSemantics(line, state, actions) { menu = true }.padding(horizontal = 14.dp, vertical = 12.dp),
            showsStatus = false,
        )
        TaskMenu(line.task, state, actions, menu) { menu = false }
    }
}
