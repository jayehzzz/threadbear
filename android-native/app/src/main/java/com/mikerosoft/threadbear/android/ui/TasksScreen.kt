package com.mikerosoft.threadbear.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.mikerosoft.threadbear.android.AppModel
import com.mikerosoft.threadbear.android.LocalModel
import com.mikerosoft.threadbear.android.LocalSnackbar
import com.mikerosoft.threadbear.kit.BackendApi
import com.mikerosoft.threadbear.kit.PhoneProject
import com.mikerosoft.threadbear.kit.PhoneRunner
import com.mikerosoft.threadbear.kit.PhoneSection
import com.mikerosoft.threadbear.kit.ProjectName
import com.mikerosoft.threadbear.kit.TaskFilter
import com.mikerosoft.threadbear.kit.TaskGroup
import com.mikerosoft.threadbear.kit.TaskSort
import com.mikerosoft.threadbear.kit.TaskThreadLive
import com.mikerosoft.threadbear.kit.TasksInput
import com.mikerosoft.threadbear.kit.TasksLayout
import com.mikerosoft.threadbear.kit.TasksState
import com.mikerosoft.threadbear.kit.TasksStore
import kotlinx.coroutines.delay

/** Keeps the page's tasks, folds and search through a rotation and under New task. */
class TasksViewModel(model: AppModel) : ViewModel() {
    val store: TasksStore = model.newTasksStore()
}

/** The runners with Tasks on, and the one to show: the one picked, the main Mac, else the first. */
fun tasksRunners(runners: List<PhoneRunner>, picked: String?): Pair<List<PhoneRunner>, PhoneRunner?> {
    val on = runners.filter { it.taskWorkspace == true }
    return on to (on.firstOrNull { it.runnerId == picked } ?: on.firstOrNull { it.main == true } ?: on.firstOrNull())
}

/** A runner's live projects by name (an older backend's carry no runner). */
fun taskProjects(projects: List<PhoneProject>, runnerId: String?): List<ProjectName> = projects
    .filter { it.archived != true && (it.runnerId == runnerId || it.runnerId == null) }
    .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.title })
    .map { ProjectName(it.id, it.title) }

