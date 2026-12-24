//! Each project's tasks and open questions in the app (docs/protocol/projects.md,
//! "Tasks"; the projectTasks experiment): loaded with `tasks.list`, kept
//! current by `tasks.updated`, and changed optimistically, rolled back with
//! the runner's error if it refuses.
use crate::app::Threadbear;
use crate::project_page::page_heading;
use crate::style::{self, px};
use crate::{call, call_action, icons};
use gpui_kit::component::input::{Input, InputEvent, InputState, TextareaState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::project_tasks::{
    decode_list, filtered, grouped, lists_in, merge_loaded_tasks, status_of_list, thread_live,
    Kind, Owner, Priority, ProjectTask, Standing, State, Status, StatusGroup, ThreadLive, WorkKind,
};

/// List (Linear table) vs Board (Kanban columns) on a project's Tasks view.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum TaskViewMode {
    #[default]
    List,
    Board,
}

impl TaskViewMode {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::List => "list",
            Self::Board => "board",
        }
    }
}

/// Menu actions dispatched from the slide-over Task Detail Drawer.
#[derive(Clone, Debug)]
pub(crate) enum TaskMenuAction {
    OpenTask(String),
    /// A row's right-click Open: the drawer, on either Tasks view.
    OpenRow {
        project_id: String,
        task_id: String,
    },
    /// A row's right-click thread line, as the drawer's thread button.
    Discuss {
        project_id: String,
        task_id: String,
    },
    /// Starts a thread on the task in the background, from the panel's card.
    Start {
        project_id: String,
        task_id: String,
    },
    /// The folder the task's next Start runs in.
    StartIn {
        task_id: String,
        folder: String,
    },
    OpenThread(String),
    UnlinkThread {
        project_id: String,
        task_id: String,
        thread_id: String,
    },
    /// The panel's + for a field with nothing in it yet.
    Fill(crate::project_task_drawer::EmptyField, String, String),
    /// Copies the words to the clipboard (a title, `#12`).
    Copy(String),
    /// A row's right-click Delete…: asks, then deletes it for good.
    Delete {
        project_id: String,
        task_id: String,
    },
    SortProjects(crate::task_workspace::ProjectSort),
    FilterProjects(crate::task_workspace::ProjectFilter),
    SortTasks(threadbear_core::task_view::TaskSort),
    GroupTasks(threadbear_core::task_view::TaskGroup),
    LayTasksOut(threadbear_core::task_calendar::TaskLayout),
    ToggleShown(crate::task_workspace::Shown),
    /// A saved view's menu, or a chip of the draft (task_views.rs).
    View(crate::task_views::ViewAction),
    ToggleProject {
        project_id: String,
        task_id: String,
        member: String,
    },
    SetStatus {
        project_id: String,
        task_id: String,
        status: Status,
    },
    SetPriority {
        project_id: String,
        task_id: String,
        priority: Option<Priority>,
    },
    SetWorkKind {
        project_id: String,
        task_id: String,
        kind: Option<WorkKind>,
        is_question: bool,
    },
    SetList {
        project_id: String,
        task_id: String,
        list: Option<String>,
    },
    PromptCustomList {
        project_id: String,
        task_id: String,
    },
    SetOwner {
        project_id: String,
        task_id: String,
        owner: Option<Owner>,
    },
}

pub(crate) struct TaskTitleEdit {
    pub(crate) task_id: String,
    pub(crate) input: Entity<InputState>,
    pub(crate) _sub: Subscription,
}

pub(crate) struct TaskDetailsEdit {
    pub(crate) task_id: String,
    pub(crate) input: Entity<TextareaState>,
    pub(crate) _sub: Subscription,
}

/// One task's pre-change snapshot for a reversible resolve/drop Undo.
#[derive(Clone, Debug)]
pub(crate) struct UndoEntry {
    pub(crate) task_id: String,
    pub(crate) prev_state: State,
    pub(crate) prev_answer: Option<String>,
    /// The rev our resolve/drop write produces; Undo sends this rev so it
    /// cannot clobber a newer edit from another thread or device.
    pub(crate) expected_rev: u64,
}

/// Reversible note shown right after resolving or dropping a task or question.
#[derive(Clone, Debug)]
pub(crate) struct TaskUndo {
    pub(crate) id: u64,
    pub(crate) project_id: String,
    pub(crate) restores: Vec<UndoEntry>,
    pub(crate) summary: String,
}

#[derive(Default)]
pub(crate) struct TasksState {
    pub(crate) activity: crate::task_activity::TaskActivityState,
    /// The runner has the experiment on (`tasks.list`'s `on`).
    pub(crate) on: bool,
    pub(crate) workspace: bool,
    pub(crate) page: crate::task_workspace::Workspace,
    // Secondary project views never duplicate the authoritative storage groups.
    pub(crate) memberships: std::cell::OnceCell<HashMap<String, Vec<ProjectTask>>>,
    pub(crate) by_project: HashMap<String, Vec<ProjectTask>>,
    /// Tasks whose Done card tick is on its way to the runner: a second
    /// click waits for it (`set_task_closing`).
    pub(crate) closing_going: HashSet<String>,
    /// The task panel's work card: presses on their way (task_work_card.rs).
    pub(crate) work: crate::task_work_card::TaskWorkState,
    /// Ask librarian's box in the task panel (task_librarian.rs).
    pub(crate) librarian: crate::task_librarian::LibrarianState,
    /// Each project's new-task field, made the first time its page draws.
    pub(crate) adding: HashMap<String, (Entity<InputState>, Subscription)>,
    /// Projects whose Done group is open on the page.
    pub(crate) done_open: HashSet<String>,
    /// Legacy inline expanded field (kept for clearing on resolve/drop).
    pub(crate) expanded: Option<String>,
    /// Selected task per project, opened in the right dock (`shell::TASK_DETAIL`).
    pub(crate) selected: HashMap<String, String>,
    /// The `(project_id, task_id)` currently showing in `shell::TASK_DETAIL`.
    pub(crate) active_drawer: Option<(String, String)>,
    /// Active list filter pill per project (`None` = All).
    pub(crate) list_filter: HashMap<String, String>,
    /// Active view mode (List vs Board) per project.
    pub(crate) view_mode: HashMap<String, TaskViewMode>,
    /// Task search box per project.
    pub(crate) search: HashMap<String, (Entity<InputState>, Subscription)>,
    /// Scroll handles for the full-page task workspace and detail drawer.
    pub(crate) workspace_scroll: ScrollHandle,
    pub(crate) drawer_scroll: ScrollHandle,
    /// Inline editors inside the slide-over Task Detail Drawer.
    pub(crate) title_edit: Option<TaskTitleEdit>,
    pub(crate) details_edit: Option<TaskDetailsEdit>,
    pub(crate) custom_list_input: Option<(String, Entity<InputState>, Subscription)>,
    pub(crate) due_picker: Option<crate::due_calendar::DuePicker>,
    pub(crate) due_closed_outside: crate::due_calendar::ClosedOutside,
    pub(crate) link_input: Option<(String, Entity<InputState>, Subscription)>,
    /// The task whose tags show as a box to type in, not chips.
    pub(crate) tags_editing: Option<String>,
    pub(crate) subtask_inputs: HashMap<String, (Entity<InputState>, Subscription)>,
    /// Resolution-note fields for open questions.
    pub(crate) answer_inputs: HashMap<String, (Entity<InputState>, Subscription)>,
    /// Task id whose Discuss thread is currently being created.
    pub(crate) discussing: Option<String>,
    /// Most recent resolve/drop action, offered as a one-click Undo.
    pub(crate) last_undo: Option<TaskUndo>,
    next_undo: u64,
    pub(crate) generation: u64,
    /// Each thread's most pressing open task, for the Inbox's rows and its
    /// Priority first order (inbox_priority.rs), and what it was built from.
    pub(crate) thread_index: crate::inbox_priority::ThreadIndexCache,
    list_generation: u64,
    updated_during_load: HashSet<String>,
    optimistic_during_load: HashMap<String, ProjectTask>,
    next_pending: u64,
}

impl Threadbear {
    pub(crate) fn project_tasks_on(&self) -> bool {
        self.tasks.on
    }

