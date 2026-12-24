// One local suggestion, shown above the composer for the owner's message
// and in Tasks for as long as the condition holds.
use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::style::{self, px};
use crate::thread::ThreadPane;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use threadbear_core::project_tasks::{ProjectTask, ReadyTask, State, Status};

#[derive(Clone, Copy)]
enum Action {
    Open,
    Draft,
    Done,
    Dismiss,
}

impl Threadbear {
    pub(crate) fn is_ready_task(&self, task: &ProjectTask) -> bool {
        task.ready.as_ref().is_some_and(|r| {
            r.expires_at > crate::now_ms() && !self.tasks.page.dismissing.contains(&r.id)
        }) && task.state == State::Todo
            && self.task_standing(task).status != Status::Doing
    }

    fn ready_tasks(&self) -> impl Iterator<Item = &ProjectTask> {
        self.tasks
            .by_project
            .values()
            .flatten()
            .filter(|t| self.is_ready_task(t))
    }

    pub(crate) fn has_unread_tasks(&self) -> bool {
        self.ready_tasks().any(|t| {
            t.ready
                .as_ref()
                .is_some_and(|r| !self.tasks.page.seen.contains(&r.id))
        })
    }

    pub(crate) fn render_ready_tasks(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let mut matches: Vec<_> = self
            .ready_tasks()
            .filter(|t| self.task_lens_matches(t))
            .cloned()
            .collect();
        if matches.is_empty() {
            return None;
        }
        matches.sort_by_key(|t| (t.ready.as_ref().map(|r| r.expires_at), t.number));
        let mut group = v_flex().w_full().pt(px(10.)).gap(px(6.)).child(
            div()
                .text_size(px(style::size::LABEL))
                .font_weight(FontWeight::SEMIBOLD)
                .child("Ready"),
        );
        let mut fresh = false;
        for task in &matches {
            if let Some(r) = &task.ready {
                fresh |= self.tasks.page.seen.insert(r.id.clone());
                group = group.child(self.ready_card(task, r, cx.weak_entity(), cx));
            }
        }
        if fresh {
            cx.notify();
        }
        Some(group.into_any_element())
    }

    fn ready_card(
        &self,
        task: &ProjectTask,
        hint: &ReadyTask,
        app: WeakEntity<Self>,
        cx: &App,
    ) -> AnyElement {
        let linked = task
            .thread_ids
            .iter()
            .rev()
            .find(|id| self.threads.contains_key(*id))
            .cloned();
        let n = task.number;
        let first = if linked.is_some() {
            (
                Action::Open,
                "Open thread",
                format!("Open the linked thread for task #{n}"),
            )
        } else {
            (
                Action::Draft,
                "Start draft",
                format!("Prepare a draft for task #{n}"),
            )
        };
        let mut buttons = h_flex().w_full().flex_wrap().gap(px(6.));
        for (action, label, tip) in [
            first,
            (Action::Done, "Done", format!("Mark task #{n} done")),
            (
                Action::Dismiss,
                "Dismiss",
                format!("Dismiss this suggestion for task #{n}"),
            ),
        ] {
            let handle = app.clone();
            let link = linked.clone();
            let id = task.id.clone();
            let key = hint.id.clone();
            let primary = matches!(action, Action::Open | Action::Draft);
            let hover = if primary {
                style::control_accent(cx).opacity(0.88)
            } else {
                style::hover_fill(cx)
            };
            buttons = buttons.child(
                tipped(
                    div()
                        .id(SharedString::from(format!("ready-{key}-{label}")))
                        .px(px(9.))
                        .py(px(5.))
                        .rounded(px(6.))
                        .when(primary, |s| {
                            s.bg(style::control_accent(cx))
                                .text_color(style::on_accent_text(cx))
                        })
                        .when(matches!(action, Action::Done), |s| {
                            s.bg(style::chip_fill(cx))
                        })
                        .hover(move |s| s.bg(hover))
                        .cursor_pointer()
                        .child(label),
                    tip,
                )
                .on_click(move |_: &ClickEvent, window, cx| {
                    handle
                        .update(cx, |this, cx| {
                            let Some(t) = this
                                .ready_tasks()
                                .find(|t| {
                                    t.id == id && t.ready.as_ref().is_some_and(|r| r.id == key)
                                })
                                .cloned()
                            else {
                                return;
                            };
                            match action {
                                Action::Open => {
                                    if let Some(target) = &link {
                                        this.open_thread_from_page(target.clone(), window, cx);
                                    }
                                }
                                Action::Draft => this.stage_task_thread(&t, window, cx),
                                Action::Done => this.set_task_status(&t, Status::Done, cx),
                                Action::Dismiss => {
                                    this.dismiss_ready_task(id.clone(), key.clone(), cx)
                                }
                            }
                        })
                        .ok();
                }),
            );
        }
        let id = task.id.clone();
        let title = tipped(
            div()
                .id(SharedString::from(format!("ready-title-{}", hint.id)))
                .cursor_pointer()
                .font_weight(FontWeight::SEMIBOLD)
                .child(task.title.clone()),
            format!("Open task {}", task.title),
        )
        .on_click(move |_: &ClickEvent, window, cx| {
            app.update(cx, |this, cx| this.open_workspace_task(&id, window, cx))
                .ok();
        });
        v_flex()
            .w_full()
            .flex_none()
            .gap(px(5.))
            .p(px(10.))
            .rounded(px(8.))
            .border_1()
            .border_color(style::link_text(cx).opacity(0.45))
            .bg(style::link_text(cx).opacity(0.07))
            .text_size(px(style::size::LABEL))
            .child(title)
            .child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(hint.why.clone()),
            )
            .child(buttons)
            .into_any_element()
    }

    fn dismiss_ready_task(&mut self, id: String, key: String, cx: &mut Context<Self>) {
        self.tasks.page.dismissing.insert(key.clone());
        self.notify_task_panes(cx);
        cx.notify();
        let going = crate::call_action(
            self.client.clone(),
            "tasks.update",
            json!({"taskId":id, "dismissReady":key}),
        );
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                this.tasks.page.dismissing.remove(&key);
                match result {
                    Ok(_) => {
                        if let Some(t) =
                            this.tasks.by_project.values_mut().flatten().find(|t| {
                                t.id == id && t.ready.as_ref().is_some_and(|r| r.id == key)
                            })
                        {
                            t.ready = None;
                        }
                    }
                    Err(e) => this.show_error(e.message, cx),
                }
                this.notify_task_panes(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

impl ThreadPane {
    pub(crate) fn render_task_suggestion(&self, cx: &Context<Self>) -> Option<AnyElement> {
        if self.subagent_id.is_some() {
            return None;
        }
        self.app
            .read_with(cx, |app, cx| {
                if !app.task_workspace_on() {
                    return None;
                }
                app.ready_tasks().find_map(|t| {
                    let hint = t.ready.as_ref()?;
                    (hint.inline_thread_id.as_ref() == Some(&self.summary.id))
                        .then(|| app.ready_card(t, hint, self.app.clone(), cx))
                })
            })
            .ok()
            .flatten()
    }
}
