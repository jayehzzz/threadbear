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
use std::collections::HashMap;
use threadbear_core::project_tasks::{
    decode_list, grouped, thread_live, ProjectTask, State, Status, ThreadLive,
};

#[derive(Default)]
pub(crate) struct TasksState {
    /// The runner has the experiment on (`tasks.list`'s `on`).
    pub(crate) on: bool,
    pub(crate) by_project: HashMap<String, Vec<ProjectTask>>,
    /// Each project's new-task field, made the first time its page draws.
    pub(crate) adding: HashMap<String, (Entity<InputState>, Subscription)>,
    /// Projects whose Done group is open on the page.
    pub(crate) done_open: std::collections::HashSet<String>,
    generation: u64,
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

    /// What a task's linked thread is doing, for its status.
    pub(crate) fn task_thread_live(&self, thread_id: &str) -> Option<ThreadLive> {
        self.threads.get(thread_id).map(|t| thread_live(t))
    }

    pub(crate) fn task_status(&self, task: &ProjectTask) -> Status {
        task.status(|id| self.task_thread_live(id))
    }

    /// Asks for every project's tasks. An older runner answers -32601 and a
    /// runner with the experiment off `on: false`: both leave it off, quietly.
    pub(crate) fn load_project_tasks(&mut self, cx: &mut Context<Self>) {
        if !self.connected() {
            return;
        }
        self.tasks.generation += 1;
        let generation = self.tasks.generation;
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = call(client, "tasks.list", json!({})).await;
            this.update(cx, |this, cx| {
                if this.tasks.generation != generation {
                    return;
                }
                match result {
                    Ok(value) => {
                        this.tasks.on = value["on"].as_bool() == Some(true);
                        let mut by_project: HashMap<String, Vec<ProjectTask>> = HashMap::new();
                        for t in decode_list(&value["tasks"]) {
                            by_project.entry(t.project_id.clone()).or_default().push(t);
                        }
                        this.tasks.by_project = by_project;
                    }
                    Err(_) => {
                        this.tasks.on = false;
                        this.tasks.by_project.clear();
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
        let mut list = decode_list(&params["tasks"]);
        // Keep ones made here that the runner hasn't answered for yet.
        if let Some(old) = self.tasks.by_project.get(project_id) {
            list.extend(old.iter().filter(|t| t.id.starts_with("pending:")).cloned());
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
        self.replace_task(after);
        cx.notify();
        let going = call_action(
            self.client.clone(),
            "tasks.update",
            json!({ "taskId": task.id, "state": state.wire(), "rev": task.rev }),
        );
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                match result {
                    Ok(value) => {
                        if let Ok(task) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            this.replace_task(task);
                        }
                    }
                    Err(error) => {
                        this.replace_task(before);
                        this.show_error(error.message, cx);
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
                            this.replace_task(task);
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
            .child(div().pb(px(6.)).child(Input::new(&input).small()));
        let groups = grouped(&tasks, |id| self.task_thread_live(id));
        let done_open = self.tasks.done_open.contains(project_id);
        for (status, rows) in groups {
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
            for row in rows {
                section = section.child(self.render_task_row(row.task, row.depth, row.status, cx));
            }
        }
        section.into_any_element()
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
        &self,
        task: &ProjectTask,
        depth: usize,
        status: Status,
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
            let next = if tick_task.state.closed() {
                State::Todo
            } else {
                State::Done
            };
            this.set_task_state(&tick_task, next, cx);
        }));
        let thread = task.thread_ids.iter().rev().find_map(|id| {
            self.threads
                .get(id)
                .map(|t| (t.id.clone(), t.title.clone()))
        });
        let owner = task.owner.as_ref().map(|o| o.label().to_owned());
        let tip = task
            .answer
            .clone()
            .or_else(|| task.details.clone())
            .or_else(|| thread.as_ref().map(|(_, title)| format!("Open {title}")))
            .unwrap_or_else(|| task.title.clone());
        let open_thread = thread.as_ref().map(|(id, _)| id.clone());
        crate::highlights::tipped(
            h_flex()
                .id(SharedString::from(format!("task-row-{}", task.id)))
                .w_full()
                .gap(px(8.))
                .items_center()
                .pl(px(6. + 18. * depth as f32))
                .pr(px(6.))
                .py(px(5.))
                .rounded(px(5.))
                .hover(move |s| s.bg(hover))
                .when(open_thread.is_some(), |s| s.cursor_pointer())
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
                .when_some(thread.map(|(_, t)| t), |s, title| {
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
                }),
            tip,
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            if let Some(id) = open_thread.clone() {
                this.open_thread_from_page(id, window, cx);
            }
        }))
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