    pub(crate) fn tasks_for(&self, project_id: &str) -> &[ProjectTask] {
        if !self.task_workspace_on() {
            return self.storage_tasks_for(project_id);
        }
        self.tasks
            .memberships
            .get_or_init(|| {
                let mut index: HashMap<String, Vec<ProjectTask>> = HashMap::new();
                for task in self.tasks.by_project.values().flatten() {
                    for member in task.memberships() {
                        index.entry(member.clone()).or_default().push(task.clone());
                    }
                }
                index
            })
            .get(project_id)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub(crate) fn storage_tasks_for(&self, project_id: &str) -> &[ProjectTask] {
        self.tasks
            .by_project
            .get(project_id)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub(crate) fn task_for(&self, project_id: &str, task_id: &str) -> Option<ProjectTask> {
        // The drawer can stay open after removing the project it opened in.
        // Only the original storage group is permanent.
        if self.task_workspace_on() {
            self.tasks
                .by_project
                .values()
                .flatten()
                .find(|t| t.id == task_id)
                .cloned()
        } else {
            self.storage_tasks_for(project_id)
                .iter()
                .find(|t| t.id == task_id)
                .cloned()
        }
    }

    /// What a task's linked thread is doing, for its status. Archived and
    /// snoozed threads are treated as idle so their questions remain
    /// standalone and resolvable inline.
    pub(crate) fn task_thread_live(&self, thread_id: &str) -> Option<ThreadLive> {
        let now_ms = crate::now_ms();
        self.threads.get(thread_id).map(|t| {
            if t.is_archived() || (t.snoozed(now_ms) && !t.waiting_on_work()) {
                ThreadLive::Idle
            } else {
                thread_live(t)
            }
        })
    }

    /// Its status, and whether it needs the user.
    pub(crate) fn task_standing(&self, task: &ProjectTask) -> Standing {
        task.standing(|id| self.task_thread_live(id))
    }

    pub(crate) fn task_undo_for(&self, project_id: &str) -> Option<&TaskUndo> {
        self.tasks
            .last_undo
            .as_ref()
            .filter(|u| u.project_id == project_id)
    }

    pub(crate) fn is_discussing_task(&self, task_id: &str) -> bool {
        self.tasks.discussing.as_deref() == Some(task_id)
    }

    /// Asks for every project's tasks. An older runner answers -32601 and a
    /// runner with the experiment off `on: false`: both leave it off, quietly.
    pub(crate) fn load_project_tasks(&mut self, cx: &mut Context<Self>) {
        if !self.connected() {
            return;
        }
        self.tasks.list_generation += 1;
        self.tasks.updated_during_load.clear();
        self.tasks.optimistic_during_load.clear();
        let generation = self.tasks.list_generation;
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = call(client, "tasks.list", json!({})).await;
            this.update(cx, |this, cx| {
                if this.tasks.list_generation != generation {
                    return;
                }
                let updated = std::mem::take(&mut this.tasks.updated_during_load);
                let optimistic = std::mem::take(&mut this.tasks.optimistic_during_load);
                let workspace = this.tasks.workspace;
                this.tasks.memberships.take();
                match result {
                    Ok(value) => {
                        let on = value["on"].as_bool() == Some(true);
                        this.tasks.on = on || !updated.is_empty();
                        this.tasks.workspace = on && value["workspace"] == true;
                        this.tasks.generation += 1;
                        let mut by_project: HashMap<String, Vec<ProjectTask>> = HashMap::new();
                        for t in decode_list(&value["tasks"]) {
                            by_project.entry(t.project_id.clone()).or_default().push(t);
                        }
                        this.tasks.by_project = merge_loaded_tasks(
                            &this.tasks.by_project,
                            by_project,
                            &updated,
                            &optimistic,
                        );
                        if this.tasks.workspace {
                            this.make_starter_views_once(cx);
                            this.send_unsynced_task_views(cx);
                        }
                    }
                    Err(_) => {
                        if updated.is_empty() {
                            this.tasks.on = false;
                            this.tasks.workspace = false;
                            this.tasks.by_project.clear();
                        }
                    }
                }
                if workspace != this.tasks.workspace {
                    this.apply_shortcuts(cx);
                    this.sync_menus(cx);
                    if !this.tasks.workspace {
                        this.new_thread.task = None;
                    }
                }
                this.notify_task_panes(cx);
                if !this.tasks.workspace && this.mode == crate::shell::SidebarMode::Tasks {
                    this.set_mode(crate::shell::SidebarMode::Inbox, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// `tasks.updated`: one project's whole list.
    pub(crate) fn receive_project_tasks(&mut self, params: &Value, cx: &mut Context<Self>) {
        let Some(project_id) = params["projectId"].as_str() else {
            return;
        };
        self.tasks.on = true;
        self.tasks.generation += 1;
        self.tasks.updated_during_load.insert(project_id.to_owned());
        self.tasks
            .optimistic_during_load
            .retain(|_, t| t.project_id != project_id);
        let mut list = decode_list(&params["tasks"]);
        // Keep ones made here that the runner hasn't answered for yet.
        if let Some(old) = self.tasks.by_project.get(project_id) {
            list.extend(old.iter().filter(|t| t.id.starts_with("pending:")).cloned());
        }
        // If another writer moved any task in the pending Undo past the rev our
        // action produced, drop the Undo notice so clicking it cannot surprise.
        if let Some(undo) = self.tasks.last_undo.as_ref() {
            if undo.project_id == project_id
                && undo.restores.iter().any(|entry| {
                    list.iter()
                        .find(|t| t.id == entry.task_id)
                        .is_none_or(|t| t.rev > entry.expected_rev)
                })
            {
                self.tasks.last_undo = None;
            }
        }
        self.tasks.memberships.take();
        self.tasks.by_project.insert(project_id.to_owned(), list);
        if self.tasks.workspace {
            self.notify_task_panes(cx);
        }
        cx.notify();
    }

    fn replace_task(&mut self, task: ProjectTask) {
        self.tasks.memberships.take();
        let list = self
            .tasks
            .by_project
            .entry(task.project_id.clone())
            .or_default();
        match list.iter_mut().find(|t| t.id == task.id) {
            Some(t) => *t = task,
            None => list.push(task),
        }
    }

    fn replace_task_optimistic(&mut self, task: ProjectTask) {
        self.tasks
            .optimistic_during_load
            .insert(task.id.clone(), task.clone());
        self.replace_task(task);
    }

    /// Applies a server-returned task only when it isn't older than what is
    /// already stored (so an earlier RPC reply cannot regress a newer
    /// `tasks.updated` notification).
    pub(crate) fn replace_task_if_newer(&mut self, task: ProjectTask) {
        self.tasks.optimistic_during_load.remove(&task.id);
        self.tasks.memberships.take();
        let list = self
            .tasks
            .by_project
            .entry(task.project_id.clone())
            .or_default();
        match list.iter_mut().find(|t| t.id == task.id) {
            Some(t) if task.rev >= t.rev => *t = task,
            Some(_) => {}
            None => list.push(task),
        }
    }

    /// Open descendants of `parent_id` in `project_id`, traversing through
    /// closed intermediate tasks to match the runner's Drop cascade
    /// (`project-tasks-store.ts`).
    fn open_descendants(&self, project_id: &str, parent_id: &str) -> Vec<ProjectTask> {
        let all = self.storage_tasks_for(project_id);
        let mut out = Vec::new();
        let mut seen = HashSet::from([parent_id.to_owned()]);
        let mut frontier = vec![parent_id.to_owned()];
        while let Some(pid) = frontier.pop() {
            for t in all {
                if t.parent_id.as_deref() == Some(pid.as_str()) && seen.insert(t.id.clone()) {
                    frontier.push(t.id.clone());
                    if !t.state.closed() {
                        out.push(t.clone());
                    }
                }
            }
        }
        out
    }

    fn record_task_undo(
        &mut self,
        project_id: &str,
        restores: Vec<UndoEntry>,
        summary: String,
        cx: &mut Context<Self>,
    ) -> u64 {
        self.tasks.next_undo += 1;
        let id = self.tasks.next_undo;
        self.tasks.last_undo = Some(TaskUndo {
            id,
            project_id: project_id.to_owned(),
            restores,
            summary,
        });
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_secs(10))
                .await;
            this.update(cx, |this, cx| {
                if this.tasks.last_undo.as_ref().is_some_and(|u| u.id == id) {
                    this.tasks.last_undo = None;
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
        id
    }

    pub(crate) fn dismiss_task_undo(&mut self, cx: &mut Context<Self>) {
        if self.tasks.last_undo.take().is_some() {
            cx.notify();
        }
    }

    /// Opens a closed task again as it was filed: in the Backlog or Up next
    /// if that's where it was.
    pub(crate) fn reopen_task(&mut self, task: &ProjectTask, cx: &mut Context<Self>) {
        let status = task
            .list
            .as_deref()
            .and_then(status_of_list)
            .unwrap_or(Status::Todo);
        self.set_task_status(task, status, cx);
    }

    /// Gives an open task a status at once: its state, and its list with it
    /// for Backlog and Up next. The runner's refusal puts it back and says
    /// why.
    pub(crate) fn set_task_status(
        &mut self,
        task: &ProjectTask,
        status: Status,
        cx: &mut Context<Self>,
    ) {
        let (state, list) = (status.state(), status.list_after(task.list.as_deref()));
        // Picking the status it already has still goes to the runner while
        // it reads "Agent finished": that is how the user says it isn't.
        let same = task.state == state && task.list == list;
        if task.id.starts_with("pending:") || (same && !task.agent_finished()) {
            return;
        }
        let before = task.clone();
        let mut after = task.clone();
        after.state = state;
        let mut params = json!({ "taskId": task.id, "state": state.wire(), "rev": task.rev });
        if list != task.list {
            params["list"] = json!(list);
            after.list = list;
        }
        // Any state they set settles "Agent finished", as on the runner.
        after.closing = None;
        self.tasks.generation += 1;
        let expected_gen = self.tasks.generation;
        self.replace_task_optimistic(after);
        cx.notify();
        let going = call_action(self.client.clone(), "tasks.update", params);
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                this.tasks.optimistic_during_load.remove(&before.id);
                match result {
                    Ok(value) => {
                        if let Ok(task) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            this.replace_task_if_newer(task);
                        }
                    }
                    Err(error) => {
                        if this.tasks.generation == expected_gen {
                            this.replace_task(before);
                        } else {
                            this.load_project_tasks(cx);
                        }
                        this.show_error(error.message, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Marks a question or task resolved/done with an optional resolution note,
    /// optimistically, with a short-lived Undo strip.
    pub(crate) fn resolve_task(
        &mut self,
        task: &ProjectTask,
        answer: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if task.id.starts_with("pending:") {
            return;
        }
        let note = answer
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        if task.state == State::Done && note.is_none() {
            return;
        }
        let before = task.clone();
        let mut after = task.clone();
        after.state = State::Done;
        if let Some(ref text) = note {
            after.answer = Some(text.clone());
        }
        if self.tasks.expanded.as_deref() == Some(task.id.as_str()) {
            self.tasks.expanded = None;
        }
        self.tasks.generation += 1;
        let expected_gen = self.tasks.generation;
        self.replace_task_optimistic(after);
        let summary = if task.is_question() {
            format!("Resolved #{}", task.number)
        } else {
            format!("Completed #{}", task.number)
        };
        let undo_id = self.record_task_undo(
            &task.project_id,
            vec![UndoEntry {
                task_id: task.id.clone(),
                prev_state: task.state,
                prev_answer: task.answer.clone(),
                expected_rev: task.rev + 1,
            }],
            summary,
            cx,
        );
        cx.notify();

        let mut payload = json!({
            "taskId": task.id,
            "state": State::Done.wire(),
            "rev": task.rev,
        });
        if let Some(text) = note {
            payload["answer"] = json!(text);
        }
        let going = call_action(self.client.clone(), "tasks.update", payload);
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                this.tasks.optimistic_during_load.remove(&before.id);
                match result {
                    Ok(value) => {
                        if let Ok(updated) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            if let Some(undo) =
                                this.tasks.last_undo.as_mut().filter(|u| u.id == undo_id)
                            {
                                if let Some(entry) =
                                    undo.restores.iter_mut().find(|e| e.task_id == updated.id)
                                {
                                    entry.expected_rev = updated.rev;
                                }
                            }
                            this.replace_task_if_newer(updated);
                        }
                    }
                    Err(error) => {
                        if this.tasks.generation == expected_gen {
                            this.replace_task(before);
                        } else {
                            this.load_project_tasks(cx);
                        }
                        if this
                            .tasks
                            .last_undo
                            .as_ref()
                            .is_some_and(|u| u.id == undo_id)
                        {
                            this.tasks.last_undo = None;
                        }
                        this.show_error(error.message, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Drops (dismisses/deletes) a question or task and its open descendants
    /// optimistically, with a rev-checked Undo that restores every affected row.
    pub(crate) fn drop_task(&mut self, task: &ProjectTask, cx: &mut Context<Self>) {
        if task.id.starts_with("pending:") || task.state == State::Dropped {
            return;
        }
        let descendants = self.open_descendants(&task.project_id, &task.id);
        let mut before_rows = Vec::with_capacity(1 + descendants.len());
        before_rows.push(task.clone());
        before_rows.extend(descendants.iter().cloned());

        let restores: Vec<UndoEntry> = before_rows
            .iter()
            .map(|t| UndoEntry {
                task_id: t.id.clone(),
                prev_state: t.state,
                prev_answer: t.answer.clone(),
                expected_rev: t.rev + 1,
            })
            .collect();

        for row in &before_rows {
            let mut after = row.clone();
            after.state = State::Dropped;
            self.replace_task_optimistic(after);
        }
        if self.tasks.expanded.as_deref() == Some(task.id.as_str()) {
            self.tasks.expanded = None;
        }
        if self
            .tasks
            .selected
            .get(&task.project_id)
            .is_some_and(|id| id == &task.id)
        {
            self.select_project_task(&task.project_id, None, cx);
        }
        self.tasks.generation += 1;
        let expected_gen = self.tasks.generation;
        let undo_id = self.record_task_undo(
            &task.project_id,
            restores,
            format!("Dropped #{}", task.number),
            cx,
        );
        cx.notify();

        let going = call_action(
            self.client.clone(),
            "tasks.update",
            json!({ "taskId": task.id, "state": State::Dropped.wire(), "rev": task.rev }),
        );
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                for row in &before_rows {
                    this.tasks.optimistic_during_load.remove(&row.id);
                }
                match result {
                    Ok(value) => {
                        if let Ok(updated) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            if let Some(undo) =
                                this.tasks.last_undo.as_mut().filter(|u| u.id == undo_id)
                            {
                                if let Some(entry) =
                                    undo.restores.iter_mut().find(|e| e.task_id == updated.id)
                                {
                                    entry.expected_rev = updated.rev;
                                }
                            }
                            this.replace_task_if_newer(updated);
                        }
                    }
                    Err(error) => {
                        if this.tasks.generation == expected_gen {
                            for row in before_rows {
                                this.replace_task(row);
                            }
                        } else {
                            this.load_project_tasks(cx);
                        }
                        if this
                            .tasks
                            .last_undo
                            .as_ref()
                            .is_some_and(|u| u.id == undo_id)
                        {
                            this.tasks.last_undo = None;
                        }
                        this.show_error(error.message, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Restores the last resolved or dropped task/question (and any cascaded
    /// subtasks), sending each entry's expected rev so another writer's newer
    /// edit cannot be overwritten.
    pub(crate) fn undo_task_change(&mut self, cx: &mut Context<Self>) {
        let Some(undo) = self.tasks.last_undo.take() else {
            return;
        };
        let mut before_rows: Vec<ProjectTask> = Vec::new();
        let mut updates: Vec<(UndoEntry, ProjectTask)> = Vec::new();
        for entry in undo.restores {
            let Some(current) = self.task_for(&undo.project_id, &entry.task_id) else {
                continue;
            };
            if current.rev > entry.expected_rev {
                self.show_error(
                    format!(
                        "Task #{} changed meanwhile and was not undone.",
                        current.number
                    ),
                    cx,
                );
                cx.notify();
                return;
            }
            before_rows.push(current.clone());
            let mut restored = current.clone();
            restored.state = entry.prev_state;
            restored.answer = entry.prev_answer.clone();
            updates.push((entry, restored));
        }
        if updates.is_empty() {
            cx.notify();
            return;
        }
        self.tasks.generation += 1;
        let expected_gen = self.tasks.generation;
        for (_, restored) in &updates {
            self.replace_task_optimistic(restored.clone());
        }
        cx.notify();

        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let mut first_err: Option<String> = None;
            let mut returned: Vec<ProjectTask> = Vec::new();
            for (entry, _) in updates {
                let answer_val = match entry.prev_answer {
                    Some(a) => json!(a),
                    None => Value::Null,
                };
                let res = call_action(
                    client.clone(),
                    "tasks.update",
                    json!({
                        "taskId": entry.task_id,
                        "state": entry.prev_state.wire(),
                        "answer": answer_val,
                        "rev": entry.expected_rev,
                    }),
                )
                .await;
                match res {
                    Ok(value) => {
                        if let Ok(updated) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            returned.push(updated);
                        }
                    }
                    Err(error) => {
                        if first_err.is_none() {
                            first_err = Some(error.message);
                        }
                    }
                }
            }
            this.update(cx, |this, cx| {
                for row in &before_rows {
                    this.tasks.optimistic_during_load.remove(&row.id);
                }
                for updated in returned {
                    this.replace_task_if_newer(updated);
                }
                if let Some(message) = first_err {
                    if this.tasks.generation == expected_gen {
                        for row in before_rows {
                            this.replace_task(row);
                        }
                    }
                    this.load_project_tasks(cx);
                    this.show_error(message, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Starts a focused discussion thread in the project bound to `#number`
    /// so the agent knows to close or update it via `update_tasks` once settled,
    /// links the new thread onto the task, and opens it.
    pub(crate) fn discuss_project_task(
        &mut self,
        project_id: &str,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if task.id.starts_with("pending:") || self.tasks.discussing.is_some() {
            return;
        }
        if self.task_workspace_on() {
            self.stage_task_thread(task, window, cx);
            return;
        }
        let project = self.project(project_id).cloned();
        let project_title = project
            .as_ref()
            .map(|p| p.title.clone())
            .unwrap_or_else(|| "this project".to_owned());
        let cwd = project
            .as_ref()
            .and_then(|p| p.folders.first().cloned())
            .or_else(|| self.open_thread().map(|t| t.cwd.clone()))
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(crate::files::home_dir);

        let kind_word = if task.is_question() {
            "open question"
        } else {
            "task"
        };
        let mut lines = vec![format!(
            "Let's discuss {project_title} {kind_word} #{}: {}",
            task.number, task.title
        )];
        if let Some(details) = task
            .details
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            lines.push(String::new());
            lines.push(format!("Context: {details}"));
        }
        if let Some(prev_id) = task.thread_ids.last() {
            let prev_title = self
                .threads
                .get(prev_id)
                .map(|t| format!(" (\"{}\")", t.title))
                .unwrap_or_default();
            lines.push(format!(
                "Earlier thread: {prev_id}{prev_title} (read it with read_thread if you need the background)."
            ));
        }
        lines.push(String::new());
        if task.is_question() {
            lines.push(format!(
                "Help me work through this and decide. Once I settle it, close #{} with update_tasks (state: \"done\" and my answer), or set it to \"dropped\" if we decide to drop it.",
                task.number
            ));
        } else {
            lines.push(format!(
                "Let's plan or work on #{}. Update its state with update_tasks as we go.",
                task.number
            ));
        }

        let prompt = lines.join("\n");
        let title = task.title.clone();
        let task_id = task.id.clone();
        let client = self.client.clone();
        self.tasks.discussing = Some(task_id.clone());
        cx.notify();

        let params = json!({
            "cwd": cwd,
            "text": prompt,
            "title": title,
            "projectIds": [project_id],
        });
        let task_number = task.number;
        let going = call_action(client.clone(), "threads.create", params);
        cx.spawn_in(window, async move |this, cx| {
            let result = going.await;
            let created = match result {
                Ok(v) => serde_json::from_value::<ThreadSummary>(v["thread"].clone()).ok(),
                Err(error) => {
                    this.update(cx, |this, cx| {
                        this.tasks.discussing = None;
                        this.show_error(error.message, cx);
                        cx.notify();
                    })
                    .ok();
                    return;
                }
            };
            let Some(thread) = created else {
                this.update(cx, |this, cx| {
                    this.tasks.discussing = None;
                    cx.notify();
                })
                .ok();
                return;
            };
            let thread_id = thread.id.clone();
            // Open the new thread right away (without overwriting any newer
            // summary that already arrived via thread.updated), then link it.
            this.update_in(cx, |this, window, cx| {
                if !this.threads.contains_key(&thread.id) {
                    this.store_reply_summary(thread);
                }
                this.open(thread_id.clone(), window, cx);
                cx.notify();
            })
            .ok();
            let linked = call_action(
                client,
                "tasks.update",
                json!({ "taskId": task_id, "addThread": thread_id }),
            )
            .await;
            this.update(cx, |this, cx| {
                this.tasks.discussing = None;
                match linked {
                    Ok(value) => {
                        if let Ok(updated) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            this.replace_task_if_newer(updated);
                        }
                    }
                    Err(error) => {
                        this.show_error(
                            format!(
                                "Started the thread, but couldn't link it to #{task_number}: {}",
                                error.message
                            ),
                            cx,
                        );
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Adds a task at the end of the project's list at once, as "pending"
    /// until the runner gives it its number.
    pub(crate) fn add_project_task(
        &mut self,
        project_id: &str,
        title: &str,
        cx: &mut Context<Self>,
    ) {
        let active_list = self.tasks.list_filter.get(project_id).cloned();
        self.add_project_task_in(project_id, title, active_list, None, cx);
    }

    pub(crate) fn add_project_task_in(
        &mut self,
        project_id: &str,
        title: &str,
        list: Option<String>,
        parent_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let title = title.trim().to_owned();
        if title.is_empty() {
            return;
        }
        self.tasks.next_pending += 1;
        let pending_id = format!("pending:{}", self.tasks.next_pending);
        let order = self
            .storage_tasks_for(project_id)
            .iter()
            .filter(|t| t.parent_id == parent_id)
            .map(|t| t.order)
            .fold(0.0_f64, f64::max)
            + 1.0;
        let mut pending_json = json!({
            "id": pending_id, "number": 0, "projectId": project_id, "type": "task",
            "title": title, "state": "todo", "threadIds": [], "order": order, "rev": 0,
        });
        let mut wire = json!({ "projectId": project_id, "title": title });
        if let Some(ref l) = list {
            pending_json["list"] = json!(l);
            wire["list"] = json!(l);
        }
        if let Some(ref pid) = parent_id {
            pending_json["parentId"] = json!(pid);
            wire["parentId"] = json!(pid);
            if self.task_workspace_on() {
                if let Some(parent) = self.task_for(project_id, pid) {
                    pending_json["projectIds"] = json!(parent.memberships());
                    wire["projectIds"] = json!(parent.memberships());
                }
            }
        }
        let pending: ProjectTask = match serde_json::from_value(pending_json) {
            Ok(t) => t,
            Err(_) => return,
        };
        self.replace_task(pending);
        cx.notify();
        let going = call_action(self.client.clone(), "tasks.create", wire);
        let project_id = project_id.to_owned();
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                this.tasks.memberships.take();
                if let Some(list) = this.tasks.by_project.get_mut(&project_id) {
                    list.retain(|t| t.id != pending_id);
                }
                match result {
                    Ok(value) => {
                        if let Ok(task) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            this.replace_task_if_newer(task);
                        }
                    }
                    Err(error) => this.show_error(error.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn select_project_task(
        &mut self,
        project_id: &str,
        task_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let changed = self.tasks.selected.get(project_id).cloned() != task_id;
        if self.tasks.workspace {
            self.tasks.activity.reset_timeline();
        }
        match task_id {
            Some(id) => {
                self.tasks
                    .selected
                    .insert(project_id.to_owned(), id.clone());
                self.tasks.active_drawer = Some((project_id.to_owned(), id));
                self.dock_thread_tab(crate::shell::TASK_DETAIL, None, cx);
            }
            None => {
                self.tasks.selected.remove(project_id);
                if self
                    .tasks
                    .active_drawer
                    .as_ref()
                    .is_some_and(|(p, _)| p == project_id)
                {
                    self.tasks.active_drawer = None;
                }
                self.dock
                    .update(cx, |m, cx| m.close(crate::shell::TASK_DETAIL, cx));
            }
        }
        if changed {
            self.tasks.title_edit = None;
            self.tasks.details_edit = None;
            self.tasks.custom_list_input = None;
            self.tasks.due_picker = None;
            self.tasks.link_input = None;
            self.tasks.tags_editing = None;
            self.tasks.drawer_scroll.set_offset(Point::default());
        }
        cx.notify();
    }

    pub(crate) fn selected_project_task(&self, project_id: &str) -> Option<ProjectTask> {
        let id = self.tasks.selected.get(project_id)?;
        self.task_for(project_id, id)
    }

    pub(crate) fn active_task_detail(&self) -> Option<ProjectTask> {
        let (pid, tid) = self.tasks.active_drawer.as_ref()?;
        self.task_for(pid, tid)
    }

    pub(crate) fn has_active_task_editor(&self) -> bool {
        self.tasks.title_edit.is_some()
            || self.tasks.details_edit.is_some()
            || self.tasks.custom_list_input.is_some()
            || self.tasks.due_picker.is_some()
            || self.tasks.link_input.is_some()
            || self.tasks.tags_editing.is_some()
    }

    /// Applies an optimistic field patch to a task and sends `tasks.update`.
    pub(crate) fn patch_project_task(
        &mut self,
        task: &ProjectTask,
        apply: impl FnOnce(&mut ProjectTask),
        mut fields: Map<String, Value>,
        cx: &mut Context<Self>,
    ) {
        if task.id.starts_with("pending:") {
            return;
        }
        let before = task.clone();
        let mut after = task.clone();
        apply(&mut after);
        self.tasks.generation += 1;
        let expected_gen = self.tasks.generation;
        self.replace_task_optimistic(after);
        cx.notify();

        fields.insert("taskId".into(), json!(task.id));
        fields.insert("rev".into(), json!(task.rev));
        let going = call_action(self.client.clone(), "tasks.update", Value::Object(fields));
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                this.tasks.optimistic_during_load.remove(&before.id);
                match result {
                    Ok(value) => {
                        if let Ok(updated) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            this.replace_task_if_newer(updated);
                        }
                    }
                    Err(error) => {
                        if this.tasks.generation == expected_gen {
                            this.replace_task(before);
                            // An open thread's receipts follow it back.
                            this.tasks.generation += 1;
                            this.notify_task_panes(cx);
                        } else {
                            this.load_project_tasks(cx);
                        }
                        this.show_error(error.message, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn set_task_list(
        &mut self,
        task: &ProjectTask,
        list: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let cleaned = list
            .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|s| !s.is_empty());
        if cleaned == task.list {
            return;
        }
        let mut fields = Map::new();
        fields.insert(
            "list".into(),
            match &cleaned {
                Some(s) => json!(s),
                None => Value::Null,
            },
        );
        self.patch_project_task(
            task,
            move |t| {
                t.list = cleaned;
            },
            fields,
            cx,
        );
    }

    pub(crate) fn run_project_task_menu(
        &mut self,
        action: TaskMenuAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match action {
            TaskMenuAction::SortProjects(sort) => {
                self.settings.saved.task_project_sort = Some(sort);
                self.save_settings_soon(cx);
                cx.notify();
            }
            TaskMenuAction::FilterProjects(filter) => {
                self.settings.saved.task_project_filter = Some(filter);
                self.save_settings_soon(cx);
                cx.notify();
            }
            TaskMenuAction::SortTasks(sort) => self.choose_task_order(Some(sort), None, cx),
            TaskMenuAction::GroupTasks(group) => self.choose_task_order(None, Some(group), cx),
            TaskMenuAction::View(action) => self.run_view_action(action, window, cx),
            TaskMenuAction::LayTasksOut(layout) => self.choose_task_layout(layout, cx),
            TaskMenuAction::ToggleShown(shown) => {
                let saved = &mut self.settings.saved;
                let switch = match shown {
                    crate::task_workspace::Shown::Closed => &mut saved.task_show_closed,
                    crate::task_workspace::Shown::SubtaskRows => &mut saved.task_subtask_rows,
                    crate::task_workspace::Shown::AgentAdded => &mut saved.task_hide_agent_added,
                };
                *switch = Some(!switch.unwrap_or(false));
                self.save_settings_soon(cx);
                cx.notify();
            }
            TaskMenuAction::OpenTask(id) => self.open_workspace_task(&id, window, cx),
            TaskMenuAction::OpenRow {
                project_id,
                task_id,
            } => self.select_project_task(&project_id, Some(task_id), cx),
            TaskMenuAction::Discuss {
                project_id,
                task_id,
            } => {
                if let Some(task) = self.task_for(&project_id, &task_id) {
                    self.discuss_project_task(&project_id, &task, window, cx);
                }
            }
            TaskMenuAction::Copy(text) => cx.write_to_clipboard(ClipboardItem::new_string(text)),
            TaskMenuAction::Delete {
                project_id,
                task_id,
            } => self.ask_delete_task(&project_id, &task_id, window, cx),
            TaskMenuAction::ToggleProject {
                project_id,
                task_id,
                member,
            } => {
                if let Some(task) = self.task_for(&project_id, &task_id) {
                    let mut ids = task.memberships().to_vec();
                    if ids.contains(&member) {
                        ids.retain(|id| id != &member);
                    } else {
                        ids.push(member);
                    }
                    let fields = Map::from_iter([("projectIds".into(), json!(&ids))]);
                    self.patch_project_task(&task, move |t| t.project_ids = Some(ids), fields, cx);
                }
            }
            TaskMenuAction::SetStatus {
                project_id,
                task_id,
                status,
            } => {
                if let Some(task) = self.task_for(&project_id, &task_id) {
                    match status {
                        Status::Dropped => self.drop_task(&task, cx),
                        Status::Done => self.resolve_task(&task, None, cx),
                        _ => self.set_task_status(&task, status, cx),
                    }
                }
            }
            TaskMenuAction::SetPriority {
                project_id,
                task_id,
                priority,
            } => {
                if let Some(task) = self.task_for(&project_id, &task_id) {
                    let mut fields = Map::new();
                    fields.insert(
                        "priority".into(),
                        match priority {
                            Some(p) => json!(p.wire()),
                            None => Value::Null,
                        },
                    );
                    self.patch_project_task(
                        &task,
                        move |t| {
                            t.priority = priority;
                        },
                        fields,
                        cx,
                    );
                }
            }
            TaskMenuAction::SetWorkKind {
                project_id,
                task_id,
                kind,
                is_question,
            } => {
                if let Some(task) = self.task_for(&project_id, &task_id) {
                    let mut fields = Map::new();
                    fields.insert(
                        "type".into(),
                        json!(if is_question { "question" } else { "task" }),
                    );
                    fields.insert(
                        "kind".into(),
                        match kind {
                            Some(wk) if !is_question => json!(wk.wire()),
                            _ => Value::Null,
                        },
                    );
                    self.patch_project_task(
                        &task,
                        move |t| {
                            t.kind = if is_question {
                                Kind::Question
                            } else {
                                Kind::Task
                            };
                            t.work_kind = if is_question { None } else { kind };
                        },
                        fields,
                        cx,
                    );
                }
            }
            TaskMenuAction::SetList {
                project_id,
                task_id,
                list,
            } => {
                if let Some(task) = self.task_for(&project_id, &task_id) {
                    self.set_task_list(&task, list, cx);
                }
            }
            TaskMenuAction::PromptCustomList {
                project_id,
                task_id,
            } => {
                // From a row's right-click the name box is in the drawer,
                // so the drawer opens on the task first.
                self.select_project_task(&project_id, Some(task_id.clone()), cx);
                self.start_custom_task_list(&project_id, &task_id, window, cx);
            }
            TaskMenuAction::SetOwner {
                project_id,
                task_id,
                owner,
            } => {
                if let Some(task) = self.task_for(&project_id, &task_id) {
                    let mut fields = Map::new();
                    fields.insert(
                        "owner".into(),
                        match &owner {
                            Some(Owner::You) => json!({ "kind": "you" }),
                            Some(Owner::Agent) | Some(Owner::Other) => {
                                json!({ "kind": "agent" })
                            }
                            Some(Owner::Person { name }) => {
                                json!({ "kind": "person", "name": name })
                            }
                            None => Value::Null,
                        },
                    );
                    self.patch_project_task(
                        &task,
                        move |t| {
                            t.owner = owner;
                        },
                        fields,
                        cx,
                    );
                }
            }
            // The task panel's own.
            action => self.run_task_panel_menu(action, window, cx),
        }
    }

    pub(crate) fn task_search_query(&self, project_id: &str, cx: &App) -> String {
        self.tasks
            .search
            .get(project_id)
            .map(|(input, _)| input.read(cx).value().trim().to_owned())
            .unwrap_or_default()
    }

    pub(crate) fn visible_project_task_ids(&self, project_id: &str, cx: &App) -> Vec<String> {
        let all = self.tasks_for(project_id);
        let list_filter = self.tasks.list_filter.get(project_id).map(String::as_str);
        let query = self.task_search_query(project_id, cx);
        let shown: Vec<ProjectTask> = filtered(all, list_filter, &query)
            .into_iter()
            .cloned()
            .collect();
        let done_open = self.tasks.done_open.contains(project_id);
        grouped(&shown, |id| self.task_thread_live(id))
            .into_iter()
            .filter(|(group, _)| *group != StatusGroup::Complete || done_open)
            .flat_map(|(_, rows)| rows.into_iter().map(|r| r.task.id.clone()))
            .collect()
    }

    pub(crate) fn handle_project_task_key(
        &mut self,
        project_id: &str,
        ev: &KeyDownEvent,
        cx: &mut Context<Self>,
    ) {
        if self.has_active_task_editor() {
            return;
        }
        let Some(current) = self.tasks.selected.get(project_id).cloned() else {
            return;
        };
        match ev.keystroke.key.as_str() {
            "escape" => {
                self.select_project_task(project_id, None, cx);
                cx.stop_propagation();
            }
            "up" | "down" => {
                let ids = self.visible_project_task_ids(project_id, cx);
                if let Some(pos) = ids.iter().position(|id| id == &current) {
                    let next = if ev.keystroke.key == "up" {
                        pos.checked_sub(1)
                    } else {
                        (pos + 1 < ids.len()).then_some(pos + 1)
                    };
                    if let Some(target) = next.and_then(|i| ids.get(i)) {
                        self.select_project_task(project_id, Some(target.clone()), cx);
                        cx.stop_propagation();
                    }
                }
            }
            _ => {}
        }
    }
}

impl Threadbear {
    /// The project page's Tasks in the dump (`project.tasks`): null with the
    /// experiment off, else the open count and each group as drawn, a folded
    /// group with no rows.
    #[cfg(feature = "automation")]
    pub(crate) fn project_tasks_dump(&self, project_id: &str) -> Value {
        if !self.project_tasks_on() {
            return Value::Null;
        }
        let all = self.tasks_for(project_id);
        let list_filter = self.tasks.list_filter.get(project_id).map(String::as_str);
        let tasks: Vec<ProjectTask> = filtered(all, list_filter, "")
            .into_iter()
            .cloned()
            .collect();
        let done_open = self.tasks.done_open.contains(project_id);
        let groups: Vec<Value> = grouped(&tasks, |id| self.task_thread_live(id))
            .into_iter()
            .map(|(group, rows)| {
                let folded = group == StatusGroup::Complete && !done_open;
                let needs_you = rows.iter().filter(|r| r.standing.needs_you);
                json!({
                    "heading": group.heading(),
                    "count": rows.len(),
                    "folded": folded,
                    "rows": if folded { vec![] } else {
                        rows.iter().map(|r| r.task.title.clone()).collect::<Vec<_>>()
                    },
                    "needsYou": needs_you.map(|r| r.task.title.clone()).collect::<Vec<_>>(),
                })
            })
            .collect();
        let selected = self
            .selected_project_task(project_id)
            .map(|t| {
                json!({
                    "id": t.id,
                    "number": t.number,
                    "title": t.title,
                    "list": t.list,
                    "priority": t.priority.map(Priority::wire),
                    "kind": t.work_kind.map(WorkKind::wire),
                    "state": t.state.wire(),
                })
            })
            .unwrap_or(Value::Null);
        let view_mode = self
            .tasks
            .view_mode
            .get(project_id)
            .copied()
            .unwrap_or_default()
            .name();
        json!({
            "open": tasks.iter().filter(|t| !t.state.closed()).count(),
            "groups": groups,
            "listFilter": list_filter,
            "viewMode": view_mode,
            "selected": selected,
        })
    }

    pub(crate) fn ensure_page_answer_input(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        if let Some((input, _)) = self.tasks.answer_inputs.get(&task.id) {
            return input.clone();
        }
        let input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Resolution note (optional)"));
        let submit_task = task.clone();
        let sub = cx.subscribe_in(&input, window, move |this, input, event, window, cx| {
            if let InputEvent::PressEnter { .. } = event {
                let note = input.read(cx).value().to_string();
                input.update(cx, |s, cx| s.set_value("", window, cx));
                let live = this
                    .task_for(&submit_task.project_id, &submit_task.id)
                    .unwrap_or_else(|| submit_task.clone());
                this.resolve_task(&live, Some(note), cx);
            }
        });
        self.tasks
            .answer_inputs
            .insert(task.id.clone(), (input.clone(), sub));
        input
    }

    fn ensure_task_search_input(
        &mut self,
        project_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        if let Some((input, _)) = self.tasks.search.get(project_id) {
            return input.clone();
        }
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("Search tasks"));
        let sub = cx.subscribe(&input, |_, _, ev: &InputEvent, cx| {
            if matches!(ev, InputEvent::Change) {
                cx.notify();
            }
        });
        self.tasks
            .search
            .insert(project_id.to_owned(), (input.clone(), sub));
        input
    }

    /// Full-height Linear Tasks workspace; clicking any task opens the Task
    /// inspector tab in the right dock beside Highlights (`shell::TASK_DETAIL`).
    pub(crate) fn render_project_tasks_workspace(
        &mut self,
        project_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let body = self.render_project_tasks_section(project_id, window, cx);
        let key_pid = project_id.to_owned();
        div()
            .id(SharedString::from(format!("project-tasks-ws-{project_id}")))
            .size_full()
            .overflow_hidden()
            .on_key_down(cx.listener(move |this, ev: &KeyDownEvent, _, cx| {
                this.handle_project_task_key(&key_pid, ev, cx);
            }))
            .child(
                div()
                    .id(SharedString::from(format!(
                        "project-tasks-scroll-{project_id}"
                    )))
                    .size_full()
                    .overflow_y_scroll()
                    .track_scroll(&self.tasks.workspace_scroll)
                    .px(px(28.))
                    .py(px(22.))
                    .child(body),
            )
            .into_any_element()
    }

    /// Linear-style Tasks section: toolbar (List/Board toggle + search),
    /// List filter pills, quick-add input, and either the columned table or
    /// Kanban board.
    pub(crate) fn render_project_tasks_section(
        &mut self,
        project_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let input = match self.tasks.adding.get(project_id) {
            Some((input, _)) => input.clone(),
            None => {
                let input = cx.new(|cx| InputState::new(window, cx).placeholder("New task"));
                let pid = project_id.to_owned();
                let sub = cx.subscribe_in(&input, window, move |this, input, event, window, cx| {
                    if let InputEvent::PressEnter { .. } = event {
                        let title = input.read(cx).value().to_string();
                        if title.trim().is_empty() {
                            return;
                        }
                        input.update(cx, |s, cx| s.set_value("", window, cx));
                        this.add_project_task(&pid, &title, cx);
                    }
                });
                self.tasks
                    .adding
                    .insert(project_id.to_owned(), (input.clone(), sub));
                input
            }
        };
        let search_input = self.ensure_task_search_input(project_id, window, cx);
        let search_query = search_input.read(cx).value().trim().to_owned();

        let all_tasks = self.tasks_for(project_id).to_vec();
        let lists = lists_in(&all_tasks);
        let active_list = self
            .tasks
            .list_filter
            .get(project_id)
            .filter(|want| lists.iter().any(|l| l.eq_ignore_ascii_case(want)))
            .cloned();
        let shown_tasks: Vec<ProjectTask> =
            filtered(&all_tasks, active_list.as_deref(), &search_query)
                .into_iter()
                .cloned()
                .collect();
        let open = shown_tasks.iter().filter(|t| !t.state.closed()).count();
        let detail = (open > 0).then(|| format!("{open} open"));
        let view_mode = self
            .tasks
            .view_mode
            .get(project_id)
            .copied()
            .unwrap_or_default();

        let controls = self.render_tasks_controls(project_id, view_mode, &search_input, cx);
        let mut section =
            v_flex()
                .w_full()
                .child(page_heading("Tasks", detail, Some(controls), cx));

        if !lists.is_empty() {
            section = section.child(self.render_task_list_pills(
                project_id,
                &lists,
                active_list.as_deref(),
                cx,
            ));
        }

        section = section.child(
            crate::highlights::tipped_as(
                div()
                    .id(SharedString::from(format!("task-new-{project_id}")))
                    .pb(px(8.)),
                "Add a task: type it and press Return",
                Role::GenericContainer,
            )
            .child(Input::new(&input).small()),
        );

        if let Some(undo) = self.task_undo_for(project_id).cloned() {
            section = section.child(self.render_page_task_undo(&undo, cx));
        }

        let groups = grouped(&shown_tasks, |id| self.task_thread_live(id));
        let done_open = self.tasks.done_open.contains(project_id);
        let owned_groups: Vec<(StatusGroup, Vec<(ProjectTask, usize, Standing)>)> = groups
            .into_iter()
            .map(|(g, rows)| {
                (
                    g,
                    rows.into_iter()
                        .map(|r| (r.task.clone(), r.depth, r.standing))
                        .collect(),
                )
            })
            .collect();

        if owned_groups.is_empty() {
            let empty_msg = if !search_query.is_empty() || active_list.is_some() {
                "No tasks match this filter."
            } else {
                "No tasks yet."
            };
            return section
                .child(
                    div()
                        .py(px(14.))
                        .text_size(px(style::size::LABEL))
                        .text_color(style::faint_text(cx))
                        .child(empty_msg),
                )
                .into_any_element();
        }

        // Task details now open in the right dock sidebar (`shell::TASK_DETAIL`),
        // so the table keeps full width at all times.
        let compact = false;
        match view_mode {
            TaskViewMode::List => {
                section = section.child(self.render_task_table_header(compact, cx));
                for (group, rows) in owned_groups {
                    let folded = group == StatusGroup::Complete && !done_open;
                    section = section.child(self.render_task_group_heading(
                        project_id,
                        group,
                        rows.len(),
                        folded,
                        cx,
                    ));
                    if folded {
                        continue;
                    }
                    for (task, depth, standing) in rows {
                        section = section
                            .child(self.render_task_row(&task, depth, standing, compact, cx));
                    }
                }
            }
            TaskViewMode::Board => {
                section =
                    section.child(self.render_task_board(project_id, owned_groups, done_open, cx));
            }
        }
        section.into_any_element()
    }

    fn render_tasks_controls(
        &self,
        project_id: &str,
        mode: TaskViewMode,
        search_input: &Entity<InputState>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let fg = cx.theme().foreground;
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        let selected_bg = style::primary_opacity(cx, 0.14);
        let pid_list = project_id.to_owned();
        let pid_board = project_id.to_owned();
        let clear = search_input.clone();

        let toggle = h_flex()
            .h(px(24.))
            .p(px(2.))
            .gap(px(2.))
            .rounded(px(6.))
            .bg(style::primary_opacity(cx, 0.055))
            .border_1()
            .border_color(style::hairline(cx))
            .child(
                crate::highlights::tipped(
                    h_flex()
                        .id(SharedString::from(format!("tasks-mode-list-{project_id}")))
                        .role(Role::Button)
                        .h_full()
                        .px(px(7.))
                        .gap(px(4.))
                        .items_center()
                        .rounded(px(4.))
                        .cursor_pointer()
                        .text_size(px(style::size::SMALL))
                        .text_color(if mode == TaskViewMode::List {
                            fg
                        } else {
                            secondary
                        })
                        .when(mode == TaskViewMode::List, |el| el.bg(selected_bg))
                        .child(icons::symbol("list.bullet").with_size(px(11.)))
                        .child("List"),
                    "Show tasks as a table",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.tasks
                        .view_mode
                        .insert(pid_list.clone(), TaskViewMode::List);
                    cx.notify();
                })),
            )
            .child(
                crate::highlights::tipped(
                    h_flex()
                        .id(SharedString::from(format!("tasks-mode-board-{project_id}")))
                        .role(Role::Button)
                        .h_full()
                        .px(px(7.))
                        .gap(px(4.))
                        .items_center()
                        .rounded(px(4.))
                        .cursor_pointer()
                        .text_size(px(style::size::SMALL))
                        .text_color(if mode == TaskViewMode::Board {
                            fg
                        } else {
                            secondary
                        })
                        .when(mode == TaskViewMode::Board, |el| el.bg(selected_bg))
                        .child(icons::symbol("square.grid.2x2").with_size(px(11.)))
                        .child("Board"),
                    "Show tasks as columns",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.tasks
                        .view_mode
                        .insert(pid_board.clone(), TaskViewMode::Board);
                    cx.notify();
                })),
            );

        let search = crate::highlights::tipped_as(
            h_flex()
                .id(SharedString::from(format!("tasks-search-{project_id}")))
                .w(px(156.))
                .h(px(24.))
                .px(px(7.))
                .gap(px(5.))
                .items_center()
                .rounded(px(6.))
                .bg(style::primary_opacity(cx, 0.035))
                .border_1()
                .border_color(style::hairline(cx)),
            "Filter tasks by title, #number, list or owner",
            Role::GenericContainer,
        )
        .capture_key_down(cx.listener(move |_, ev: &KeyDownEvent, window, cx| {
            if ev.keystroke.key == "escape" {
                clear.update(cx, |s, cx| s.set_value("", window, cx));
                cx.stop_propagation();
            }
        }))
        .child(
            icons::symbol("magnifyingglass")
                .with_size(px(11.))
                .text_color(faint),
        )
        .child(
            div().flex_1().min_w_0().child(
                Input::new(search_input)
                    .appearance(false)
                    .small()
                    .cleanable(true)
                    .pl(px(0.)),
            ),
        );

        h_flex()
            .gap(px(8.))
            .items_center()
            .child(toggle)
            .child(search)
            .into_any_element()
    }

    fn render_task_list_pills(
        &self,
        project_id: &str,
        lists: &[String],
        active: Option<&str>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let fg = cx.theme().foreground;
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let active_bg = style::primary_opacity(cx, 0.12);
        let border = style::card_border(cx);
        let pid_all = project_id.to_owned();

        let mut bar = h_flex()
            .w_full()
            .flex_wrap()
            .gap(px(6.))
            .pb(px(8.))
            .items_center()
            .child(
                crate::highlights::tipped(
                    div()
                        .id(SharedString::from(format!("task-list-all-{project_id}")))
                        .role(Role::Button)
                        .px(px(9.))
                        .py(px(3.))
                        .rounded(px(99.))
                        .border_1()
                        .border_color(if active.is_none() {
                            border
                        } else {
                            style::hairline(cx)
                        })
                        .when(active.is_none(), |el| el.bg(active_bg))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .text_size(px(style::size::SMALL))
                        .text_color(if active.is_none() { fg } else { secondary })
                        .child("All"),
                    "Show tasks from every list",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.tasks.list_filter.remove(&pid_all);
                    cx.notify();
                })),
            );

        for (i, list_name) in lists.iter().enumerate() {
            let is_active = active.is_some_and(|a| a.eq_ignore_ascii_case(list_name));
            let pid = project_id.to_owned();
            let name = list_name.clone();
            let ring_color = list_color(list_name, cx);
            bar = bar.child(
                crate::highlights::tipped(
                    h_flex()
                        .id(("task-list-pill", i))
                        .role(Role::Button)
                        .gap(px(5.))
                        .items_center()
                        .px(px(9.))
                        .py(px(3.))
                        .rounded(px(99.))
                        .border_1()
                        .border_color(if is_active {
                            border
                        } else {
                            style::hairline(cx)
                        })
                        .when(is_active, |el| el.bg(active_bg))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .text_size(px(style::size::SMALL))
                        .text_color(if is_active { fg } else { secondary })
                        .child(
                            div()
                                .flex_none()
                                .size(px(7.))
                                .rounded_full()
                                .border(px(1.5))
                                .border_color(ring_color),
                        )
                        .child(list_name.clone()),
                    format!("Filter to list {list_name}"),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if is_active {
                        this.tasks.list_filter.remove(&pid);
                    } else {
                        this.tasks.list_filter.insert(pid.clone(), name.clone());
                    }
                    cx.notify();
                })),
            );
        }
        bar.into_any_element()
    }

    fn render_task_table_header(&self, compact: bool, cx: &App) -> AnyElement {
        let faint = style::faint_text(cx);
        let mut row = h_flex()
            .w_full()
            .gap(px(8.))
            .items_center()
            .px(px(6.))
            .py(px(5.))
            .border_b_1()
            .border_color(style::hairline(cx))
            .text_size(px(style::size::SMALL))
            .text_color(faint)
            .child(
                div()
                    .flex_1()
                    .min_w(px(120.))
                    .whitespace_nowrap()
                    .child("Task"),
            );
        if !compact {
            row = row
                .child(div().flex_none().w(px(78.)).child("List"))
                .child(div().flex_none().w(px(STATUS_CELL_W)).child("Status"));
        }
        row = row
            .child(
                div()
                    .flex_none()
                    .w(px(if compact { 82. } else { 92. }))
                    .child("Runs"),
            )
            .child(div().flex_none().w(px(24.)).child("Pri"));
        if !compact {
            row = row.child(div().flex_none().w(px(56.)).child("Owner"));
        }
        row.child(div().flex_none().w(px(20.))).into_any_element()
    }

    fn render_task_board(
        &mut self,
        project_id: &str,
        groups: Vec<(StatusGroup, Vec<(ProjectTask, usize, Standing)>)>,
        done_open: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        let card_bg = style::primary_opacity(cx, 0.035);
        let border = style::card_border(cx);
        let selected_bg = style::sidebar_selected(cx);

        let cards: Vec<(ProjectTask, Standing)> = groups
            .into_iter()
            .flat_map(|(_, rows)| rows.into_iter().map(|(t, _, s)| (t, s)))
            .collect();
        let done_count = cards.iter().filter(|(_, s)| s.status.closed()).count();
        // Every open status keeps its column, as a place to see it's empty;
        // the closed ones come when they're asked for.
        let columns_order = StatusGroup::ALL
            .iter()
            .flat_map(|g| g.across())
            .filter(|s| !s.closed() || (done_open && cards.iter().any(|(_, c)| c.status == *s)));

        let selected_id = self.tasks.selected.get(project_id).cloned();

        let mut board = h_flex().w_full().items_start().gap(px(10.)).pt(px(4.));
        for col_status in columns_order {
            let cards: Vec<_> = cards
                .iter()
                .filter(|(_, s)| s.status == col_status)
                .cloned()
                .collect();
            let mut col = v_flex()
                .flex_1()
                .min_w(px(160.))
                .gap(px(8.))
                .p(px(8.))
                .rounded(px(8.))
                .bg(style::primary_opacity(cx, 0.02))
                .border_1()
                .border_color(style::hairline(cx))
                .child(
                    h_flex()
                        .gap(px(6.))
                        .items_center()
                        .pb(px(2.))
                        .text_size(px(style::size::SMALL))
                        .child(status_icon(col_status, cx))
                        .child(
                            div()
                                .font_semibold()
                                .text_color(secondary)
                                .child(col_status.heading()),
                        )
                        .child(div().text_color(faint).child(cards.len().to_string())),
                );

            for (task, standing) in cards {
                let is_selected = selected_id.as_deref() == Some(task.id.as_str());
                let pid = task.project_id.clone();
                let tid = task.id.clone();
                let (menu_pid, menu_id) = (pid.clone(), tid.clone());
                let closed = task.state.closed();
                let run_badge = self.task_run_badge(&task);
                col = col.child(
                    crate::highlights::tipped(
                        v_flex()
                            .id(SharedString::from(format!("task-card-{}", task.id)))
                            .role(Role::Button)
                            .w_full()
                            .gap(px(6.))
                            .p(px(9.))
                            .rounded(px(7.))
                            .bg(if is_selected { selected_bg } else { card_bg })
                            .border_1()
                            .border_color(border)
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover))
                            .child(
                                div()
                                    .w_full()
                                    .text_size(px(style::size::DETAIL))
                                    .line_height(px(17.))
                                    .font_medium()
                                    .when(closed, |s| s.text_color(faint).line_through())
                                    .child(task.title.clone()),
                            )
                            .child(
                                h_flex()
                                    .w_full()
                                    .flex_wrap()
                                    .gap(px(5.))
                                    .items_center()
                                    .text_size(px(style::size::SMALL))
                                    .text_color(faint)
                                    .child(format!("#{}", task.number))
                                    .when(standing.needs_you, |el| {
                                        el.child(needs_you_badge(&task.id, cx))
                                    })
                                    .when_some(
                                        task.own_list().map(str::to_owned),
                                        |el, list_name| {
                                            let c = list_color(&list_name, cx);
                                            el.child(
                                                h_flex()
                                                    .gap(px(4.))
                                                    .items_center()
                                                    .px(px(5.))
                                                    .py(px(1.))
                                                    .rounded(px(4.))
                                                    .bg(style::chip_fill(cx))
                                                    .child(
                                                        div()
                                                            .size(px(5.))
                                                            .rounded_full()
                                                            .border(px(1.2))
                                                            .border_color(c),
                                                    )
                                                    .child(list_name),
                                            )
                                        },
                                    )
                                    .when_some(task.priority, |el, p| {
                                        el.child(
                                            icons::symbol(p.symbol())
                                                .with_size(px(10.))
                                                .text_color(priority_color(p, cx)),
                                        )
                                    })
                                    .child(div().flex_1())
                                    .when_some(run_badge, |el, (_, label, live)| {
                                        let col = match live {
                                            ThreadLive::NeedsYou => style::needs_you_text(cx),
                                            ThreadLive::Running => style::status_progress(cx),
                                            ThreadLive::Idle => style::link_text(cx),
                                        };
                                        el.child(div().text_color(col).child(label))
                                    })
                                    .when_some(
                                        task.owner.as_ref().map(|o| o.label().to_owned()),
                                        |el, o| el.child(o),
                                    ),
                            ),
                        format!("Inspect #{} ({})", task.number, standing.status.heading()),
                    )
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        let next = if is_selected { None } else { Some(tid.clone()) };
                        this.select_project_task(&pid, next, cx);
                    }))
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                            this.open_task_row_menu(&menu_pid, &menu_id, ev.position, window, cx);
                        }),
                    ),
                );
            }
            board = board.child(col);
        }

        let mut wrap = v_flex().w_full().gap(px(8.)).child(
            div()
                .id(SharedString::from(format!(
                    "task-board-scroll-{project_id}"
                )))
                .w_full()
                .overflow_x_scroll()
                .pb(px(4.))
                .child(board),
        );
        if done_count > 0 {
            let pid = project_id.to_owned();
            wrap = wrap.child(
                crate::highlights::tipped(
                    h_flex()
                        .id(SharedString::from(format!(
                            "board-done-toggle-{project_id}"
                        )))
                        .role(Role::Button)
                        .gap(px(5.))
                        .items_center()
                        .cursor_pointer()
                        .text_size(px(style::size::SMALL))
                        .text_color(faint)
                        .child(if done_open {
                            format!("Hide Done ({done_count})")
                        } else {
                            format!("Show Done ({done_count})")
                        }),
                    if done_open {
                        "Hide the closed ones"
                    } else {
                        "Show the closed ones"
                    },
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if !this.tasks.done_open.remove(&pid) {
                        this.tasks.done_open.insert(pid.clone());
                    }
                    cx.notify();
                })),
            );
        }
        wrap.into_any_element()
    }

    fn task_run_badge(&self, task: &ProjectTask) -> Option<(String, String, ThreadLive)> {
        let live_needs = task.thread_ids.iter().rev().find_map(|id| {
            (self.task_thread_live(id) == Some(ThreadLive::NeedsYou))
                .then(|| {
                    self.threads
                        .get(id)
                        .map(|t| (t.id.clone(), t.title.clone()))
                })
                .flatten()
        });
        if let Some((id, _)) = live_needs {
            return Some((id, "Needs you".to_owned(), ThreadLive::NeedsYou));
        }
        let live_running = task.thread_ids.iter().rev().find_map(|id| {
            (self.task_thread_live(id) == Some(ThreadLive::Running))
                .then(|| {
                    self.threads
                        .get(id)
                        .map(|t| (t.id.clone(), t.title.clone()))
                })
                .flatten()
        });
        if let Some((id, _)) = live_running {
            return Some((id, "Working".to_owned(), ThreadLive::Running));
        }
        task.thread_ids.iter().rev().find_map(|id| {
            let live = self.task_thread_live(id)?;
            self.threads.get(id).map(|t| {
                let title = if t.title.is_empty() {
                    "Thread".to_owned()
                } else {
                    t.title.clone()
                };
                (t.id.clone(), title, live)
            })
        })
    }

    pub(crate) fn render_page_task_undo(
        &self,
        undo: &TaskUndo,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let link = style::link_text(cx);
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        h_flex()
            .w_full()
            .items_center()
            .gap(px(8.))
            .mb(px(6.))
            .px(px(8.))
            .py(px(5.))
            .rounded(px(6.))
            .bg(style::primary_opacity(cx, 0.04))
            .border_1()
            .border_color(style::card_border(cx))
            .text_size(px(style::size::SMALL))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_color(style::secondary_text(cx))
                    .child(undo.summary.clone()),
            )
            .child(
                crate::highlights::tipped(
                    div()
                        .id("task-page-undo")
                        .cursor_pointer()
                        .font_semibold()
                        .text_color(link)
                        .hover(|s| s.underline())
                        .child("Undo"),
                    "Put the task back as it was",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.undo_task_change(cx);
                })),
            )
            .child(
                crate::highlights::tipped(
                    div()
                        .id("task-page-undo-close")
                        .cursor_pointer()
                        .px(px(3.))
                        .rounded(px(4.))
                        .text_color(faint)
                        .hover(move |s| s.bg(hover))
                        .child(icons::symbol("xmark").with_size(px(10.))),
                    "Dismiss undo notice",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.dismiss_task_undo(cx);
                })),
            )
            .into_any_element()
    }

    fn render_task_group_heading(
        &self,
        project_id: &str,
        group: StatusGroup,
        count: usize,
        folded: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let closed = group == StatusGroup::Complete;
        let row = h_flex()
            .id(SharedString::from(format!(
                "task-group-{project_id}-{}",
                group.heading()
            )))
            .gap(px(6.))
            .items_center()
            .pt(px(12.))
            .pb(px(4.))
            .text_size(px(style::size::SMALL))
            .text_color(style::faint_text(cx))
            .child(
                div()
                    .font_semibold()
                    .text_color(style::secondary_text(cx))
                    .child(group.heading()),
            )
            .child(count.to_string());
        if !closed {
            return row.into_any_element();
        }
        let pid = project_id.to_owned();
        crate::highlights::tipped(
            row.cursor_pointer().child(
                icons::symbol(if folded {
                    "chevron.right"
                } else {
                    "chevron.down"
                })
                .with_size(px(10.))
                .text_color(style::faint_text(cx)),
            ),
            if folded {
                "Show the closed ones"
            } else {
                "Hide the closed ones"
            },
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            if !this.tasks.done_open.remove(&pid) {
                this.tasks.done_open.insert(pid.clone());
            }
            cx.notify();
        }))
        .into_any_element()
    }

    fn render_task_row(
        &mut self,
        task: &ProjectTask,
        depth: usize,
        standing: Standing,
        compact: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let pending = task.id.starts_with("pending:");
        let closed = task.state.closed();
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let selected_bg = style::sidebar_selected(cx);
        let is_selected = !pending
            && self
                .tasks
                .selected
                .get(&task.project_id)
                .is_some_and(|id| id == &task.id);

        let tick_task = task.clone();
        let tick = crate::highlights::tipped(
            div()
                .id(SharedString::from(format!("task-tick-{}", task.id)))
                .flex_none()
                .cursor_pointer()
                .child(status_or_filling(task, standing.status, cx)),
            if pending {
                "Adding it"
            } else if closed {
                "Open it again"
            } else if task.is_question() {
                "Mark it settled"
            } else {
                "Mark it done"
            },
        )
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            cx.stop_propagation();
            if tick_task.state.closed() {
                this.reopen_task(&tick_task, cx);
            } else {
                this.resolve_task(&tick_task, None, cx);
            }
        }));

        let tip = task
            .answer
            .clone()
            .or_else(|| task.details.clone())
            .unwrap_or_else(|| task.title.clone());

        let row_group = SharedString::from(format!("task-row-grp-{}", task.id));
        let drop_group = row_group.clone();
        let drop_task = task.clone();
        let removed_color = style::removed_text(cx);
        let select_pid = task.project_id.clone();
        let select_id = task.id.clone();
        let (menu_pid, menu_id) = (task.project_id.clone(), task.id.clone());

        let kind_mark = if task.is_question() {
            Some(("questionmark.circle", style::needs_you(cx)))
        } else {
            task.work_kind.map(|wk| {
                let col = match wk {
                    WorkKind::Feature => style::added_text(cx),
                    WorkKind::Bug => style::removed_text(cx),
                    WorkKind::Chore | WorkKind::Other => secondary,
                };
                (wk.symbol(), col)
            })
        };

        let (list_cell, status_cell, run_cell, pri_cell, owner_cell) =
            self.render_task_row_meta(task, standing.status, compact, cx);

        let mut row = h_flex()
            .id(SharedString::from(format!("task-row-{}", task.id)))
            .group(row_group)
            .w_full()
            .gap(px(8.))
            .items_center()
            .pl(px(6. + 18. * depth as f32))
            .pr(px(6.))
            .py(px(6.))
            .rounded(px(5.))
            .border_b_1()
            .border_color(style::primary_opacity(cx, 0.035))
            .when(is_selected, |s| s.bg(selected_bg))
            .hover(move |s| s.bg(hover))
            .when(!pending, |s| s.cursor_pointer())
            .when(pending, |s| s.opacity(0.6))
            .child(tick)
            .when_some(kind_mark, |s, (sym, col)| {
                s.child(icons::symbol(sym).with_size(px(11.)).text_color(col))
            })
            .child(
                div()
                    .flex_1()
                    .min_w(px(100.))
                    .truncate()
                    .text_size(px(style::size::LABEL))
                    .when(closed, |s| s.text_color(faint).line_through())
                    .when(task.filling("title"), |s| s.text_color(faint).italic())
                    .child(task.title.clone()),
            )
            .when(standing.needs_you, |s| {
                s.child(needs_you_badge(&task.id, cx))
            })
            .child(
                div()
                    .flex_none()
                    .text_size(px(style::size::SMALL))
                    .text_color(faint)
                    .child(if pending {
                        String::new()
                    } else {
                        format!("#{}", task.number)
                    }),
            );
        if !compact {
            row = row.child(list_cell).child(status_cell);
        }
        row = row.child(run_cell).child(pri_cell);
        if !compact {
            row = row.child(owner_cell);
        }

        if !pending && !closed {
            row = row.child(
                crate::highlights::tipped(
                    div()
                        .id(SharedString::from(format!("task-drop-{}", task.id)))
                        .flex_none()
                        .size(px(20.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(4.))
                        .invisible()
                        .group_hover(drop_group, |d| d.visible())
                        .text_color(faint)
                        .hover(move |s| s.bg(hover).text_color(removed_color))
                        .child(icons::symbol("xmark").with_size(px(10.))),
                    if task.is_question() {
                        "Drop this question"
                    } else {
                        "Drop this task"
                    },
                )
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    cx.stop_propagation();
                    this.drop_task(&drop_task, cx);
                })),
            );
        } else {
            row = row.child(div().flex_none().w(px(20.)));
        }

        crate::highlights::tipped(row, tip)
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                if !pending {
                    let next = if is_selected {
                        None
                    } else {
                        Some(select_id.clone())
                    };
                    this.select_project_task(&select_pid, next, cx);
                }
            }))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    this.open_task_row_menu(&menu_pid, &menu_id, ev.position, window, cx);
                }),
            )
            .into_any_element()
    }

    fn render_task_row_meta(
        &self,
        task: &ProjectTask,
        status: Status,
        compact: bool,
        cx: &mut Context<Self>,
    ) -> (AnyElement, AnyElement, AnyElement, AnyElement, AnyElement) {
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let run_badge = self.task_run_badge(task);
        let owner = task.owner.as_ref().map(|o| o.label().to_owned());
        let run_w = if compact { 82. } else { 92. };

        let list_cell: AnyElement = match task.own_list() {
            Some(list_name) => {
                let ring = list_color(list_name, cx);
                h_flex()
                    .flex_none()
                    .w(px(78.))
                    .gap(px(5.))
                    .items_center()
                    .child(
                        div()
                            .flex_none()
                            .size(px(6.5))
                            .rounded_full()
                            .border(px(1.4))
                            .border_color(ring),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(px(style::size::SMALL))
                            .text_color(secondary)
                            .child(list_name.to_owned()),
                    )
                    .into_any_element()
            }
            None => div()
                .flex_none()
                .w(px(78.))
                .text_size(px(style::size::SMALL))
                .text_color(faint)
                .child("—")
                .into_any_element(),
        };

        // An agent says it finished this task of the user's: the column says
        // so, in Done's green, until they close it or set a state.
        let status_cell = h_flex().flex_none().w(px(STATUS_CELL_W)).items_center();
        let status_cell = if task.agent_finished() {
            status_cell.child(agent_finished_mark(task, cx))
        } else {
            status_cell
                .gap(px(5.))
                .child(
                    div()
                        .flex_none()
                        .size(px(6.))
                        .rounded_full()
                        .bg(status_color(status, cx)),
                )
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(px(style::size::SMALL))
                        .text_color(secondary)
                        .child(status.heading()),
                )
        }
        .into_any_element();

        let run_cell: AnyElement = match run_badge {
            Some((open_id, label, live)) => {
                let (fg, bg) = match live {
                    ThreadLive::NeedsYou => {
                        (style::needs_you_text(cx), style::primary_opacity(cx, 0.06))
                    }
                    ThreadLive::Running => {
                        (style::status_progress(cx), style::primary_opacity(cx, 0.06))
                    }
                    ThreadLive::Idle => (style::link_text(cx), style::primary_opacity(cx, 0.04)),
                };
                div()
                    .flex_none()
                    .w(px(run_w))
                    .child(
                        crate::highlights::tipped(
                            h_flex()
                                .id(SharedString::from(format!("task-run-{}", task.id)))
                                .role(Role::Button)
                                .max_w(px(run_w - 2.))
                                .gap(px(4.))
                                .items_center()
                                .px(px(6.))
                                .py(px(1.5))
                                .rounded(px(99.))
                                .bg(bg)
                                .cursor_pointer()
                                .hover(move |s| s.bg(hover))
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(px(style::size::SMALL))
                                        .text_color(fg)
                                        .child(label.clone()),
                                ),
                            format!("Open thread: {label}"),
                        )
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, window, cx| {
                                cx.stop_propagation();
                                this.open_thread_from_page(open_id.clone(), window, cx);
                            },
                        )),
                    )
                    .into_any_element()
            }
            None => div()
                .flex_none()
                .w(px(run_w))
                .text_size(px(style::size::SMALL))
                .text_color(faint)
                .child("—")
                .into_any_element(),
        };

        let pri_cell: AnyElement = match task.priority {
            Some(p) => div()
                .flex_none()
                .w(px(24.))
                .flex()
                .items_center()
                .child(
                    icons::symbol(p.symbol())
                        .with_size(px(11.))
                        .text_color(priority_color(p, cx)),
                )
                .into_any_element(),
            None => div()
                .flex_none()
                .w(px(24.))
                .text_size(px(style::size::SMALL))
                .text_color(faint)
                .child("—")
                .into_any_element(),
        };

        let owner_cell = div()
            .flex_none()
            .w(px(56.))
            .truncate()
            .text_size(px(style::size::SMALL))
            .text_color(faint)
            .child(owner.unwrap_or_else(|| "—".to_owned()))
            .into_any_element();

        (list_cell, status_cell, run_cell, pri_cell, owner_cell)
    }
}

