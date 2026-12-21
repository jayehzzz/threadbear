//! The Inbox's Priority first order and each row's task pill, with the
//! Tasks page on (threadbear_core::inbox_priority has the rules): the
//! thread→task index the sidebar sorts and draws from, the compact pill on a
//! row's second line, and the row menu's Priority and Track as Task… lines.
use crate::app::Threadbear;
use crate::sidebar::{MenuAction, MenuRow};
use crate::style::{self, px};
use crate::tips::Tip as _;
use gpui_kit::component::h_flex;
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use threadbear_core::inbox::ThreadSummary;
pub(crate) use threadbear_core::inbox_priority::next_midnight_ms;
use threadbear_core::inbox_priority::{fingerprint, pill_label, thread_tasks, tiers, ThreadTask};
use threadbear_core::project_tasks::{Priority, ProjectTask};
use threadbear_core::task_capture::{due_label, today, NaiveDate};
use threadbear_core::task_mentions::short_title;

/// What the index was built from: the tasks' fingerprint and the day.
pub(crate) type IndexKey = (u64, NaiveDate);

/// The index and its tiers, kept until a task or the day changes.
#[derive(Clone)]
pub(crate) struct ThreadIndex {
    pub(crate) key: IndexKey,
    pub(crate) tasks: Rc<HashMap<String, ThreadTask>>,
    pub(crate) tiers: Rc<HashMap<String, u8>>,
}

#[derive(Default)]
pub(crate) struct ThreadIndexCache(RefCell<Option<ThreadIndex>>);

impl Threadbear {
    /// Each thread's most pressing open task, or None with the Tasks page
    /// off. Hashing the tasks each frame is far cheaper than building the
    /// index, which happens only when that or the day changes.
    pub(crate) fn thread_task_index(&self) -> Option<ThreadIndex> {
        if !self.task_workspace_on() {
            return None;
        }
        let key = (
            fingerprint(self.tasks.by_project.values().flatten()),
            today(),
        );
        let cache = &self.tasks.thread_index.0;
        if let Some(index) = cache.borrow().as_ref().filter(|i| i.key == key) {
            return Some(index.clone());
        }
        let tasks = thread_tasks(self.tasks.by_project.values().flatten(), key.1);
        let index = ThreadIndex {
            key,
            tiers: Rc::new(tiers(&tasks)),
            tasks: Rc::new(tasks),
        };
        *cache.borrow_mut() = Some(index.clone());
        Some(index)
    }

    /// The pill at the start of a row's second line: the priority, the
    /// task's number and its due date. Only for a task with a priority or
    /// a due date; a click opens the task.
    pub(crate) fn render_row_task_pill(&self, thread_id: &str, cx: &App) -> Option<AnyElement> {
        let index = self.thread_task_index()?;
        let task = index.tasks.get(thread_id)?.clone();
        if !task.shows() {
            return None;
        }
        Some(row_pill(thread_id, &task, cx))
    }

    /// The open tasks on this Mac linked to a thread, lowest number first.
    fn open_tasks_of(&self, thread_id: &str) -> Vec<&ProjectTask> {
        let mut tasks: Vec<&ProjectTask> = self
            .tasks
            .by_project
            .values()
            .flatten()
            .filter(|t| !t.state.closed() && t.thread_ids.iter().any(|id| id == thread_id))
            .collect();
        tasks.sort_by_key(|t| t.number);
        tasks
    }

    /// The row menu's task line: Priority ▸ for a thread with open tasks
    /// (a heading per task when there are several), else Track as Task…,
    /// which opens New task linked to it. Nothing for another runner's
    /// thread, whose tasks aren't this Mac's.
    pub(crate) fn thread_task_menu_row(&self, t: &ThreadSummary) -> Option<MenuRow> {
        if !self.task_workspace_on() || t.is_remote() || t.is_archived() {
            return None;
        }
        let tasks = self.open_tasks_of(&t.id);
        match tasks.as_slice() {
            [] => Some(MenuRow::item(
                "Track as Task…",
                "checklist",
                MenuAction::TrackAsTask,
            )),
            [task] => Some(MenuRow::submenu(
                "Priority",
                "flag",
                crate::task_row_menu::priority_rows(task),
            )),
            tasks => {
                let mut rows = Vec::new();
                for (i, task) in tasks.iter().enumerate() {
                    if i > 0 {
                        rows.push(MenuRow::separator());
                    }
                    rows.push(MenuRow::heading(format!(
                        "#{} {}",
                        task.number,
                        short_title(&task.title)
                    )));
                    rows.extend(crate::task_row_menu::priority_rows(task));
                }
                Some(MenuRow::submenu("Priority", "flag", rows))
            }
        }
    }