/**
 * The Tasks page, from the Inbox's Tasks button (the iPhone's TasksPage): the
 * open count, the Mac's views as chips, the tasks as a List, Board or Month,
 * and a bar at the bottom to switch between them beside New. Changes go
 * straight to Convex, so a sleeping Mac still gets them, and show at once
 * ([TasksStore]).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TasksScreen(back: () -> Unit, newTask: (runnerId: String) -> Unit) {
    val model = LocalModel.current
    val store = viewModel(key = "tasks:${model.currentPairingEpoch}") { TasksViewModel(model) }.store
    val state by store.state.collectAsStateWithLifecycle()
    val runners by model.runners.collectAsStateWithLifecycle()
    val backend by model.backend.collectAsStateWithLifecycle()
    var picked by rememberSaveable { mutableStateOf<String?>(null) }
    val (tasked, runner) = tasksRunners(runners, picked)
    val now = rememberNow()

    val runnerId = runner?.runnerId
    LaunchedEffect(backend, runnerId) {
        val b = backend
        if (b != null && runnerId != null) store.follow(b, runnerId)
    }
    LaunchedEffect(now) { store.refreshDay() }
    val input = tasksInput(runner)
    LaunchedEffect(input) { store.give(input) }
    LaunchedEffect(state.editNote) {
        if (state.editNote == null) return@LaunchedEffect
        delay(6000)
        store.clearEditNote()
    }

    var openId by rememberSaveable { mutableStateOf<String?>(null) }
    var dueId by rememberSaveable { mutableStateOf<String?>(null) }
    var searching by rememberSaveable { mutableStateOf(state.query.isNotEmpty()) }
    val actions = remember(store) { TaskActions(store, open = { openId = it.id }, showDue = { dueId = it.id }) }
    fun stopSearching() { searching = false; store.search("") }
    BackHandler(searching) { stopSearching() }
    val typing = WindowInsets.ime.getBottom(LocalDensity.current) > 0

    Scaffold(
        snackbarHost = { SnackbarHost(LocalSnackbar.current) },
        topBar = {
            Column(Modifier.background(MaterialTheme.colorScheme.background)) {
                TopAppBar(
                    navigationIcon = { IconButton(onClick = back) { Icon(Line.Back, "Back", Modifier.size(22.dp)) } },
                    title = {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("Tasks")
                            if (state.loaded) {
                                Spacer(Modifier.width(10.dp))
                                Text("${state.openCount} open", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    },
                    actions = {
                        IconButton(onClick = { if (searching) stopSearching() else searching = true }) {
                            Icon(if (searching) Line.Close else Line.Search, if (searching) "Stop searching" else "Search tasks", Modifier.size(21.dp))
                        }
                        ViewMenu(state, store, tasked, runner) { picked = it }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
                )
                if (searching) TaskSearch(state.query, store::search)
                TaskChips(state, store)
                val note = state.loadNote
                val inset = Modifier.padding(horizontal = 20.dp, vertical = 6.dp)
                if (note != null) TaskNote(note, Line.Alert, inset)
                else if (runner != null && !runner.isOnline(now)) TaskNote("${runner.name} is offline. You can still add and change tasks.", Line.Moon, inset)
            }
        },
        bottomBar = {
            Column {
                AnimatedVisibility(state.editNote != null) { EditNote(state.editNote ?: "", store) }
                if (!typing && runner != null) LayoutBar(state.choices.layout, { store.choose(state.choices.copy(layout = it)) }) { newTask(runner.runnerId) }
            }
        },
    ) { inner ->
        Box(Modifier.fillMaxSize().padding(inner), contentAlignment = Alignment.Center) {
            when {
                runners.isEmpty() || (runner != null && !state.loaded) -> CircularProgressIndicator(Modifier.size(26.dp), strokeWidth = 2.dp)
                runner == null -> Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.padding(32.dp)) {
                    Icon(Line.ListChecks, null, Modifier.size(28.dp), tint = LocalSignals.current.faint)
                    Spacer(Modifier.height(10.dp))
                    Text("Tasks are off", style = MaterialTheme.typography.titleMedium)
                    Text("Turn Tasks on in Threadbear on your Mac.", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                else -> when (state.choices.layout) {
                    TasksLayout.LIST -> TasksList(state, actions)
                    TasksLayout.BOARD -> TasksBoard(state, actions)
                    TasksLayout.MONTH -> TasksMonth(state, actions)
                }
            }
        }
    }

    openId?.let { id -> TaskSheet(id, state, actions, show = { openId = it }) { openId = null } }
    // Over the open task, when it was asked for there.
    dueId?.let { id -> state.tasks[id]?.let { DueSheet(it.task, state.today, store) { dueId = null } } }
}

/** What the page needs from the rest of the app. */
@Composable
private fun tasksInput(runner: PhoneRunner?): TasksInput {
    val model = LocalModel.current
    val api by model.apiVersions.collectAsStateWithLifecycle()
    val views by model.taskViews.collectAsStateWithLifecycle()
    val projects by model.projects.collectAsStateWithLifecycle()
    val inbox by model.inbox.collectAsStateWithLifecycle()
    // Put-away ones only while their heading's open, as the iPhone.
    val asleep by model.putAway(PhoneSection.HIBERNATING).collectAsStateWithLifecycle()
    val archived by model.putAway(PhoneSection.ARCHIVED).collectAsStateWithLifecycle()
    val live = remember(inbox, asleep, archived) {
        listOfNotNull(archived, asleep, inbox).flatten().mapNotNull { t ->
            if (t.needsYou) t.threadId to TaskThreadLive.NEEDS_YOU else if (t.isBusy) t.threadId to TaskThreadLive.RUNNING else null
        }.toMap()
    }
    val names = remember(projects, runner?.runnerId) { taskProjects(projects, runner?.runnerId) }
    return TasksInput(
        views, names, live, canEdit = api >= BackendApi.TASK_EDIT, canSettle = api >= BackendApi.AGENT_FINISHED,
        agentFinished = runner?.agentFinished.orEmpty().associate { it.taskId to it.threadId },
    )
}