/// Deterministic ring color for a task list name.
pub(crate) fn list_color(name: &str, cx: &App) -> Hsla {
    let lower = name.trim().to_lowercase();
    if lower == "backlog" || lower == "inbox" {
        return style::secondary_text(cx);
    }
    if lower.starts_with("milestone") || lower.starts_with("sprint") || lower.starts_with("v") {
        return style::status_progress(cx);
    }
    if lower.contains("idea") || lower.contains("later") {
        return style::needs_you(cx);
    }
    let hash = lower.bytes().fold(0u32, |acc, b| {
        acc.wrapping_mul(31).wrapping_add(u32::from(b))
    });
    match hash % 4 {
        0 => style::status_progress(cx),
        1 => style::added_text(cx),
        2 => style::needs_you(cx),
        _ => style::control_accent(cx),
    }
}

pub(crate) fn priority_color(priority: Priority, cx: &App) -> Hsla {
    match priority {
        Priority::Urgent | Priority::High => style::removed_text(cx),
        Priority::Medium | Priority::Other => style::needs_you(cx),
        Priority::Low => style::status_progress(cx),
    }
}

/// The Status column's width: room for "Agent finished".
const STATUS_CELL_W: f32 = 94.;

/// What the mark's tooltip says, and its name for the app's scripts.
pub(crate) const AGENT_FINISHED_TIP: &str =
    "An agent says this is finished. Mark it done, or set its status if it isn't";