    /// Track as Task…: New task with the thread's title and projects,
    /// linked to the thread once saved.
    pub(crate) fn track_thread_as_task(
        &mut self,
        thread_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(thread) = self.threads.get(thread_id).filter(|t| !t.is_remote()) else {
            return;
        };
        let title = thread.title.clone();
        let projects: Vec<String> = thread
            .projects
            .iter()
            .flatten()
            .map(|p| p.id.clone())
            .collect();
        self.show_task_capture_for_thread(&title, projects, thread_id.to_owned(), window, cx);
    }
}

fn row_pill(thread_id: &str, task: &ThreadTask, cx: &App) -> AnyElement {
    let now = today();
    let label = pill_label(task, now);
    let hover = style::hover_fill(cx);
    let id = task.task_id.clone();
    let due = task.due.map(|day| {
        let colour = if day < now {
            style::removed_text(cx)
        } else if day == now {
            style::needs_you_text(cx)
        } else {
            style::secondary_text(cx)
        };
        div().text_color(colour).child(due_label(day, now))
    });
    let el = h_flex()
        .id(SharedString::from(format!("row-task-{thread_id}")))
        .flex_none()
        .h(px(15.))
        .px(px(4.))
        .gap(px(3.))
        .rounded(px(4.))
        .bg(style::chip_fill(cx))
        .text_size(px(style::size::SIDEBAR_META))
        .line_height(px(15.))
        .text_color(style::label_text(cx))
        .whitespace_nowrap()
        .hover(move |s| s.bg(hover))
        .cursor_pointer()
        .children(task.priority.map(|p| priority_mark(p, cx)))
        .child(div().child(format!("#{}", task.number)))
        .children(due)
        // Not the row's own press, which opens the thread.
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
    crate::a11y::A11yRole::a11y_role(el.test_support(), Role::Button)
        .aria_label(format!("Open {label}"))
        .tip(label)
        .on_click(move |_, window, cx| {
            cx.stop_propagation();
            let Some(app) = cx
                .try_global::<crate::open_gate::GateNotices>()
                .and_then(|n| n.0.upgrade())
            else {
                return;
            };
            let id = id.clone();
            window.defer(cx, move |window, cx| {
                app.update(cx, |app, cx| app.open_workspace_task(&id, window, cx));
            });
        })
        .into_any_element()
}

/// The Tasks list's priority marks, sized for the row's 15 pt line: a red
/// ! for urgent, else one to three bars.
fn priority_mark(priority: Priority, cx: &App) -> AnyElement {
    match priority {
        Priority::Urgent => {
            let fill = style::removed_text(cx);
            div()
                .flex_none()
                .size(px(11.))
                .rounded(px(2.))
                .bg(fill)
                .text_color(style::text_on_fill(fill))
                .text_center()
                .text_size(px(9.))
                .line_height(px(11.))
                .font_weight(FontWeight::BOLD)
                .child("!")
                .into_any_element()
        }
        _ => {
            let bars = match priority {
                Priority::High => 3,
                Priority::Low => 1,
                _ => 2,
            };
            h_flex()
                .flex_none()
                .h(px(9.))
                .items_end()
                .gap(px(1.))
                .children((0..3).map(|i| {
                    div()
                        .w(px(2.))
                        .h(px(3. + 3. * i as f32))
                        .rounded(px(1.))
                        .bg(style::primary_opacity(
                            cx,
                            if i < bars { 0.82 } else { 0.2 },
                        ))
                }))
                .into_any_element()
        }
    }
}
