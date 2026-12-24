//! Tasks in the Inbox, with the Tasks page on: the open tasks of the views
//! Mike turned on for it, over its threads (`threadbear_core::inbox_tasks`
//! has the rules). A row's circle marks the task done, a click opens it
//! beside the thread, and a right-click has the task's own menu. The views
//! are ticked in the Threads list's menu (section_menu.rs) or on a view's own
//! menu in Tasks. The arrow keys walk threads only, so they pass these by.
use crate::app::Threadbear;
use crate::project_tasks::status_or_filling;
use crate::sidebar::{icon, metrics::*, tipped, Palette};
use crate::style::{self, px};
use crate::tips::Tip as _;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::inbox_priority::due_day;
use threadbear_core::inbox_tasks::{inbox_tasks, shown_tasks};
use threadbear_core::project_tasks::ProjectTask;
use threadbear_core::task_capture::{due_label, today};
use threadbear_core::task_views::Clock;

impl Threadbear {
    /// The tasks in the Inbox, most pressing first. None while searching,
    /// which finds threads.
    pub(crate) fn inbox_tasks(&self, cx: &App) -> Vec<&ProjectTask> {
        let views = self.list_task_views();
        if !views.iter().any(|v| v.in_inbox()) || !self.search.read(cx).value().trim().is_empty() {
            return Vec::new();
        }
        // None with the Tasks page off.
        let Some(index) = self.thread_task_index() else {
            return Vec::new();
        };
        let now = crate::now_ms();
        let sections = self.shown_sections(cx, now);
        let threads = sections
            .iter()
            .filter(|s| s.key == "inbox")
            .flat_map(|s| s.rows.iter().map(|t| t.id.as_str()));
        // One on its way to the runner has no number yet.
        let tasks = self
            .tasks
            .by_project
            .values()
            .flatten()
            .filter(|t| !t.id.starts_with("pending:"))
            .map(|t| (t, self.task_standing(t)));
        inbox_tasks(views, tasks, &index.tasks, threads, &Clock::local(now))
    }

    /// The rows over the Inbox's threads, keyed for the row motion.
    pub(crate) fn render_inbox_tasks(
        &self,
        tasks: &[ProjectTask],
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> Vec<(String, AnyElement)> {
        let (shown, more) = shown_tasks(tasks.len(), self.sidebar.all_inbox_tasks);
        let mut rows: Vec<(String, AnyElement)> = tasks[..shown]
            .iter()
            .map(|t| (row_key(&t.id), self.render_inbox_task(t, p, cx)))
            .collect();
        let fewer = more == 0 && shown_tasks(tasks.len(), false).1 > 0;
        if more > 0 || fewer {
            let words = if fewer {
                "Show fewer tasks".to_owned()
            } else {
                format!("Show {more} more tasks")
            };
            rows.push((
                "more:inbox-tasks".to_owned(),
                self.render_more_tasks(words, p, cx),
            ));
        }
        rows
    }

    fn render_more_tasks(&self, words: String, p: &Palette, cx: &mut Context<Self>) -> AnyElement {
        let hover = p.hover;
        tipped!(
            h_flex()
                .gap(px(TEXT_GAP))
                .pl(px(LEADING))
                .pr(px(TRAILING))
                .py(px(5.))
                .rounded(px(CORNER))
                .hover(move |s| s.bg(hover)),
            "inbox-tasks-more",
            words.clone()
        )
        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
            this.sidebar.all_inbox_tasks = !this.sidebar.all_inbox_tasks;
            this.notify_threads_panel(cx);
            cx.notify();
        }))
        .child(
            h_flex()
                .w(px(TILE))
                .flex_none()
                .justify_center()
                .child(icon("ellipsis", style::size::SIDEBAR_BUTTON, p.secondary)),
        )
        .child(
            div()
                .text_size(px(style::size::SIDEBAR_META + 1.))
                .text_color(p.secondary)
                .child(words),
        )
        .into_any_element()
    }

    fn render_inbox_task(
        &self,
        task: &ProjectTask,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let status = self.task_standing(task).status;
        // Open beside the thread. The thread keeps the list's own highlight.
        let open = self.activity_panel_showing(crate::shell::TASK_DETAIL, cx)
            && self
                .tasks
                .active_drawer
                .as_ref()
                .is_some_and(|(_, id)| id == &task.id);
        let now = today();
        let due = due_day(task.due.as_deref()).map(|day| {
            let colour = if day < now {
                style::removed_text(cx)
            } else if day == now {
                style::needs_you_text(cx)
            } else {
                p.secondary
            };
            div()
                .flex_none()
                .text_color(colour)
                .child(due_label(day, now))
        });
        let place = format!("#{} \u{b7} {}", task.number, self.task_projects_label(task));
        let tick_task = task.clone();
        let tick = tipped!(
            h_flex()
                .flex_none()
                .size(px(TILE))
                .items_center()
                .justify_center()
                .cursor_pointer()
                .child(status_or_filling(task, status, cx)),
            SharedString::from(format!("inbox-task-tick-{}", task.id)),
            if task.is_question() {
                format!("Mark #{} settled", task.number)
            } else {
                format!("Mark #{} done", task.number)
            }
        )
        // Not the row's own press, which opens the task.
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            cx.stop_propagation();
            this.resolve_task(&tick_task, None, cx);
        }));
        let open_id = task.id.clone();
        let (menu_pid, menu_id) = (task.project_id.clone(), task.id.clone());
        let hover = p.hover;
        let label = format!("Open task #{} {}", task.number, task.title);
        h_flex()
            .id(SharedString::from(format!("inbox-task-{}", task.id)))
            .test_support()
            .role(Role::Button)
            .aria_label(label)
            .tip(task.title.clone())
            .items_center()
            .gap(px(TEXT_GAP))
            .py(px(row_pad()))
            .pl(px(LEADING))
            .pr(px(TRAILING))
            .rounded(px(CORNER))
            .when(open, |s| s.bg(hover))
            .hover(move |s| s.bg(hover))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    this.open_task_row_menu(&menu_pid, &menu_id, ev.position, window, cx);
                }),
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open_workspace_task(&open_id, window, cx);
            }))
            .child(tick)
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(if style::compact() { 1. } else { 3. }))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(px(style::size::SIDEBAR_TITLE))
                            .line_height(px(17.))
                            .text_color(p.fg)
                            .child(task.title.clone()),
                    )
                    .child(
                        h_flex()
                            .gap(px(6.))
                            .text_size(px(style::size::SIDEBAR_META + 1.))
                            .line_height(px(15.))
                            .text_color(p.secondary)
                            .child(div().flex_1().min_w_0().truncate().child(place))
                            .children(due),
                    ),
            )
            .into_any_element()
    }
}

/// From the circle to the words, so they line up with the threads': a
/// thread's tile keeps 4 beside it for a second project's edge.
const TEXT_GAP: f32 = 14.;

/// A row's key for the row motion, apart from the threads' ids.
fn row_key(task_id: &str) -> String {
    format!("task:{task_id}")
}
