//! One history per task, shared with the compact changes above each reply.
//! The activity is read separately so receiving the task list never loads a
//! project's comments or rewrites a thread's original transcript.
use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::project_tasks::TaskMenuAction;
use crate::sidebar::{MenuAction, MenuRow};
use crate::style::{self, px};
use crate::{call, call_action};
use gpui_kit::component::input::{InputEvent, Textarea, TextareaState};
use gpui_kit::component::{h_flex, v_flex, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use threadbear_core::chrono::{DateTime, Local};
use threadbear_core::project_tasks::{ProjectTask, Status};
use threadbear_core::task_activity::{actor, phrases, turns, Entry, Tone, Turn};

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Change {
    pub(crate) id: String,
    pub(crate) task_id: String,
    pub(crate) kind: String,
    pub(crate) body: String,
    pub(crate) by: String,
    pub(crate) created_at: String,
    pub(crate) thread_id: Option<String>,
    #[serde(default)]
    pub(crate) provider: Option<String>,
    #[serde(default)]
    pub(crate) model: Option<String>,
}

impl Entry for Change {
    fn kind(&self) -> &str {
        &self.kind
    }
    fn by(&self) -> &str {
        &self.by
    }
    fn created_at(&self) -> &str {
        &self.created_at
    }
    fn thread_id(&self) -> Option<&str> {
        self.thread_id.as_deref()
    }
}

#[derive(Default, Deserialize)]
pub(crate) struct Page {
    pub(crate) items: Vec<Change>,
    pub(crate) before: Option<String>,
}

#[derive(Debug, PartialEq)]
enum ActivityIcon {
    State(Status),
    Symbol(&'static str),
}

fn get_activity_icon(kind: &str, body: &str) -> ActivityIcon {
    match kind {
        "created" => ActivityIcon::Symbol("plus"),
        "comment" => ActivityIcon::Symbol("bubble.left"),
        "updated" => find_changed_status(body)
            .map(ActivityIcon::State)
            .unwrap_or_else(|| ActivityIcon::Symbol(change_symbol(body))),
        _ => ActivityIcon::Symbol("pencil"),
    }
}

// What a change that isn't a status move touched first.
fn change_symbol(body: &str) -> &'static str {
    let first = body.split(" · ").next().unwrap_or_default();
    match first.split_once(' ').map_or(first, |(word, _)| word) {
        "priority" => "flag",
        "due" => "calendar",
        "Linked" | "Unlinked" => "link",
        "Changed" if first == "Changed tags" => "tag",
        _ => "pencil",
    }
}

// The runner puts a status transition first, before any other edits.
// Match both ends so an owner or title can't look like a transition.
fn find_changed_status(body: &str) -> Option<Status> {
    let (from, to) = body.split(" · ").next()?.split_once(" → ")?;
    let states = [
        Status::Todo,
        Status::Doing,
        Status::Waiting,
        Status::Done,
        Status::Dropped,
    ];
    states.iter().find(|s| s.heading() == from)?;
    states.into_iter().find(|s| s.heading() == to)
}

impl Page {
    pub(crate) fn prepend(&mut self, mut older: Self) {
        let ids: HashSet<_> = self.items.iter().map(|i| &i.id).collect();
        older.items.retain(|i| !ids.contains(&i.id));
        older.items.append(&mut self.items);
        *self = older;
    }
}

pub(crate) async fn load_activity(
    client: std::sync::Arc<crate::Client>,
    params: Value,
) -> Result<Page, String> {
    call(client, "tasks.activity", params)
        .await
        .map_err(|e| e.message)
        .and_then(|v| serde_json::from_value(v).map_err(|e| e.to_string()))
}

#[derive(Default)]
pub(crate) struct TaskActivityState {
    task_id: String,
    rev: u64,
    request: u64,
    loading: bool,
    fetching_earlier_activity: bool,
    error: Option<String>,
    page: Page,
    drafts: HashMap<String, (Entity<TextareaState>, Subscription)>,
    sending: HashSet<String>,
}

impl TaskActivityState {
    // Opening the drawer also refreshes comments posted elsewhere, even if
    // the task itself hasn't changed. Drafts belong to their tasks.
    pub(crate) fn reset_timeline(&mut self) {
        self.request += 1;
        self.task_id.clear();
        self.page = Page::default();
        self.error = None;
    }
}

// When the menu is a single task with its subtasks, count the open
// subtasks. The parent is still a destination in the menu.
fn open_task_label(tasks: &[&ProjectTask]) -> String {
    let children = tasks
        .iter()
        .filter_map(|task| task.parent_id.as_deref())
        .collect::<Vec<_>>();
    let subtasks = children.first().is_some_and(|first| {
        tasks.iter().all(|task| {
            task.parent_id
                .as_ref()
                .is_some_and(|id| id.as_str() == *first)
                || task.id == *first
        })
    });
    let (count, noun) = if subtasks {
        (children.len(), "subtask")
    } else {
        (tasks.len(), "task")
    };
    format!("{count} open {noun}{}", if count == 1 { "" } else { "s" })
}

impl Threadbear {
    pub(crate) fn notify_task_panes(&self, cx: &mut Context<Self>) {
        for pane in self.pane.iter().chain(self.thread_panels.panes()) {
            pane.update(cx, |_, cx| cx.notify());
        }
    }

    pub(crate) fn render_thread_tasks(
        &self,
        id: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.task_workspace_on() {
            return None;
        }
        let mut linked: Vec<_> = self
            .tasks
            .by_project
            .values()
            .flatten()
            .filter(|t| !t.state.closed() && t.thread_ids.iter().any(|key| key == id))
            .collect();
        if linked.is_empty() {
            return None;
        }
        linked.sort_by_key(|t| {
            (
                &t.project_id,
                t.parent_id.as_ref().unwrap_or(&t.id),
                t.parent_id.is_some(),
                t.number,
            )
        });
        let label = open_task_label(&linked);
        let mut rows = vec![MenuRow::heading("Open in this thread")];
        for task in linked {
            let indent = if task.parent_id.is_some() { "    " } else { "" };
            let status = self.task_status(task);
            rows.push(
                MenuRow::item(
                    format!("{indent}#{}  {}", task.number, task.title),
                    "circle",
                    MenuAction::ProjectTask(TaskMenuAction::OpenTask(task.id.clone())),
                )
                .with_detail(status.heading()),
            );
        }
        let hover = style::hover_fill(cx);
        Some(
            tipped(
                h_flex()
                    .id("thread-open-tasks")
                    .flex_none()
                    .gap(px(4.))
                    .px(px(7.))
                    .py(px(2.))
                    .rounded(px(5.))
                    .text_size(px(style::size::SMALL))
                    .text_color(style::tick_green(cx))
                    .bg(style::chip_fill(cx))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .child(format!("{label}  ⌄"))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation()),
                "Show open tasks in this thread",
            )
            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                let at = ev.position();
                this.open_menu(
                    None,
                    rows.clone(),
                    point(at.x, at.y + px(12.)),
                    false,
                    window,
                    cx,
                );
            }))
            .into_any_element(),
        )
    }

    fn load_task_activity(&mut self, older: bool, cx: &mut Context<Self>) {
        let state = &mut self.tasks.activity;
        let mut params = json!({"taskId":state.task_id});
        if older {
            params["before"] = json!(state.page.before);
        }
        state.loading = true;
        state.fetching_earlier_activity = older;
        state.error = None;
        state.request += 1;
        let request = state.request;
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let result = load_activity(client, params).await;
            this.update(cx, |this, cx| {
                let state = &mut this.tasks.activity;
                if request != state.request {
                    return;
                }
                state.loading = false;
                match result {
                    Ok(page) if older => state.page.prepend(page),
                    Ok(page) => state.page = page,
                    Err(message) => state.error = Some(message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn post_task_comment(&mut self, id: &str, cx: &mut Context<Self>) {
        let state = &mut self.tasks.activity;
        let Some((input, _)) = state.drafts.get(id) else {
            return;
        };
        let text = input.read(cx).value().to_string();
        if text.trim().is_empty() || !state.sending.insert(id.to_owned()) {
            return;
        }
        let id = id.to_owned();
        let action = call_action(
            self.client.clone(),
            "tasks.update",
            json!({"taskId":id,"comment":text.trim()}),
        );
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = action.await;
            this.update(cx, |this, cx| {
                let state = &mut this.tasks.activity;
                state.sending.remove(&id);
                if let Err(error) = result {
                    this.show_error(error.message, cx);
                } else {
                    if state
                        .drafts
                        .get(&id)
                        .is_some_and(|(input, _)| input.read(cx).value().as_str() == text)
                    {
                        state.drafts.remove(&id);
                    }
                    if state.task_id == id {
                        this.load_task_activity(false, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn render_task_activity(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.task_workspace_on() || task.id.starts_with("pending:") {
            return None;
        }
        let state = &mut self.tasks.activity;
        if state.task_id != task.id || state.rev != task.rev {
            if state.task_id != task.id {
                state.page = Page::default();
                state.task_id.clone_from(&task.id);
                state
                    .drafts
                    .retain(|_, (input, _)| !input.read(cx).value().is_empty());
            }
            state.rev = task.rev;
            self.load_task_activity(false, cx);
        }
        let state = &self.tasks.activity;
        let mut col = v_flex()
            .gap(px(10.))
            .w_full()
            .border_t_1()
            .border_color(style::hairline(cx))
            .pt(px(12.))
            .text_size(px(style::size::SMALL))
            .child(
                div()
                    .font_semibold()
                    .text_color(style::secondary_text(cx))
                    .child("Activity"),
            );
        if state.loading {
            col = col.child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child("Loading activity…"),
            );
        } else if state.error.is_some() || state.page.before.is_some() {
            let label = if state.error.is_some() {
                "Retry loading activity"
            } else {
                "Show earlier activity"
            };
            let older = state.error.is_none() || state.fetching_earlier_activity;
            col = col
                .children(state.error.clone().map(|error| div().child(error)))
                .child(
                    tipped(
                        div()
                            .id("task-older")
                            .cursor_pointer()
                            .text_color(style::link_text(cx))
                            .child(label),
                        label,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.load_task_activity(older, cx);
                        cx.notify();
                    })),
                );
        }
        let now_ms = crate::now_ms();
        let turns = turns(&state.page.items);
        let mut rail = v_flex().w_full();
        for (i, turn) in turns.iter().enumerate() {
            rail = rail.child(self.render_activity_turn(turn, i + 1 == turns.len(), now_ms, cx));
        }
        col = col.child(rail);
        if state.page.items.is_empty() && !state.loading && state.error.is_none() {
            col = col.child(
                div()
                    .text_color(style::faint_text(cx))
                    .child("No activity yet"),
            );
        }
        Some(
            col.child(self.render_comment_box(task, window, cx))
                .into_any_element(),
        )
    }

    fn render_activity_source(
        &self,
        item: &Change,
        label: &'static str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let id = item.thread_id.clone()?;
        let when = item.created_at.clone();
        Some(
            tipped(
                div()
                    .id(SharedString::from(format!("task-source-{}", item.id)))
                    .flex_none()
                    .cursor_pointer()
                    .text_color(style::link_text(cx))
                    .child(label),
                "View the source thread",
            )
            .on_click(cx.listener(move |this, _, window, cx| {
                if let Some((pid, _)) = this.tasks.active_drawer.clone() {
                    this.select_project_task(&pid, None, cx);
                }
                this.open_thread_link(&id, window, cx);
                if let Some(pane) = this.pane_for(&id, cx) {
                    pane.update(cx, |p, cx| p.reveal_task_change(&when, window, cx));
                }
            }))
            .into_any_element(),
        )
    }

    /// One entry on the timeline rail: its mark on the rail, a sentence
    /// saying who did what, and the comment written with it underneath.
    fn render_activity_turn(
        &self,
        turn: &Turn<'_, Change>,
        last: bool,
        now_ms: i64,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(head) = turn.change.or(turn.comment) else {
            return div().into_any_element();
        };
        let who = actor(&head.by, head.provider.as_deref(), head.model.as_deref());
        let when = DateTime::parse_from_rfc3339(&head.created_at)
            .ok()
            .map(|at| {
                let ms = at.timestamp_millis();
                crate::highlights::tipped_as(
                    div()
                        .id(SharedString::from(format!("task-time-{}", head.id)))
                        .flex_none()
                        .text_color(style::quiet_text(cx))
                        .child(threadbear_core::highlights::run_ago(ms, now_ms)),
                    threadbear_core::schedules::full_time(ms, &Local),
                    Role::GenericContainer,
                )
            });
        // An agent's comment is marked by its model's logo; a change on its
        // own by what it changed.
        let mark = match (turn.comment, head.provider.as_deref()) {
            (Some(_), Some(provider)) if head.by == "agent" => {
                crate::icons::provider_mark(provider)
                    .with_size(px(12.))
                    .text_color(style::label_text(cx))
                    .into_any_element()
            }
            _ => match turn.change.map(|c| get_activity_icon(&c.kind, &c.body)) {
                Some(ActivityIcon::State(status)) => crate::project_tasks::status_icon(status, cx),
                Some(ActivityIcon::Symbol(name)) => crate::icons::symbol(name)
                    .with_size(px(11.))
                    .text_color(style::secondary_text(cx))
                    .into_any_element(),
                None => crate::icons::symbol("bubble.left")
                    .with_size(px(11.))
                    .text_color(style::secondary_text(cx))
                    .into_any_element(),
            },
        };
        let rail = v_flex()
            .flex_none()
            .w(px(21.))
            .items_center()
            .child(
                div()
                    .flex_none()
                    .size(px(21.))
                    .rounded_full()
                    .border_1()
                    .border_color(style::hairline(cx))
                    .bg(style::chip_fill(cx))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(mark),
            )
            .when(!last, |s| {
                s.child(div().flex_1().w(px(1.)).bg(style::hairline(cx)))
            });
        let mut words = h_flex()
            .flex_1()
            .min_w_0()
            .flex_wrap()
            .gap_x(px(5.))
            .gap_y(px(2.))
            .text_color(style::secondary_text(cx))
            .child(
                div()
                    .font_semibold()
                    .text_color(style::label_text(cx))
                    .child(who),
            );
        let said = turn.change.map(|c| phrases(&c.body)).unwrap_or_default();
        for (i, phrase) in said.iter().enumerate() {
            if i > 0 {
                words = words.child(div().text_color(style::faint_text(cx)).child("·"));
            }
            words = words.child(phrase.verb.clone());
            if let Some((value, tone)) = &phrase.value {
                let colour = match tone {
                    Tone::Status(status) => crate::project_tasks::status_color(*status, cx),
                    Tone::Priority(p) => crate::project_tasks::priority_color(*p, cx),
                    Tone::Date => style::status_progress(cx),
                    Tone::Plain => style::label_text(cx),
                };
                words = words.child(
                    div()
                        .px(px(6.))
                        .rounded(px(5.))
                        .bg(colour.opacity(0.14))
                        .text_color(colour)
                        .child(value.clone()),
                );
            }
            if let Some(rest) = &phrase.rest {
                words = words.child(div().text_color(style::faint_text(cx)).child(rest.clone()));
            }
        }
        if turn.comment.is_some() {
            words = words.child(if said.is_empty() {
                "commented"
            } else {
                "and commented"
            });
        }
        let source = turn
            .change
            .filter(|_| turn.comment.is_none())
            .and_then(|c| self.render_activity_source(c, "↗", cx));
        let header = h_flex()
            .items_start()
            .gap(px(6.))
            .w_full()
            .child(words)
            .children(source)
            .children(when);
        let comment = turn.comment.map(|c| {
            v_flex()
                .mt(px(6.))
                .gap(px(6.))
                .p(px(10.))
                .rounded(px(10.))
                .bg(style::hover_fill(cx))
                .text_color(style::label_text(cx))
                .child(c.body.clone())
                .children(self.render_activity_source(c, "View message ↗", cx))
        });
        h_flex()
            .items_stretch()
            .gap(px(9.))
            .w_full()
            .child(rail)
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .pt(px(1.))
                    .when(!last, |s| s.pb(px(14.)))
                    .child(header)
                    .children(comment),
            )
            .into_any_element()
    }

    fn render_comment_box(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let state = &mut self.tasks.activity;
        let id = task.id.clone();
        let (input, _) = state.drafts.entry(id.clone()).or_insert_with(|| {
            let input = cx.new(|cx| {
                TextareaState::new(window, cx)
                    .auto_grow(2, 6)
                    .placeholder("Add a comment…")
                    .submit_on_enter(true)
            });
            // Return posts, as in the message box; Shift-Return is a new line.
            let task = id.clone();
            let sub = cx.subscribe(&input, move |this, _, ev: &InputEvent, cx| {
                if let InputEvent::PressEnter { shift: false, .. } = ev {
                    this.post_task_comment(&task, cx);
                }
                cx.notify();
            });
            (input, sub)
        });
        let sending = state.sending.contains(&id);
        let enabled = !sending && !input.read(cx).value().trim().is_empty();
        let post = tipped(
            div()
                .id("task-post")
                .flex_none()
                .px(px(9.))
                .py(px(4.))
                .rounded(px(5.))
                .bg(style::chip_fill(cx))
                .when(enabled, |s| {
                    s.cursor_pointer().text_color(style::link_text(cx))
                })
                .when(!enabled, |s| s.text_color(style::faint_text(cx)))
                .child(if sending { "Posting…" } else { "Comment" }),
            "Post a task comment",
        )
        .on_click(cx.listener(move |this, _, _, cx| {
            if enabled {
                this.post_task_comment(&id, cx);
            }
        }));
        v_flex()
            .w_full()
            .gap(px(6.))
            .p(px(10.))
            .rounded(px(7.))
            .border_1()
            .border_color(style::card_border(cx))
            .child(
                crate::highlights::tipped_as(
                    div().id("task-comment-input").w_full(),
                    "Write a task comment",
                    Role::GenericContainer,
                )
                .child(
                    crate::composer::bare_textarea(Textarea::new(input))
                        .text_size(px(style::size::DETAIL))
                        .line_height(px(18.)),
                ),
            )
            .child(
                h_flex()
                    .gap(px(6.))
                    .w_full()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_color(style::secondary_text(cx))
                            .child("Won’t start or wake a thread"),
                    )
                    .child(post),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::{get_activity_icon, open_task_label, ActivityIcon, Change, Page, Status};
    use serde_json::json;
    use threadbear_core::project_tasks::ProjectTask;

    #[test]
    fn activity_icons_follow_the_event_even_after_the_task_changes_again() {
        use ActivityIcon::{State, Symbol};
        for (kind, body, icon) in [
            ("created", "Created a task", Symbol("plus")),
            ("comment", "Waiting → Done", Symbol("bubble.left")),
            (
                "updated",
                "Changed description · Changed links",
                Symbol("pencil"),
            ),
            (
                "updated",
                "Waiting → Done · Changed description",
                State(Status::Done),
            ),
            ("updated", "Done → In progress", State(Status::Doing)),
            ("updated", "In progress → Waiting", State(Status::Waiting)),
            ("updated", "Dropped → To do", State(Status::Todo)),
            ("updated", "To do → Dropped", State(Status::Dropped)),
            ("updated", "Owner Pat → Done", Symbol("pencil")),
            ("updated", "To do → Unknown", Symbol("pencil")),
            (
                "updated",
                "Linked thread · priority medium → high",
                Symbol("link"),
            ),
            ("updated", "priority medium → high", Symbol("flag")),
            ("updated", "due 2026-12-14 → 2026-12-21", Symbol("calendar")),
            ("updated", "Changed tags", Symbol("tag")),
        ] {
            assert_eq!(get_activity_icon(kind, body), icon, "{kind}: {body}");
        }
    }

    #[test]
    fn the_badge_counts_a_parent_and_children_by_open_subtasks() {
        let load = |id: &str, parent: Option<&str>| {
            serde_json::from_value::<ProjectTask>(json!({
                "id":id,"projectId":"p","title":"Task","number":1,"state":"todo","parentId":parent
            }))
            .unwrap()
        };
        let (root, a, b, c) = (
            load("r", None),
            load("a", Some("r")),
            load("b", Some("r")),
            load("c", None),
        );
        assert_eq!(open_task_label(&[&root]), "1 open task");
        assert_eq!(open_task_label(&[&root, &a, &b]), "2 open subtasks");
        assert_eq!(open_task_label(&[&root, &a]), "1 open subtask");
        assert_eq!(open_task_label(&[&root, &c]), "2 open tasks");
    }

    #[test]
    fn duplicate_page_boundary_does_not_repeat_a_comment() {
        let entry = json!({"id":"a","taskId":"t","kind":"comment","body":"A","by":"you","createdAt":"2026-01-03T00:00:00Z"});
        let mut feed: Page = serde_json::from_value(json!({"items":[entry],"before":"b"})).unwrap();
        feed.prepend(serde_json::from_value(json!({"items":[entry]})).unwrap());
        assert_eq!(feed.items.len(), 1);
        assert!(feed.before.is_none());
    }
}
