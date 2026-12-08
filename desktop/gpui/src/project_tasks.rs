//! Each project's tasks and open questions in the app (docs/protocol/projects.md,
//! "Tasks"; the projectTasks experiment): loaded with `tasks.list`, kept
//! current by `tasks.updated`, and changed optimistically, rolled back with
//! the runner's error if it refuses.
use crate::app::Threadbear;
use crate::project_page::page_heading;
use crate::style::{self, px};
use crate::{call, call_action, icons};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{h_flex, v_flex, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::project_tasks::{
    decode_list, grouped, merge_loaded_tasks, thread_live, ProjectTask, State, Status, ThreadLive,
};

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
    /// The runner has the experiment on (`tasks.list`'s `on`).
    pub(crate) on: bool,
    pub(crate) by_project: HashMap<String, Vec<ProjectTask>>,
    /// Each project's new-task field, made the first time its page draws.
    pub(crate) adding: HashMap<String, (Entity<InputState>, Subscription)>,
    /// Projects whose Done group is open on the page.
    pub(crate) done_open: HashSet<String>,
    /// The task or question unfolded inline on the project page.
    pub(crate) expanded: Option<String>,
    /// Resolution-note fields for unfolded questions on the project page.
    pub(crate) answer_inputs: HashMap<String, (Entity<InputState>, Subscription)>,
    /// Task id whose Discuss thread is currently being created.
    pub(crate) discussing: Option<String>,
    /// Most recent resolve/drop action, offered as a one-click Undo.
    pub(crate) last_undo: Option<TaskUndo>,
    next_undo: u64,
    generation: u64,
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
        self.tasks
            .by_project
            .get(project_id)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub(crate) fn task_for(&self, project_id: &str, task_id: &str) -> Option<ProjectTask> {
        self.tasks_for(project_id)
            .iter()
            .find(|t| t.id == task_id)
            .cloned()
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

    pub(crate) fn task_status(&self, task: &ProjectTask) -> Status {
        task.status(|id| self.task_thread_live(id))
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
                match result {
                    Ok(value) => {
                        let on = value["on"].as_bool() == Some(true);
                        this.tasks.on = on || !updated.is_empty();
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
                    }
                    Err(_) => {
                        if updated.is_empty() {
                            this.tasks.on = false;
                            this.tasks.by_project.clear();
                        }
                    }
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
        self.tasks.by_project.insert(project_id.to_owned(), list);
        cx.notify();
    }

    fn replace_task(&mut self, task: ProjectTask) {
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
    fn replace_task_if_newer(&mut self, task: ProjectTask) {
        self.tasks.optimistic_during_load.remove(&task.id);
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
        let all = self.tasks_for(project_id);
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

    /// Ticks a task or question off, or back on, at once; the runner's
    /// refusal puts it back and says why.
    pub(crate) fn set_task_state(
        &mut self,
        task: &ProjectTask,
        state: State,
        cx: &mut Context<Self>,
    ) {
        if task.id.starts_with("pending:") || task.state == state {
            return;
        }
        let before = task.clone();
        let mut after = task.clone();
        after.state = state;
        self.tasks.generation += 1;
        let expected_gen = self.tasks.generation;
        self.replace_task_optimistic(after);
        cx.notify();
        let going = call_action(
            self.client.clone(),
            "tasks.update",
            json!({ "taskId": task.id, "state": state.wire(), "rev": task.rev }),
        );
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
        let title = title.trim().to_owned();
        if title.is_empty() {
            return;
        }
        self.tasks.next_pending += 1;
        let pending_id = format!("pending:{}", self.tasks.next_pending);
        let order = self
            .tasks_for(project_id)
            .iter()
            .filter(|t| t.parent_id.is_none())
            .map(|t| t.order)
            .fold(0.0_f64, f64::max)
            + 1.0;
        let pending: ProjectTask = match serde_json::from_value(json!({
            "id": pending_id, "number": 0, "projectId": project_id, "type": "task",
            "title": title, "state": "todo", "threadIds": [], "order": order, "rev": 0,
        })) {
            Ok(t) => t,
            Err(_) => return,
        };
        self.replace_task(pending);
        cx.notify();
        let going = call_action(
            self.client.clone(),
            "tasks.create",
            json!({ "projectId": project_id, "title": title }),
        );
        let project_id = project_id.to_owned();
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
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
        let tasks = self.tasks_for(project_id);
        let done_open = self.tasks.done_open.contains(project_id);
        let groups: Vec<Value> = grouped(tasks, |id| self.task_thread_live(id))
            .into_iter()
            .map(|(status, rows)| {
                let folded = matches!(status, Status::Done | Status::Dropped) && !done_open;
                json!({
                    "heading": status.heading(),
                    "count": rows.len(),
                    "folded": folded,
                    "rows": if folded { vec![] } else {
                        rows.iter().map(|r| r.task.title.clone()).collect::<Vec<_>>()
                    },
                })
            })
            .collect();
        json!({
            "open": tasks.iter().filter(|t| !t.state.closed()).count(),
            "groups": groups,
        })
    }

    fn ensure_page_answer_input(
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

    /// The project page's Tasks: a field to add one, then a group per status
    /// (Needs you first), subtasks nested under their task, Done folded.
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
        let tasks = self.tasks_for(project_id).to_vec();
        let open = tasks.iter().filter(|t| !t.state.closed()).count();
        let detail = (open > 0).then(|| format!("{open} open"));
        let mut section = v_flex()
            .w_full()
            .child(page_heading("Tasks", detail, None, cx))
            .child(
                crate::highlights::tipped_as(
                    div()
                        .id(SharedString::from(format!("task-new-{project_id}")))
                        .pb(px(6.)),
                    "Add a task: type it and press Return",
                    Role::GenericContainer,
                )
                .child(Input::new(&input).small()),
            );

        if let Some(undo) = self.task_undo_for(project_id).cloned() {
            section = section.child(self.render_page_task_undo(&undo, cx));
        }

        let groups = grouped(&tasks, |id| self.task_thread_live(id));
        let done_open = self.tasks.done_open.contains(project_id);
        let owned_groups: Vec<(Status, Vec<(ProjectTask, usize, Status)>)> = groups
            .into_iter()
            .map(|(s, rows)| {
                (
                    s,
                    rows.into_iter()
                        .map(|r| (r.task.clone(), r.depth, r.status))
                        .collect(),
                )
            })
            .collect();

        for (status, rows) in owned_groups {
            let folded = matches!(status, Status::Done | Status::Dropped) && !done_open;
            section = section.child(self.render_task_group_heading(
                project_id,
                status,
                rows.len(),
                folded,
                cx,
            ));
            if folded {
                continue;
            }
            for (task, depth, row_status) in rows {
                section = section.child(self.render_task_row(&task, depth, row_status, window, cx));
            }
        }
        section.into_any_element()
    }

    fn render_page_task_undo(&self, undo: &TaskUndo, cx: &mut Context<Self>) -> AnyElement {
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
        status: Status,
        count: usize,
        folded: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let closed = matches!(status, Status::Done | Status::Dropped);
        let row = h_flex()
            .id(SharedString::from(format!(
                "task-group-{project_id}-{}",
                status.heading()
            )))
            .gap(px(6.))
            .items_center()
            .pt(px(12.))
            .pb(px(4.))
            .text_size(px(style::size::SMALL))
            .text_color(style::faint_text(cx))
            .child(status_icon(status, cx))
            .child(
                div()
                    .font_semibold()
                    .text_color(style::secondary_text(cx))
                    .child(status.heading()),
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
        status: Status,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let pending = task.id.starts_with("pending:");
        let closed = task.state.closed();
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        let tick_task = task.clone();
        let tick = crate::highlights::tipped(
            div()
                .id(SharedString::from(format!("task-tick-{}", task.id)))
                .flex_none()
                .cursor_pointer()
                .child(status_icon(status, cx)),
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
                this.set_task_state(&tick_task, State::Todo, cx);
            } else {
                this.resolve_task(&tick_task, None, cx);
            }
        }));
        let live_needs_thread = task.thread_ids.iter().rev().find_map(|id| {
            (self.task_thread_live(id) == Some(ThreadLive::NeedsYou))
                .then(|| {
                    self.threads
                        .get(id)
                        .map(|t| (t.id.clone(), t.title.clone()))
                })
                .flatten()
        });
        let thread = live_needs_thread
            .as_ref()
            .map(|(id, title)| (id.clone(), title.clone(), ThreadLive::NeedsYou))
            .or_else(|| {
                task.thread_ids.iter().rev().find_map(|id| {
                    let live = self.task_thread_live(id)?;
                    self.threads
                        .get(id)
                        .map(|t| (t.id.clone(), t.title.clone(), live))
                })
            });
        let live_needs_id = live_needs_thread.map(|(id, _)| id);
        let owner = task.owner.as_ref().map(|o| o.label().to_owned());
        let tip = if live_needs_id.is_some() {
            thread
                .as_ref()
                .map(|(_, title, _)| format!("Open {title}"))
                .unwrap_or_else(|| task.title.clone())
        } else {
            task.answer
                .clone()
                .or_else(|| task.details.clone())
                .unwrap_or_else(|| task.title.clone())
        };
        let expanded = !pending && self.tasks.expanded.as_deref() == Some(task.id.as_str());
        let row_group = SharedString::from(format!("task-row-grp-{}", task.id));
        let drop_group = row_group.clone();
        let drop_task = task.clone();
        let removed_color = style::removed_text(cx);
        let toggle_id = task.id.clone();

        let mut row = h_flex()
            .id(SharedString::from(format!("task-row-{}", task.id)))
            .group(row_group)
            .w_full()
            .gap(px(8.))
            .items_center()
            .pl(px(6. + 18. * depth as f32))
            .pr(px(6.))
            .py(px(5.))
            .rounded(px(5.))
            .hover(move |s| s.bg(hover))
            .when(!pending, |s| s.cursor_pointer())
            .when(pending, |s| s.opacity(0.6))
            .child(tick)
            .child(
                div()
                    .flex_none()
                    .w(px(34.))
                    .text_size(px(style::size::SMALL))
                    .text_color(faint)
                    .child(if pending {
                        String::new()
                    } else {
                        format!("#{}", task.number)
                    }),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(style::size::LABEL))
                    .when(closed, |s| s.text_color(faint).line_through())
                    .child(task.title.clone()),
            )
            .when_some(thread.as_ref().map(|(_, t, _)| t.clone()), |s, title| {
                s.child(
                    div()
                        .flex_none()
                        .max_w(px(160.))
                        .truncate()
                        .text_size(px(style::size::SMALL))
                        .text_color(style::control_accent(cx))
                        .child(title),
                )
            })
            .when_some(owner, |s, owner| {
                s.child(
                    div()
                        .flex_none()
                        .max_w(px(80.))
                        .truncate()
                        .text_size(px(style::size::SMALL))
                        .text_color(faint)
                        .child(owner),
                )
            });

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
        }

        let header = crate::highlights::tipped(row, tip).on_click(cx.listener(
            move |this, _: &ClickEvent, window, cx| {
                if let Some(id) = live_needs_id.clone() {
                    this.open_thread_from_page(id, window, cx);
                } else if !pending {
                    if this.tasks.expanded.as_deref() == Some(toggle_id.as_str()) {
                        this.tasks.expanded = None;
                    } else {
                        this.tasks.expanded = Some(toggle_id.clone());
                    }
                    cx.notify();
                }
            },
        ));

        if !expanded {
            return header.into_any_element();
        }

        let detail = self.render_task_detail(task, thread, depth, window, cx);
        v_flex()
            .w_full()
            .rounded(px(6.))
            .bg(style::primary_opacity(cx, 0.03))
            .border_1()
            .border_color(style::card_border(cx))
            .mb(px(4.))
            .child(header)
            .child(detail)
            .into_any_element()
    }

    fn render_task_detail(
        &mut self,
        task: &ProjectTask,
        thread: Option<(String, String, ThreadLive)>,
        depth: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let closed = task.state.closed();
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let mut body = v_flex()
            .w_full()
            .gap(px(8.))
            .pl(px(58. + 18. * depth as f32))
            .pr(px(10.))
            .pb(px(10.));

        if let Some(details) = task
            .details
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            body = body.child(
                div()
                    .w_full()
                    .text_size(px(style::size::DETAIL))
                    .line_height(px(17.))
                    .text_color(secondary)
                    .child(details.to_owned()),
            );
        }

        if let Some(answer) = task
            .answer
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            body = body.child(
                div()
                    .w_full()
                    .text_size(px(style::size::DETAIL))
                    .line_height(px(17.))
                    .text_color(style::added_text(cx))
                    .child(format!("Resolution: {answer}")),
            );
        }

        if let Some((open_id, title, live)) = thread {
            let state_label = match live {
                ThreadLive::Running => "Running",
                ThreadLive::NeedsYou => "Needs you",
                ThreadLive::Idle => "Open thread",
            };
            let link = style::link_text(cx);
            body = body.child(
                h_flex().child(
                    crate::highlights::tipped(
                        h_flex()
                            .id(SharedString::from(format!("task-src-{}", task.id)))
                            .gap(px(5.))
                            .items_center()
                            .px(px(6.))
                            .py(px(2.))
                            .rounded(px(4.))
                            .bg(style::primary_opacity(cx, 0.04))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover))
                            .child(
                                icons::symbol("arrow.up.forward")
                                    .with_size(px(10.))
                                    .text_color(link),
                            )
                            .child(
                                div()
                                    .text_size(px(style::size::SMALL))
                                    .text_color(link)
                                    .child(format!("{title} · {state_label}")),
                            ),
                        format!("Open {title}"),
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, window, cx| {
                            this.open_thread_from_page(open_id.clone(), window, cx);
                        },
                    )),
                ),
            );
        }

        if closed {
            let reopen = task.clone();
            return body
                .child(
                    h_flex().gap(px(6.)).child(
                        crate::highlights::tipped(
                            div()
                                .id(SharedString::from(format!("task-reopen-{}", task.id)))
                                .px(px(9.))
                                .py(px(4.))
                                .rounded(px(5.))
                                .bg(style::button_fill(cx))
                                .cursor_pointer()
                                .hover(move |s| s.bg(hover))
                                .text_size(px(style::size::SMALL))
                                .font_medium()
                                .child("Reopen"),
                            "Move back to open",
                        )
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, _, cx| {
                                this.set_task_state(&reopen, State::Todo, cx);
                            },
                        )),
                    ),
                )
                .into_any_element();
        }

        let answer_input = if task.is_question() {
            let input = self.ensure_page_answer_input(task, window, cx);
            body = body.child(
                crate::highlights::tipped_as(
                    div().id(SharedString::from(format!("task-ans-{}", task.id))),
                    "Optional resolution note; press Return to resolve",
                    Role::GenericContainer,
                )
                .child(Input::new(&input).small()),
            );
            Some(input)
        } else {
            None
        };

        let actions = self.render_task_detail_actions(task, answer_input, cx);
        body.child(actions).into_any_element()
    }

    fn render_task_detail_actions(
        &self,
        task: &ProjectTask,
        resolve_input: Option<Entity<InputState>>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        let removed_color = style::removed_text(cx);
        let discussing = self.is_discussing_task(&task.id);
        let primary_bg = if task.is_question() {
            style::needs_you(cx)
        } else {
            style::accent(cx)
        };
        let primary_fg = style::text_on_fill(primary_bg);
        let resolve_task = task.clone();
        let discuss_task = task.clone();
        let discuss_pid = task.project_id.clone();
        let drop_task = task.clone();

        h_flex()
            .w_full()
            .items_center()
            .gap(px(6.))
            .child(
                crate::highlights::tipped(
                    div()
                        .id(SharedString::from(format!("task-resolve-{}", task.id)))
                        .px(px(9.))
                        .py(px(4.))
                        .rounded(px(5.))
                        .bg(primary_bg)
                        .text_color(primary_fg)
                        .cursor_pointer()
                        .text_size(px(style::size::SMALL))
                        .font_semibold()
                        .child(if task.is_question() {
                            "Resolve"
                        } else {
                            "Done"
                        }),
                    if task.is_question() {
                        "Mark this question resolved with the note above"
                    } else {
                        "Mark this task done"
                    },
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    let note = resolve_input.as_ref().map(|inp| {
                        let val = inp.read(cx).value().to_string();
                        inp.update(cx, |s, cx| s.set_value("", window, cx));
                        val
                    });
                    this.resolve_task(&resolve_task, note, cx);
                })),
            )
            .child(
                crate::highlights::tipped(
                    div()
                        .id(SharedString::from(format!("task-discuss-{}", task.id)))
                        .px(px(9.))
                        .py(px(4.))
                        .rounded(px(5.))
                        .bg(style::button_fill(cx))
                        .text_size(px(style::size::SMALL))
                        .font_medium()
                        .when(!discussing, |s| {
                            s.cursor_pointer().hover(move |s| s.bg(hover))
                        })
                        .when(discussing, |s| s.opacity(0.6))
                        .child(if discussing { "Starting…" } else { "Discuss" }),
                    format!(
                        "Start a thread to work through #{} and close it when settled",
                        task.number
                    ),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.discuss_project_task(&discuss_pid, &discuss_task, window, cx);
                })),
            )
            .child(div().flex_1())
            .child(
                crate::highlights::tipped(
                    div()
                        .id(SharedString::from(format!("task-drop-btn-{}", task.id)))
                        .px(px(7.))
                        .py(px(4.))
                        .rounded(px(5.))
                        .cursor_pointer()
                        .text_size(px(style::size::SMALL))
                        .text_color(faint)
                        .hover(move |s| s.bg(hover).text_color(removed_color))
                        .child("Drop"),
                    if task.is_question() {
                        "Drop this question without resolving it"
                    } else {
                        "Drop this task"
                    },
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.drop_task(&drop_task, cx);
                })),
            )
            .into_any_element()
    }
}