/** Why a change was put back, for a few seconds. */
@Composable
fun EditNote(note: String, store: TasksStore, modifier: Modifier = Modifier) {
    Surface(
        onClick = store::clearEditNote, shape = RoundedCornerShape(14.dp), color = MaterialTheme.colorScheme.inverseSurface,
        contentColor = MaterialTheme.colorScheme.inverseOnSurface,
        modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Row(Modifier.padding(horizontal = 14.dp, vertical = 11.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Line.Alert, null, Modifier.size(17.dp))
            Spacer(Modifier.width(10.dp))
            Text(note, style = MaterialTheme.typography.bodyMedium, maxLines = 3, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun TaskSearch(query: String, change: (String) -> Unit) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) {
        withFrameNanos { }
        if (query.isEmpty()) runCatching { focus.requestFocus() }
    }
    Row(
        Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 6.dp).clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.colorScheme.surfaceContainerHigh).padding(horizontal = 12.dp).height(40.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(Line.Search, null, Modifier.size(17.dp), tint = LocalSignals.current.faint)
        Spacer(Modifier.width(8.dp))
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
            if (query.isEmpty()) Text("Search tasks", style = MaterialTheme.typography.bodyLarge, color = LocalSignals.current.faint)
            BasicTextField(
                query, change, Modifier.fillMaxWidth().focusRequester(focus), singleLine = true,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
                cursorBrush = SolidColor(MaterialTheme.colorScheme.primary), keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            )
        }
    }
}

/**
 * The view chips: the Mac's views with their counts (its saved ones once
 * synced), then Project, a menu of every project, showing the one picked.
 */
@Composable
private fun TaskChips(state: TasksState, store: TasksStore) {
    val chosen = state.filter as? TaskFilter.Project
    val list = rememberLazyListState(if (chosen != null) state.chips.size else state.chips.indexOf(state.filter).coerceAtLeast(0))
    LazyRow(state = list, horizontalArrangement = Arrangement.spacedBy(8.dp), contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp)) {
        items(state.chips, key = { it.storageKey }) { f ->
            val n = state.counts[f] ?: 0
            val title = state.title(f)
            ChipFace(
                title, n, state.filter == f, Modifier.semantics { contentDescription = "$title, $n open" },
                tint = if (f == TaskFilter.NeedsYou && n > 0) LocalSignals.current.needsYou else null,
            ) { store.pick(f) }
        }
        item(key = "project") {
            var open by remember { mutableStateOf(false) }
            val title = chosen?.let { state.projectTitle(it.id) } ?: "Project"
            Box {
                ChipFace(title, chosen?.let { state.projectCounts[it.id] } ?: 0, chosen != null, icon = Line.ChevronDown) { open = true }
                DropdownMenu(open, onDismissRequest = { open = false }, modifier = Modifier.heightIn(max = 420.dp)) {
                    for (p in state.input.projects) {
                        PickItem(p.title, p.id == chosen?.id, detail = state.projectCounts[p.id]?.toString()) { open = false; store.pick(TaskFilter.Project(p.id)) }
                    }
                }
            }
        }
    }
}

