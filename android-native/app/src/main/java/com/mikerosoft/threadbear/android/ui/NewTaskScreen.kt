package com.mikerosoft.threadbear.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.mikerosoft.threadbear.android.LocalModel
import com.mikerosoft.threadbear.android.LocalSnackbar
import com.mikerosoft.threadbear.kit.BackendApi
import com.mikerosoft.threadbear.kit.NewTask
import com.mikerosoft.threadbear.kit.TaskCapture
import com.mikerosoft.threadbear.kit.TaskChoice
import com.mikerosoft.threadbear.kit.TaskDates
import com.mikerosoft.threadbear.kit.TaskPicks
import java.time.LocalDate
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/**
 * The New task box (the iPhone's NewTaskSheet, the Mac's task_capture.rs):
 * one box to type or dictate everything into, then a chip for each field. A
 * chip left alone is on automatic, in the accent with "auto": the runner's
 * model fills it in from the words after the save. Picking anything in a
 * chip's menu, even "No priority", makes it yours; its menu's Automatic hands
 * it back. The save goes straight to Convex, so a sleeping Mac still gets it.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun NewTaskScreen(openedFrom: String?, close: () -> Unit) {
    val model = LocalModel.current
    val keyboard = LocalSoftwareKeyboardController.current
    val colors = MaterialTheme.colorScheme
    val signals = LocalSignals.current
    val runners by model.runners.collectAsStateWithLifecycle()
    val backend by model.backend.collectAsStateWithLifecycle()
    val api by model.apiVersions.collectAsStateWithLifecycle()
    val allProjects by model.projects.collectAsStateWithLifecycle()
    var picked by rememberSaveable { mutableStateOf(openedFrom) }
    val (tasked, runner) = tasksRunners(runners, picked)
    val runnerId = runner?.runnerId
    val projects = remember(allProjects, runnerId) { taskProjects(allProjects, runnerId) }
    // A backend that fills fields in; an older one gets the title, details and project.
    val autoFill = api >= BackendApi.TASK_AUTO_FILL

    val text = rememberTextFieldState()
    var picks by remember { mutableStateOf(TaskPicks()) }
    var knownTags by remember { mutableStateOf(emptyList<String>()) }
    var saving by remember { mutableStateOf(false) }
    var refused by remember { mutableStateOf<String?>(null) }
    var addingTag by remember { mutableStateOf(false) }
    var pickingDay by remember { mutableStateOf(false) }
    val dictation = rememberDictation()
    val mic = rememberMicStart(dictation) { dictation.start(text) }
    val scope = rememberCoroutineScope()
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) {
        withFrameNanos { }
        runCatching { focus.requestFocus() }
    }
    // The tags the runner's tasks already use, for the Tags menu. None if they can't be read.
    LaunchedEffect(backend, runnerId) {
        val b = backend
        if (b == null || runnerId == null) return@LaunchedEffect
        try {
            knownTags = b.allTasks(runnerId).first().flatMap { it.tags ?: emptyList() }.distinct().sorted()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }
    val leave = { keyboard?.hide(); close() }

    fun save() {
        val b = backend
        if (b == null || runnerId == null) { refused = "Not connected."; return }
        dictation.stop()
        saving = true
        refused = null
        val typed = text.text.toString()
        val task = if (autoFill) TaskCapture.newTask(typed, picks) else TaskCapture.captured(typed).let {
            NewTask(it.title, it.details.takeIf { api >= BackendApi.TASK_DETAILS }, picks.projects.value ?: emptyList())
        }
        scope.launch {
            try {
                val made = b.createTask(runnerId, task)
                model.note("Saved #${made.number}")
                leave()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                refused = e.message ?: "Couldn't save that task"
            } finally {
                saving = false
            }
        }
    }

    Scaffold(
        snackbarHost = { SnackbarHost(LocalSnackbar.current) },
        topBar = {
            TopAppBar(
                navigationIcon = { IconButton(onClick = leave) { Icon(Line.Close, "Cancel", Modifier.size(22.dp)) } },
                title = { Text("New task") },
                actions = {
                    if (saving) CircularProgressIndicator(Modifier.padding(end = 20.dp).size(20.dp), strokeWidth = 2.dp, color = colors.onSurfaceVariant)
                    else TextButton(onClick = ::save, enabled = text.text.isNotBlank() && runner != null && !dictation.holdsWords) {
                        Text("Save", style = MaterialTheme.typography.titleMedium)
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = colors.background),
            )
        },
    ) { inner ->
        Column(
            Modifier.fillMaxSize().padding(inner).imePadding().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(colors.surfaceContainer).padding(start = 16.dp, end = 8.dp, top = 14.dp, bottom = 6.dp)) {
                BasicTextField(
                    text, Modifier.fillMaxWidth().padding(end = 8.dp).focusRequester(focus), readOnly = saving,
                    lineLimits = TextFieldLineLimits.MultiLine(4, 14), keyboardOptions = KeyboardOptions(KeyboardCapitalization.Sentences),
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface), cursorBrush = SolidColor(colors.primary),
                    decorator = { field ->
                        Box {
                            if (text.text.isEmpty()) Text("What needs doing?", style = MaterialTheme.typography.bodyLarge, color = signals.faint)
                            field()
                        }
                    },
                )
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    if (dictation.isHearing) ListeningBar(dictation, Modifier.width(200.dp))
                    else IconButton(onClick = mic, enabled = !saving) { Icon(ComposeLine.Mic, "Dictate", Modifier.size(20.dp), tint = colors.onSurfaceVariant) }
                }
                dictation.problem?.let { DictationNote(it, Modifier.padding(bottom = 8.dp)) }
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (tasked.size > 1 && runner != null) {
                    FieldChip("Save to", Line.Laptop, runner.name, auto = false, enabled = !saving) { close ->
                        for (r in tasked) PickItem(r.name, r.runnerId == runnerId) {
                            close()
                            // The other Mac's projects are its own.
                            if (r.runnerId != runnerId) picks = picks.copy(projects = TaskChoice.Auto)
                            picked = r.runnerId
                        }
                    }
                }
                @Composable
                fun one(name: String, icon: ImageVector, choice: TaskChoice<String>, options: List<Pair<String, String?>>, none: String, change: (TaskChoice<String>) -> Unit) {
                    val now = if (choice.isAuto) name else options.firstOrNull { it.second == choice.value }?.first ?: none
                    FieldChip(name, icon, now, choice.isAuto, !saving) { close ->
                        AutoItem(choice.isAuto) { close(); change(TaskChoice.Auto) }
                        for ((title, value) in options) PickItem(title, choice == TaskChoice.Chosen(value)) { close(); change(TaskChoice.Chosen(value)) }
                    }
                }
                if (autoFill) {
                    // Saved as the task's list, so one picked here takes it off a
                    // list picked in the next chip, and the other way round.
                    FieldChip("Status", Line.Circle, picks.status?.title ?: "Status", picks.list.isAuto, !saving) { close ->
                        AutoItem(picks.list.isAuto) { close(); picks = picks.copy(list = TaskChoice.Auto) }
                        for (s in TaskCapture.statuses) StatusItem(s, picks.status == s) { close(); picks = picks.copy(list = TaskChoice.Chosen(s.title)) }
                    }
                    one("List", Line.Inbox, picks.list, TaskCapture.lists.map { it to it }, "No list") { picks = picks.copy(list = it) }
                    one("Priority", Line.Flag, picks.priority, priorityPicks, "No priority") { picks = picks.copy(priority = it) }
                }
                val project = picks.projects.value?.firstOrNull()
                FieldChip(
                    "Project", Line.Layers, if (picks.projects.isAuto) "Project" else projects.firstOrNull { it.id == project }?.title ?: "No project",
                    auto = autoFill && picks.projects.isAuto, enabled = !saving,
                ) { close ->
                    if (autoFill) AutoItem(picks.projects.isAuto) { close(); picks = picks.copy(projects = TaskChoice.Auto) }
                    PickItem("No project", !picks.projects.isAuto && project == null) { close(); picks = picks.copy(projects = TaskChoice.Chosen(emptyList())) }
                    for (p in projects) PickItem(p.title, p.id == project) { close(); picks = picks.copy(projects = TaskChoice.Chosen(listOf(p.id))) }
                }
                if (autoFill) {
                    val tags = picks.tags.value ?: emptyList()
                    fun chooseTags(now: List<String>) { picks = picks.copy(tags = TaskChoice.Chosen(now)) }
                    FieldChip("Tags", Line.Hash, if (picks.tags.isAuto) "Tags" else tags.joinToString(", ").ifEmpty { "No tags" }, picks.tags.isAuto, !saving) { close ->
                        AutoItem(picks.tags.isAuto) { close(); picks = picks.copy(tags = TaskChoice.Auto) }
                        PickItem("No tags", !picks.tags.isAuto && tags.isEmpty()) { close(); chooseTags(emptyList()) }
                        for (tag in (knownTags + tags).distinct().sorted()) PickItem(tag, tag in tags) { chooseTags(if (tag in tags) tags - tag else tags + tag) }
                        ActionItem("New tag…", Line.Plus) { close(); addingTag = true }
                    }
                    if (addingTag) NewTagDialog({ addingTag = false }) { tag -> if (tag !in tags) chooseTags(tags + tag) }

                    val today = LocalDate.now()
                    val due = picks.due.value?.let(TaskDates::findPlainDay)
                    fun chooseDue(day: LocalDate?) { picks = picks.copy(due = TaskChoice.Chosen(day?.toString())) }
                    FieldChip("Due", Line.Calendar, if (picks.due.isAuto) "Due" else due?.let { TaskDates.getDueLabel(it, today).text } ?: "No due date", picks.due.isAuto, !saving) { close ->
                        AutoItem(picks.due.isAuto) { close(); picks = picks.copy(due = TaskChoice.Auto) }
                        PickItem("No due date", !picks.due.isAuto && due == null) { close(); chooseDue(null) }
                        for (p in TaskDates.listDuePicks(today)) PickItem(p.title, due == p.day, detail = TaskDates.shortTitle(p.day)) { close(); chooseDue(p.day) }
                        PickItem("Pick a day…", false) { close(); keyboard?.hide(); pickingDay = true }
                    }
                    if (pickingDay) {
                        ModalBottomSheet({ pickingDay = false }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = colors.surfaceContainerLow) {
                            Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = 24.dp)) { DayPicker(due ?: today) { pickingDay = false; chooseDue(it) } }
                        }
                    }
                    one("Kind", Line.Zap, picks.kind, TaskCapture.kinds.map { k -> k.replaceFirstChar { it.uppercase() } to k } + ("None" to null), "No kind") { picks = picks.copy(kind = it) }
                }
            }
            val why = refused
            if (why != null) Text(why, style = MaterialTheme.typography.bodySmall, color = signals.failed)
            else if (autoFill) {
                Text(
                    buildAnnotatedString {
                        append("Anything left on ")
                        withStyle(SpanStyle(signals.accent)) { append("auto") }
                        append(" is filled in from what you wrote, once it's saved.")
                    },
                    style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun AutoItem(picked: Boolean, onClick: () -> Unit) = PickItem("Automatic", picked, onClick = onClick)

/** A field's chip and its menu: in the accent with "auto" while the runner will fill it in. */
@Composable
private fun FieldChip(name: String, icon: ImageVector, value: String, auto: Boolean, enabled: Boolean, items: @Composable ColumnScope.(close: () -> Unit) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val colors = MaterialTheme.colorScheme
    val accent = LocalSignals.current.accent
    val tint = if (auto) accent else colors.onSurface
    Box {
        Row(
            Modifier.clip(CircleShape).background(if (auto) accent.copy(alpha = 0.15f) else colors.surfaceContainerHigh)
                .clickable(enabled, role = Role.Button) { open = true }
                .semantics(mergeDescendants = true) { contentDescription = "$name: ${if (auto) "automatic" else value}" }
                .heightIn(min = 38.dp).padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(icon, null, Modifier.size(15.dp), tint = tint)
            Text(value, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.bodyMedium, color = tint, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (auto) Text("auto", fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = tint.copy(alpha = 0.8f))
        }
        DropdownMenu(open, onDismissRequest = { open = false }, modifier = Modifier.heightIn(max = 420.dp)) { items { open = false } }
    }
}