/// A task's status as a small mark: an empty ring to do, a half-filled one in
/// progress, a faint ring waiting, a filled dot needing Mike, a filled ring
/// with a tick closed.
pub(crate) fn status_icon(status: Status, cx: &App) -> AnyElement {
    let size = px(12.);
    let ring = |color: Hsla| {
        div()
            .flex_none()
            .size(size)
            .rounded_full()
            .border(px(1.5))
            .border_color(color)
    };
    match status {
        Status::NeedsYou => ring(style::needs_you(cx))
            .bg(style::needs_you(cx))
            .into_any_element(),
        Status::Doing => {
            let c = style::status_progress(cx);
            ring(c)
                .flex()
                .items_center()
                .justify_start()
                .child(div().w(px(4.5)).h(px(9.)).ml(px(0.)).rounded_l_full().bg(c))
                .into_any_element()
        }
        Status::Waiting => ring(style::faint_text(cx)).opacity(0.6).into_any_element(),
        Status::Todo => ring(style::secondary_text(cx)).into_any_element(),
        Status::Done | Status::Dropped => icons::symbol("checkmark.circle.fill")
            .with_size(px(13.))
            .text_color(if status == Status::Done {
                style::accent(cx)
            } else {
                style::faint_text(cx)
            })
            .into_any_element(),
    }
}