@Composable
private fun ChipFace(title: String, count: Int, on: Boolean, modifier: Modifier = Modifier, tint: Color? = null, icon: ImageVector? = null, pick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val text = if (on) colors.background else tint ?: colors.onSurface
    Row(
        modifier.clip(CircleShape).background(if (on) colors.onSurface else colors.surfaceContainerHigh)
            .selectable(on, role = Role.Tab, onClick = pick).heightIn(min = 36.dp).padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(title, style = MaterialTheme.typography.bodyMedium, fontWeight = if (on) FontWeight.SemiBold else null, color = text, maxLines = 1)
        if (count > 0) {
            Text("$count", style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"), color = if (on) text.copy(alpha = 0.7f) else colors.onSurfaceVariant)
        }
        icon?.let { Icon(it, null, Modifier.size(13.dp), tint = text) }
    }
}

private enum class ViewPage { MAIN, MAC, SORT, GROUP }

/**
 * Sort, group and which tasks show, in one menu, dotted while it's off the
 * defaults; the Mac to read from when more than one has Tasks on.
 */
@Composable
private fun ViewMenu(state: TasksState, store: TasksStore, runners: List<PhoneRunner>, runner: PhoneRunner?, pickRunner: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    var page by remember { mutableStateOf(ViewPage.MAIN) }
    val choices = state.choices
    Box {
        IconButton(onClick = { page = ViewPage.MAIN; open = true }) {
            Box {
                Icon(Line.Filter, "Sort and filter tasks", Modifier.size(21.dp))
                if (choices.isCustomized) Box(Modifier.align(Alignment.TopEnd).size(7.dp).clip(CircleShape).background(LocalSignals.current.accent))
            }
        }
        DropdownMenu(open, onDismissRequest = { open = false }) {
            fun back() { page = ViewPage.MAIN }
            when (page) {
                ViewPage.MAIN -> {
                    if (runners.size > 1 && runner != null) MoreItem("Mac", Line.Laptop, runner.name) { page = ViewPage.MAC }
                    // A saved view's own sort or grouping holds while it's picked, and only the Mac changes a view.
                    if (state.view?.sort == null) MoreItem("Sort by", Line.ArrowDown, state.sort.title) { page = ViewPage.SORT }
                    if (state.view?.group == null) MoreItem("Group by", Line.Layers, state.group.title) { page = ViewPage.GROUP }
                    val fixed = listOfNotNull(state.view?.sort?.let { "sorted by ${it.title.lowercase()}" }, state.view?.group?.takeIf { it != TaskGroup.NONE }?.let { "grouped by ${it.title.lowercase()}" })
                    if (fixed.isNotEmpty()) {
                        Text(
                            "This view is ${fixed.joinToString(" and ")}. Change it on your Mac or the website.", Modifier.width(260.dp).padding(horizontal = 16.dp, vertical = 8.dp),
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    val show = choices.show
                    PickItem("Done and dropped", show.closed) { store.choose(choices.copy(show = show.copy(closed = !show.closed))) }
                    PickItem("Subtasks as their own rows", show.subtaskRows) { store.choose(choices.copy(show = show.copy(subtaskRows = !show.subtaskRows))) }
                    PickItem("Tasks agents added", show.agentAdded) { store.choose(choices.copy(show = show.copy(agentAdded = !show.agentAdded))) }
                }
                ViewPage.MAC -> {
                    BackItem("Mac", ::back)
                    for (r in runners) PickItem(r.name, r.runnerId == runner?.runnerId) { open = false; pickRunner(r.runnerId) }
                }
                ViewPage.SORT -> {
                    BackItem("Sort by", ::back)
                    for (s in TaskSort.entries) PickItem(s.title, state.sort == s) { open = false; store.choose(choices.copy(sort = s)) }
                }
                ViewPage.GROUP -> {
                    BackItem("Group by", ::back)
                    for (g in TaskGroup.entries) PickItem(g.title, state.group == g) { open = false; store.choose(choices.copy(group = g)) }
                }
            }
        }
    }
}

/** The bar at the bottom: List, Board and Month, and New task beside them. */
@Composable
private fun LayoutBar(layout: TasksLayout, pick: (TasksLayout) -> Unit, newTask: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth().background(colors.background).navigationBarsPadding().padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(Modifier.weight(1f).height(52.dp).clip(CircleShape).background(colors.surfaceContainerHigh).padding(5.dp)) {
            for (item in TasksLayout.entries) {
                val on = item == layout
                Row(
                    Modifier.weight(1f).fillMaxHeight().clip(CircleShape).background(if (on) colors.outline else Color.Transparent)
                        .selectable(on, role = Role.Tab) { pick(item) },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center,
                ) {
                    val tint = if (on) colors.onSurface else colors.onSurfaceVariant
                    Icon(
                        when (item) { TasksLayout.LIST -> Line.List; TasksLayout.BOARD -> Line.Columns; TasksLayout.MONTH -> Line.Calendar },
                        null, Modifier.size(17.dp), tint = tint,
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(item.title, style = MaterialTheme.typography.labelLarge, color = tint, maxLines = 1, textAlign = TextAlign.Center)
                }
            }
        }
        Box(
            Modifier.size(52.dp).clip(CircleShape).background(colors.primary).clickable(role = Role.Button, onClick = newTask),
            contentAlignment = Alignment.Center,
        ) { Icon(Line.Plus, "New task", Modifier.size(24.dp), tint = colors.onPrimary) }
    }
}
