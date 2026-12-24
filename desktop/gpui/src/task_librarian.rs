//! Ask librarian in the task panel: a button beside Mark complete that
//! opens a small box under the bar, to ask something about the task or say
//! what to change (Mike, 23 Dec 2026: a question like "isn't this a
//! duplicate?" isn't worth a thread). What was said and what can be pressed
//! is `threadbear_core::task_librarian`'s; this draws it and does the
//! sending. The box goes with its ✕, Esc, its button again, or by itself
//! once nothing has happened in it for a minute (`closes_itself`).
use crate::app::Threadbear;
use crate::call_action;
use crate::chips::{row_words, RowPiece};
use crate::highlights::{tipped, tipped_as};
use crate::icons;
use crate::style::{self, px};
use crate::task_pills::Pill;
use crate::task_work_card::{progress, text_button};
use gpui_kit::component::input::{InputEvent, Textarea, TextareaState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use threadbear_core::project_tasks::ProjectTask;
use threadbear_core::task_librarian::{
    closes_itself, list_answer_pieces, Piece, Reply, Step, Talk, Turn,
};

/// How often the open box looks whether it's done with.
const LOOKS: Duration = Duration::from_secs(5);

/// The open box, on one task.
pub(crate) struct LibrarianBox {
    task_id: String,
    /// Which opening this is, so an answer to one since closed isn't drawn
    /// in the next.
    key: u64,
    talk: Talk,
    input: Entity<TextareaState>,
    scroll: ScrollHandle,
    over: bool,
    /// When something last happened in it.
    touched: Instant,
    _sub: Subscription,
    _closing: Task<()>,
}

/// `tasks.librarian`: at most one box, whichever task's panel shows.
#[derive(Default)]
pub(crate) struct LibrarianState {
    open: Option<LibrarianBox>,
    next_key: u64,
}

impl LibrarianState {
    pub(crate) fn is_open_on(&self, task_id: &str) -> bool {
        self.open.as_ref().is_some_and(|b| b.task_id == task_id)
    }

    /// The newest answer as it was sent, or why there wasn't one.
    #[cfg(feature = "automation")]
    pub(crate) fn last_said(&self) -> Option<String> {
        let turn = self.open.as_ref()?.talk.turns.last()?;
        Some(turn.problem.clone().unwrap_or_else(|| turn.said.clone()))
    }

    fn find_box(&mut self, key: u64) -> Option<&mut LibrarianBox> {
        self.open.as_mut().filter(|b| b.key == key)
    }
}

impl Threadbear {
    /// The button: opens the box on this task with its cursor in it, or
    /// closes the one there.
    fn toggle_librarian_box(&mut self, task_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.tasks.librarian.is_open_on(task_id) {
            self.close_librarian_box(cx);
            return;
        }
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(1, 5)
                .placeholder("Ask, or say what to change")
                .submit_on_enter(true)
        });
        let sub = cx.subscribe_in(&input, window, |this, _, ev: &InputEvent, window, cx| {
            if let Some(open) = this.tasks.librarian.open.as_mut() {
                open.touched = Instant::now();
            }
            if let InputEvent::PressEnter { shift: false, .. } = ev {
                this.ask_librarian(window, cx);
            }
            cx.notify();
        });
        self.tasks.librarian.next_key += 1;
        let key = self.tasks.librarian.next_key;
        let closing = cx.spawn_in(window, async move |this, cx| loop {
            cx.background_executor().timer(LOOKS).await;
            let open = this.update_in(cx, |this, window, cx| {
                this.close_quiet_librarian_box(key, window, cx)
            });
            if !matches!(open, Ok(true)) {
                return;
            }
        });
        input.update(cx, |s, cx| s.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.tasks.librarian.open = Some(LibrarianBox {
            task_id: task_id.to_owned(),
            key,
            talk: Talk::default(),
            input,
            scroll: ScrollHandle::new(),
            over: false,
            touched: Instant::now(),
            _sub: sub,
            _closing: closing,
        });
        // The model gets started while the question's typed. An answer that
        // doesn't come only makes the question slower.
        let warm = call_action(self.client.clone(), "tasks.askWarm", json!({}));
        cx.background_spawn(async move {
            let _ = warm.await;
        })
        .detach();
        cx.notify();
    }

    /// The cursor back in the box once a button there has been pressed, so
    /// the next thing typed is the next question.
    fn focus_librarian_box(&self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(open) = &self.tasks.librarian.open {
            open.input.update(cx, |s, cx| s.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
        }
    }

    fn close_librarian_box(&mut self, cx: &mut Context<Self>) {
        if self.tasks.librarian.open.take().is_some() {
            cx.notify();
        }
    }

    /// Closes the box if it's done with. False once it's gone.
    fn close_quiet_librarian_box(
        &mut self,
        key: u64,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let in_front = window.is_window_active() || crate::thread::input_is_scripted();
        let Some(open) = self.tasks.librarian.find_box(key) else {
            return false;
        };
        // Away from it isn't quiet: the minute starts again on coming back.
        if !in_front {
            open.touched = Instant::now();
        }
        let typed = !open.input.read(cx).value().trim().is_empty();
        let quiet = open.touched.elapsed();
        if closes_itself(&open.talk, typed, open.over, in_front, quiet) {
            self.close_librarian_box(cx);
            return false;
        }
        true
    }

    /// For the specs: the minute has passed.
    #[cfg(feature = "automation")]
    pub(crate) fn pass_librarian_quiet_time(&mut self, window: &Window, cx: &mut Context<Self>) {
        let Some(open) = self.tasks.librarian.open.as_mut() else {
            return;
        };
        if let Some(then) = open
            .touched
            .checked_sub(threadbear_core::task_librarian::QUIET)
        {
            open.touched = then;
        }
        let key = open.key;
        self.close_quiet_librarian_box(key, window, cx);
    }

    fn ask_librarian(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = self.tasks.librarian.open.as_mut() else {
            return;
        };
        let typed = open.input.read(cx).value().to_string();
        let Some((text, turns)) = open.talk.ask(&typed) else {
            return;
        };
        open.touched = Instant::now();
        open.scroll.scroll_to_bottom();
        let (key, input) = (open.key, open.input.clone());
        let params = json!({ "taskId": open.task_id, "text": text, "turns": turns });
        input.update(cx, |s, cx| s.set_value("", window, cx));
        let going = call_action(self.client.clone(), "tasks.ask", params);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let reply = match going.await {
                Ok(value) => serde_json::from_value(value).unwrap_or_default(),
                Err(error) => Reply {
                    reason: Some(refusal(error.code, error.message)),
                    ..Reply::default()
                },
            };
            this.update(cx, |this, cx| {
                // Closed since: a change it made shows on the task, and in
                // its activity.
                if let Some(open) = this.tasks.librarian.find_box(key) {
                    open.talk.land(reply);
                    open.touched = Instant::now();
                    open.scroll.scroll_to_bottom();
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    /// Sends a button's changes, or an Undo's.
    fn apply_librarian_changes(&mut self, changes: Value, undo: bool, cx: &mut Context<Self>) {
        let Some(open) = self.tasks.librarian.open.as_mut() else {
            return;
        };
        open.touched = Instant::now();
        let key = open.key;
        let mut params = json!({ "changes": changes });
        if undo {
            params["undo"] = json!(true);
        }
        let going = call_action(self.client.clone(), "tasks.apply", params);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                let settled = match result {
                    Ok(value) => {
                        for task in value["tasks"].as_array().into_iter().flatten() {
                            if let Ok(task) = serde_json::from_value(task.clone()) {
                                this.replace_task_if_newer(task);
                            }
                        }
                        Ok(value["undo"].clone())
                    }
                    Err(error) => Err(refusal(error.code, error.message)),
                };
                match this.tasks.librarian.find_box(key) {
                    Some(open) => {
                        open.talk.settle(settled);
                        open.touched = Instant::now();
                        open.scroll.scroll_to_bottom();
                    }
                    // The box has gone, so its press has nowhere else to say
                    // it didn't work.
                    None => {
                        if let Err(why) = settled {
                            this.show_error(why, cx);
                        }
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// The button beside Mark complete, with the panel's box open or not.
    pub(crate) fn render_librarian_button(
        &self,
        task: &ProjectTask,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.task_workspace_on() || task.id.starts_with("pending:") {
            return None;
        }
        let open = self.tasks.librarian.is_open_on(&task.id);
        let hover = style::hover_fill(cx);
        let id = task.id.clone();
        Some(
            tipped(
                h_flex()
                    .id("task-drawer-librarian")
                    .role(Role::Button)
                    .gap(px(5.))
                    .items_center()
                    .px(px(9.))
                    .py(px(4.))
                    .rounded(px(6.))
                    .border_1()
                    .border_color(if open {
                        style::control_accent(cx)
                    } else {
                        style::card_border(cx)
                    })
                    .bg(style::button_fill(cx))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .text_size(px(style::size::SMALL))
                    .font_medium()
                    .whitespace_nowrap()
                    .child(icons::symbol("books.vertical").with_size(px(11.)))
                    .child("Ask librarian"),
                if open {
                    "Close the librarian's box"
                } else {
                    "Ask the librarian about this task"
                },
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.toggle_librarian_box(&id, window, cx);
            }))
            .into_any_element(),
        )
    }

    /// The box, under the panel's bar, while it's open on this task.
    pub(crate) fn render_librarian_box(
        &self,
        task: &ProjectTask,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let open = self
            .tasks
            .librarian
            .open
            .as_ref()
            .filter(|b| b.task_id == task.id)?;
        let last = open.talk.turns.len().saturating_sub(1);
        let turns: Vec<AnyElement> = open
            .talk
            .turns
            .iter()
            .enumerate()
            .map(|(ix, turn)| self.render_librarian_turn(ix, turn, ix == last, window, cx))
            .collect();
        let hover = style::hover_fill(cx);
        let fg = style::label_text(cx);
        let close = tipped(
            div()
                .id("librarian-close")
                .role(Role::Button)
                .flex_none()
                .size(px(22.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(6.))
                .cursor_pointer()
                .text_color(style::faint_text(cx))
                .hover(move |s| s.bg(hover).text_color(fg))
                .child(icons::symbol("xmark").with_size(px(11.))),
            "Close this (Esc)",
        )
        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.close_librarian_box(cx)));
        let busy = open.talk.is_busy();
        let enabled = !busy && !open.input.read(cx).value().trim().is_empty();
        let send = tipped(
            div()
                .id("librarian-send")
                .role(Role::Button)
                .flex_none()
                .size(px(22.))
                .flex()
                .items_center()
                .justify_center()
                .rounded_full()
                .bg(style::control_accent(cx))
                .text_color(style::on_accent_text(cx))
                .when(enabled, |s| s.cursor_pointer())
                .when(!enabled, |s| s.opacity(0.4))
                .child(icons::symbol("arrow.up").with_size(px(12.))),
            "Ask the librarian (Return)",
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            if enabled {
                this.ask_librarian(window, cx);
            }
        }));
        let field = h_flex()
            .flex_1()
            .min_w_0()
            .items_end()
            .gap(px(6.))
            .pl(px(10.))
            .pr(px(5.))
            .py(px(4.))
            .rounded(px(8.))
            .border_1()
            .border_color(style::card_border(cx))
            .bg(cx.theme().background)
            .child(
                tipped_as(
                    div().id("librarian-input").flex_1().min_w_0().py(px(2.)),
                    "Ask about this task, or say what to change",
                    Role::GenericContainer,
                )
                .child(
                    crate::composer::bare_textarea(Textarea::new(&open.input))
                        .text_size(px(style::size::DETAIL))
                        .line_height(px(18.)),
                ),
            )
            .child(send);
        Some(
            v_flex()
                .id("librarian-box")
                .flex_none()
                .w_full()
                .px(px(14.))
                .py(px(10.))
                .gap(px(8.))
                .border_b_1()
                .border_color(style::hairline(cx))
                .bg(style::card_background(cx))
                // Captured, so Esc closes this and not the task behind it.
                .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                    if ev.keystroke.key == "escape" {
                        this.close_librarian_box(cx);
                        cx.stop_propagation();
                    }
                }))
                .on_hover(cx.listener(|this, over: &bool, _, _| {
                    if let Some(open) = this.tasks.librarian.open.as_mut() {
                        open.over = *over;
                        open.touched = Instant::now();
                    }
                }))
                .when(!turns.is_empty(), |s| {
                    s.child(
                        v_flex()
                            .id("librarian-turns")
                            .w_full()
                            .max_h(px(260.))
                            .overflow_y_scroll()
                            .track_scroll(&open.scroll)
                            .gap(px(12.))
                            .children(turns),
                    )
                })
                .child(
                    h_flex()
                        .w_full()
                        .items_center()
                        .gap(px(6.))
                        .child(field)
                        .child(close),
                )
                .into_any_element(),
        )
    }

    /// One question and its answer. `newest`: its buttons can be pressed.
    fn render_librarian_turn(
        &self,
        ix: usize,
        turn: &Turn,
        newest: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let answer = turn.said.lines().enumerate().map(|(n, line)| {
            let pieces = list_answer_pieces(line)
                .into_iter()
                .map(|piece| self.answer_row_piece(piece))
                .collect();
            // Every chip here is a task's pill, which opens itself.
            let open: crate::chips::OpenLink = std::rc::Rc::new(|_, _, _| {});
            row_words(&format!("librarian-{ix}-{n}"), pieces, open, window, cx)
        });
        let answer: Vec<AnyElement> = answer.collect();
        v_flex()
            .id(("librarian-turn", ix))
            .flex_none()
            .w_full()
            .gap(px(4.))
            .text_size(px(style::size::DETAIL))
            .line_height(px(19.))
            .child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(turn.asked.clone()),
            )
            .children(answer)
            .children(turn.problem.clone().map(|why| {
                h_flex()
                    .items_start()
                    .gap(px(6.))
                    .child(
                        div()
                            .pt(px(3.))
                            .text_color(style::status_warning(cx))
                            .child(icons::symbol("exclamationmark.triangle").with_size(px(12.))),
                    )
                    .child(div().flex_1().min_w_0().child(why))
            }))
            .children(
                newest
                    .then(|| self.render_librarian_presses(turn, cx))
                    .flatten(),
            )
            .into_any_element()
    }

    /// The task as it is now, or its words once it's gone.
    fn answer_row_piece(&self, piece: Piece) -> RowPiece {
        match piece {
            Piece::Words(words) => RowPiece::Words(words),
            Piece::Task { id, title } => match self.task_for("", &id) {
                Some(task) => RowPiece::Task(Pill {
                    status: self.task_standing(&task).status,
                    id: task.id,
                    number: task.number.into(),
                    title: task.title,
                    changes: String::new(),
                }),
                None => RowPiece::Words(title),
            },
        }
    }

    /// Under the newest answer: what it's doing, its buttons, or Undo.
    fn render_librarian_presses(&self, turn: &Turn, cx: &mut Context<Self>) -> Option<AnyElement> {
        let row = h_flex().flex_wrap().gap(px(6.)).pt(px(4.));
        let working = |words: &'static str, cx: &App| {
            h_flex()
                .gap(px(6.))
                .items_center()
                .text_color(style::secondary_text(cx))
                .child(progress(cx))
                .child(words)
        };
        let (offers, going) = match &turn.step {
            Step::Said => return None,
            Step::Asking => return Some(working("Looking…", cx).into_any_element()),
            Step::PuttingBack { .. } => {
                return Some(working("Putting it back…", cx).into_any_element())
            }
            Step::Changed { .. } => {
                let undo = tipped(
                    text_button("librarian-undo", "Undo", cx),
                    "Put it back as it was",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
                    this.focus_librarian_box(window, cx);
                    let changes = this
                        .tasks
                        .librarian
                        .open
                        .as_mut()
                        .and_then(|b| b.talk.undo());
                    if let Some(changes) = changes {
                        this.apply_librarian_changes(changes, true, cx);
                    }
                }));
                return Some(row.child(undo).into_any_element());
            }
            Step::Offering(offers) => (offers, None),
            Step::Making { offers, at } => (offers, Some(*at)),
        };
        let buttons = offers.iter().enumerate().map(|(at, offer)| {
            let mut button = text_button(("librarian-offer", at), offer.label.clone(), cx)
                .gap(px(6.))
                .max_w_full()
                .when(going == Some(at), |s| s.child(progress(cx)));
            if going.is_some() {
                button = button.opacity(0.6).cursor_default();
            }
            tipped(button, offer.label.clone()).on_click(cx.listener(
                move |this, _: &ClickEvent, window, cx| {
                    this.focus_librarian_box(window, cx);
                    let changes = this
                        .tasks
                        .librarian
                        .open
                        .as_mut()
                        .and_then(|b| b.talk.press(at));
                    if let Some(changes) = changes {
                        this.apply_librarian_changes(changes, false, cx);
                    }
                },
            ))
        });
        let buttons: Vec<_> = buttons.collect();
        let leave = going.is_none().then(|| {
            tipped(
                text_button("librarian-leave", "Leave it", cx)
                    .border_color(gpui_kit::transparent_black())
                    .bg(gpui_kit::transparent_black())
                    .text_color(style::secondary_text(cx)),
                "Leave everything as it is",
            )
            .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
                this.focus_librarian_box(window, cx);
                if let Some(open) = this.tasks.librarian.open.as_mut() {
                    open.talk.leave();
                    open.touched = Instant::now();
                    cx.notify();
                }
            }))
        });
        Some(row.children(buttons).children(leave).into_any_element())
    }
}

/// Why the runner said no. One from before this did can't be asked at all.
fn refusal(code: i64, message: String) -> String {
    if code == -32601 {
        return "This runner needs an update before the librarian can answer here.".to_owned();
    }
    message
}