/// "Agent finished", in Done's green with its dot: on a task of the user's
/// an agent says it has finished, until they close it or set a state.
pub(crate) fn agent_finished_mark(task: &ProjectTask, cx: &App) -> AnyElement {
    let green = style::added_text(cx);
    crate::highlights::tipped_as(
        h_flex()
            .id(SharedString::from(format!(
                "task-agent-finished-{}",
                task.id
            )))
            .flex_none()
            .gap(px(5.))
            .items_center()
            .text_size(px(style::size::SMALL))
            .text_color(green)
            .child(div().flex_none().size(px(6.)).rounded_full().bg(green))
            .child("Agent finished"),
        AGENT_FINISHED_TIP,
        Role::GenericContainer,
    )
    .into_any_element()
}

pub(crate) fn status_color(status: Status, cx: &App) -> Hsla {
    match status {
        Status::Doing | Status::Waiting => style::status_progress(cx),
        Status::UpNext | Status::Todo | Status::Backlog => style::secondary_text(cx),
        Status::Dropped => style::faint_text(cx),
        Status::Done => style::added_text(cx),
    }
}

/// A grey bar pulsing where a value will go while the runner's model fills
/// it in (`ProjectTask::auto_filling`), as the sidebar's loading rows do.
/// `look` is `filling_look(cx)`, taken before any closure that draws one.
pub(crate) fn filling_bar(
    id: impl Into<ElementId>,
    width: f32,
    (color, still): (Hsla, bool),
) -> AnyElement {
    let bar = div()
        .flex_none()
        .w(px(width))
        .h(px(14.))
        .rounded(px(5.))
        .bg(color);
    if still {
        return bar.into_any_element();
    }
    bar.with_animation(
        id,
        Animation::new(Duration::from_millis(1400))
            .repeat()
            .with_easing(bounce(ease_in_out)),
        |el, delta| el.opacity(1. - delta * 0.6),
    )
    .into_any_element()
}

/// The bar's colour, and whether it holds still (Reduce motion).
pub(crate) fn filling_look(cx: &App) -> (Hsla, bool) {
    (style::primary_opacity(cx, 0.09), cx.reduce_motion())
}

/// The status mark, or a small turning arc while the model fills it in.
pub(crate) fn status_or_filling(task: &ProjectTask, status: Status, cx: &App) -> AnyElement {
    if task.auto_filling.is_empty() || task.state.closed() {
        return status_turning(status, cx);
    }
    turning_ring(style::secondary_text(cx), cx).into_any_element()
}

/// A status mark's size, and the ring's with the room it keeps round itself.
const MARK: f32 = 13.;
const RING: f32 = 15.;

/// Three quarters of a ring going round (still with Reduce motion), as big as
/// the other marks.
pub(crate) fn turning_ring(color: Hsla, cx: &App) -> Div {
    let out = px((MARK - RING) / 2.);
    div().flex_none().relative().size(px(MARK)).child(
        div().absolute().left(out).top(out).child(
            crate::spinner::TurningArc::new(RING, color)
                .hosted()
                .still(cx.reduce_motion()),
        ),
    )
}

/// The status mark where tasks are listed: In progress turns, whether or not
/// an agent is on it just now.
pub(crate) fn status_turning(status: Status, cx: &App) -> AnyElement {
    match status {
        Status::Doing => turning_ring(status_color(status, cx), cx).into_any_element(),
        _ => status_icon(status, cx),
    }
}

/// A task's status as a small still mark (icons.rs), for a menu or a line of
/// what happened.
pub(crate) fn status_icon(status: Status, cx: &App) -> AnyElement {
    icons::symbol(status.symbol())
        .with_size(px(MARK))
        .text_color(status_color(status, cx))
        .into_any_element()
}

/// Needs you: a yes or no beside the status, never instead of it.
pub(crate) fn needs_you_badge(task_id: &str, cx: &App) -> AnyElement {
    let fill = style::needs_you(cx);
    crate::highlights::tipped_as(
        h_flex()
            .id(SharedString::from(format!("task-needs-you-{task_id}")))
            .flex_none()
            .gap(px(4.))
            .items_center()
            .px(px(6.))
            .py(px(1.5))
            .rounded(px(5.))
            .bg(fill)
            .text_color(style::text_on_fill(fill))
            .text_size(px(style::size::SMALL))
            .line_height(px(15.))
            .font_semibold()
            .child(icons::symbol("task.needsyou").with_size(px(11.)))
            .child("Needs you"),
        "This one is waiting on you",
        Role::GenericContainer,
    )
    .into_any_element()
}
