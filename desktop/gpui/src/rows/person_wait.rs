// A thread waiting for a person, and their message once it lands: a card at
// the end of the transcript, "Waiting for Priya to send the test files", in
// place of the note saying it hibernated; and when Priya writes, what they
// said, with their initials and the app it came from. The words and rules
// are core's (person_wait.rs), which says why no face goes on the first.
// Mike picked it from mockups on 22 Dec 2026 (review 1b8fec17, option A).
use super::row_wrap;
use crate::app::Threadbear;
use crate::composer_card::{card_button, ButtonLook};
use crate::icons;
use crate::style::{self, px, size};
use crate::thread::ThreadPane;
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, v_flex, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use std::collections::HashSet;
use threadbear_core::person_wait::{PersonWait, WokenBy, NO_WORDS};
use threadbear_core::reducer::{Row, RowContent};

const FACE: f32 = 34.;
const MARK: f32 = 14.;
const RADIUS: f32 = 14.;

impl Threadbear {
    /// "Not it, keep waiting" on message `reply`: back to sleep for the same
    /// person, its turn on their message stopped. The button spins until the
    /// runner answers.
    pub(crate) fn keep_waiting(&mut self, id: &str, reply: &str, cx: &mut Context<Self>) {
        let busy_key = keep_waiting_key(id);
        if !self.sidebar.busy.insert(busy_key.clone()) {
            return;
        }
        let going = crate::call_action(
            self.client.clone(),
            "threads.keepWaiting",
            json!({ "threadId": id, "id": reply }),
        );
        let id = id.to_owned();
        self.notify_panes_summary(&id, cx);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.sidebar.busy.remove(&busy_key);
                this.finish_pending_update(&id, None, res, cx);
                this.notify_panes_summary(&id, cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

/// What decides the height of a row this file draws (`wait_rows`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum WaitRow {
    Card(PersonWait),
    Reply { can_keep: bool, unread: bool },
}

/// One id per row: a thread can hold several replies.
fn row_id(name: &str, row: &Row) -> ElementId {
    ElementId::Name(format!("{name}-{}", row.id).into())
}

fn keep_waiting_key(id: &str) -> String {
    format!("keep-waiting:{id}")
}

impl ThreadPane {
    pub(crate) fn person_wait(&self) -> Option<PersonWait> {
        if self.subagent_id.is_some() {
            return None;
        }
        self.summary.person_wait(crate::now_ms())
    }

    /// The note the card stands in for: the last one since anyone wrote, or
    /// since it last woke.
    fn person_wait_note(&self, wait: &PersonWait) -> Option<usize> {
        for (ix, row) in self.feed.model().rows().iter().enumerate().rev() {
            match &row.content {
                RowContent::User(_) | RowContent::Assistant(_) => break,
                note if note.is_wake_note() => break,
                RowContent::Note(text) if text.starts_with("Woken ") => break,
                RowContent::Note(text) if !row.in_group && wait.covers_note(text) => {
                    return Some(ix)
                }
                _ => {}
            }
        }
        None
    }

    /// Whether note `ix` is the one saying what the thread is waiting for
    /// now, which the card stands in for.
    pub(crate) fn person_wait_note_at(&self, ix: usize) -> bool {
        self.person_wait()
            .is_some_and(|wait| self.person_wait_note(&wait) == Some(ix))
    }

    pub(super) fn person_wait_row(&mut self, row: &Row, cx: &mut Context<Self>) -> AnyElement {
        match self.person_wait() {
            Some(wait) => row_wrap(row, self.person_wait_card(&wait, cx)),
            None => div().into_any_element(),
        }
    }

    /// The same card over the box while the note isn't there to be replaced
    /// (older messages not loaded, a note from an older runner).
    pub(crate) fn person_wait_fallback(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let wait = self.person_wait()?;
        if self.person_wait_note(&wait).is_some() {
            return None;
        }
        Some(
            div()
                .flex_none()
                .px(px(style::SIDE_INSET))
                .child(self.person_wait_card(&wait, cx))
                .into_any_element(),
        )
    }

    fn person_wait_card(&self, wait: &PersonWait, cx: &mut Context<Self>) -> AnyElement {
        let now = threadbear_core::sidebar::local_now();
        let (edit, wake) = (
            self.wait_action(|app, id, window, cx| {
                app.open_wake_when(id, window, cx);
            }),
            self.wait_action(|app, id, _, cx| app.wake_row(&id, cx)),
        );
        let hover = style::label_text(cx);
        let who = if wait.agent { "The agent" } else { "You" };
        let mut tip = format!("{who} said \"{}\"", wait.said.trim());
        if wait.said.trim().is_empty() {
            tip = wait.title();
        }
        h_flex()
            .w_full()
            .my(px(8.))
            .px(px(16.))
            .py(px(14.))
            .gap(px(14.))
            .items_center()
            .rounded(px(RADIUS))
            .border_1()
            .border_color(style::card_border(cx))
            .bg(style::card_background(cx))
            .child(
                h_flex()
                    .size(px(FACE))
                    .flex_none()
                    .justify_center()
                    .rounded_full()
                    .bg(style::chip_fill(cx))
                    .child(
                        icons::symbol("moon.zzz")
                            .with_size(px(15.))
                            .text_color(style::secondary_label(cx)),
                    ),
            )
            .child(
                v_flex()
                    .id("person-wait-words")
                    .flex_1()
                    .min_w_0()
                    .gap(px(2.))
                    .tip(tip)
                    .child(
                        div()
                            .text_size(px(size::CARD_TITLE))
                            .line_height(px(20.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(style::label_text(cx))
                            .child(wait.title()),
                    )
                    .child(
                        div()
                            .text_size(px(size::LABEL))
                            .line_height(px(18.))
                            .text_color(style::secondary_label(cx))
                            .child(wait.wakes(&now)),
                    ),
            )
            .child(
                h_flex()
                    .flex_none()
                    .items_center()
                    .gap(px(18.))
                    .child(
                        div()
                            .id("person-wait-edit")
                            .cursor_pointer()
                            .text_size(px(size::LABEL))
                            .text_color(style::secondary_label(cx))
                            .hover(move |s| s.text_color(hover))
                            .tip("Change who it waits for, or until when")
                            .child("Edit")
                            .on_click(edit)
                            .test_support()
                            .role(Role::Button)
                            .aria_label("Edit"),
                    )
                    .child(
                        card_button(
                            "person-wait-wake",
                            "Wake now",
                            ButtonLook::Plain,
                            "Bring this thread back to the inbox now",
                            cx,
                        )
                        .on_click(wake)
                        .test_support()
                        .role(Role::Button)
                        .aria_label("Wake now"),
                    ),
            )
            .into_any_element()
    }

    /// A press on the card that changes the thread through the app.
    fn wait_action(
        &self,
        act: impl Fn(&mut Threadbear, String, &mut Window, &mut Context<Threadbear>) + Clone + 'static,
    ) -> impl Fn(&ClickEvent, &mut Window, &mut App) + 'static {
        let (app, id) = (self.app.clone(), self.summary.id.clone());
        move |_, window, cx| {
            cx.stop_propagation();
            let (app, id, act) = (app.clone(), id.clone(), act.clone());
            // The app reads this pane again as it changes the thread.
            window.defer(cx, move |window, cx| {
                app.update(cx, |app, cx| act(app, id, window, cx)).ok();
            });
        }
    }

    /// Whether a reply's row has "Not it, keep waiting" (only the message
    /// the thread is awake for now), and "Its agent reads this when you
    /// write" (until he has).
    pub(crate) fn reply_state(&self, row: &Row, by: &WokenBy) -> (bool, bool) {
        self.reply_states()(row, by)
    }

    /// `reply_state` for many rows: what it goes by is read once.
    fn reply_states(&self) -> impl Fn(&Row, &WokenBy) -> (bool, bool) + '_ {
        let keep = self
            .summary
            .woke_for()
            .filter(|_| self.subagent_id.is_none())
            .map(|w| w.id);
        let last = self
            .feed
            .model()
            .rows()
            .iter()
            .rev()
            .find(|r| matches!(&r.content, RowContent::User(_)))
            .map(|r| r.id.as_str());
        move |row, by| {
            (
                keep.as_ref() == Some(&by.id),
                by.held && last == Some(row.id.as_str()),
            )
        }
    }

    /// The rows whose height the summary or a later message decides: the
    /// note the card stands in for, and each reply with what's under it.
    fn wait_rows(&self) -> Vec<(String, WaitRow)> {
        let rows = self.feed.model().rows();
        let state = self.reply_states();
        let mut out: Vec<_> = rows
            .iter()
            .filter_map(|row| match &row.content {
                RowContent::User(m) => m.woken_by().map(|by| {
                    let (can_keep, unread) = state(row, by);
                    (row.id.clone(), WaitRow::Reply { can_keep, unread })
                }),
                _ => None,
            })
            .collect();
        if let Some(wait) = self.person_wait() {
            if let Some(row) = self.person_wait_note(&wait).and_then(|ix| rows.get(ix)) {
                out.push((row.id.clone(), WaitRow::Card(wait)));
            }
        }
        out
    }

    /// Every row anew, all to be measured: what these ones' heights go by is
    /// noted then too, or `sync_wait_rows` would miss the next one to change.
    pub(crate) fn reset_rows(&mut self, cx: &mut Context<Self>) {
        self.rows.wait_rows = self.wait_rows();
        let count = self.feed.model().rows().len();
        self.scroller.update(cx, |s, cx| s.reset(count, cx));
    }

    /// Measures those rows again when one changed, came or went.
    pub(crate) fn sync_wait_rows(&mut self, cx: &mut Context<Self>) {
        let now = self.wait_rows();
        if self.rows.wait_rows == now {
            return;
        }
        let was = std::mem::replace(&mut self.rows.wait_rows, now);
        let now = &self.rows.wait_rows;
        let changed: HashSet<&str> = was
            .iter()
            .filter(|r| !now.contains(r))
            .chain(now.iter().filter(|r| !was.contains(r)))
            .map(|(id, _)| id.as_str())
            .collect();
        let again: Vec<usize> = self
            .feed
            .model()
            .rows()
            .iter()
            .enumerate()
            .filter(|(_, r)| changed.contains(r.id.as_str()))
            .map(|(ix, _)| ix)
            .collect();
        self.scroller.update(cx, |s, cx| {
            for ix in again {
                s.remeasure_items(ix..ix + 1, cx);
            }
        });
    }

    /// The message that woke the thread, as whoever sent it wrote it.
    pub(super) fn woken_by_row(
        &mut self,
        row: &Row,
        by: &WokenBy,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (can_keep, unread) = self.reply_state(row, by);
        let going_back = self.app.upgrade().is_some_and(|app| {
            app.read(cx)
                .sidebar
                .busy
                .contains(&keep_waiting_key(&self.summary.id))
        });
        let quiet = style::quiet_text(cx);
        let label = style::label_text(cx);
        let time = super::note::note_time(by.at.as_deref().or(row.at.as_deref()));
        let origin = if self.summary.is_remote() {
            crate::open_gate::Origin::OtherMac
        } else {
            crate::open_gate::Origin::ThisMac
        };
        let mut links = h_flex()
            .gap(px(14.))
            .pt(px(6.))
            .text_size(px(size::LABEL))
            .line_height(px(18.));
        if let Some(url) = by.url.clone() {
            let (words, cwd) = (by.open_label(), self.summary.cwd.clone());
            links = links.child(
                div()
                    .id(row_id("woken-by-open", row))
                    .cursor_pointer()
                    .text_color(style::link_text(cx))
                    .tip(url.clone())
                    .child(words.clone())
                    .on_click(move |_, _, cx| {
                        cx.stop_propagation();
                        crate::open_gate::open_link(&url, origin, &cwd, cx);
                    })
                    .test_support()
                    .role(Role::Link)
                    .aria_label(words),
            );
        }
        if can_keep && going_back {
            links = links.child(
                h_flex()
                    .gap(px(6.))
                    .text_color(quiet)
                    .child(
                        crate::spinner::Spinner::new()
                            .with_size(px(12.))
                            .color(quiet),
                    )
                    .child("Going back to waiting…"),
            );
        } else if can_keep {
            let reply = by.id.clone();
            let press = self.wait_action(move |app, id, _, cx| app.keep_waiting(&id, &reply, cx));
            links = links.child(
                div()
                    .id(row_id("woken-by-keep-waiting", row))
                    .cursor_pointer()
                    .text_color(quiet)
                    .hover(move |s| s.text_color(label))
                    .tip("Stop working on this message and go back to waiting")
                    .child("Not it, keep waiting")
                    .on_click(press)
                    .test_support()
                    .role(Role::Button)
                    .aria_label("Not it, keep waiting"),
            );
        }
        let has_links = by.url.is_some() || can_keep;
        let bubble = v_flex()
            .min_w_0()
            .max_w_full()
            .px(px(15.))
            .py(px(11.))
            .gap(px(4.))
            .rounded(px(RADIUS))
            .border_1()
            .border_color(style::card_border(cx))
            .bg(style::card_background(cx))
            .child(
                h_flex()
                    .gap(px(7.))
                    .items_baseline()
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(px(size::LABEL))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(label)
                            .child(by.from.clone()),
                    )
                    .children(time.map(|t| {
                        div()
                            .flex_none()
                            .text_size(px(size::DETAIL))
                            .text_color(quiet)
                            .child(t)
                    })),
            )
            .when_some(by.subject.clone(), |d, subject| {
                d.child(
                    div()
                        .text_size(px(size::BODY))
                        .line_height(px(20.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(label)
                        .child(subject),
                )
            })
            .when(!by.has_words(), |d| {
                d.child(
                    div()
                        .text_size(px(size::BODY))
                        .line_height(px(21.))
                        .text_color(quiet)
                        .child(NO_WORDS),
                )
            })
            .when_some(by.text.clone(), |d, text| {
                d.child(
                    div()
                        .text_size(px(size::BODY))
                        .line_height(px(21.))
                        .text_color(label)
                        .child(text),
                )
            });
        let body = h_flex()
            .w_full()
            .py(px(8.))
            .gap(px(12.))
            .items_start()
            .child(face(by, cx))
            .child(
                v_flex()
                    .min_w_0()
                    .max_w(relative(0.8))
                    .items_start()
                    .child(bubble)
                    .when(has_links, |d| d.child(links))
                    .when(unread, |d| {
                        d.child(
                            div()
                                .pt(px(4.))
                                .text_size(px(size::LABEL))
                                .text_color(quiet)
                                .child("Its agent reads this when you write."),
                        )
                    }),
            );
        row_wrap(row, body)
    }
}

/// Their initials, with the app's mark on the corner.
fn face(by: &WokenBy, cx: &App) -> AnyElement {
    div()
        .relative()
        .flex_none()
        .size(px(FACE))
        .child(
            h_flex()
                .size(px(FACE))
                .justify_center()
                .rounded_full()
                .bg(hsla(by.hue() as f32 / 360., 0.48, 0.46, 1.))
                .text_size(px(13.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(white())
                .child(by.initials()),
        )
        .child(
            h_flex()
                .absolute()
                .right(px(-4.))
                .bottom(px(-4.))
                .size(px(MARK + 4.))
                .justify_center()
                .rounded_full()
                .bg(gpui_kit::component::ActiveTheme::theme(cx).background)
                .child(app_mark(by, MARK, cx)),
        )
        .into_any_element()
}

fn app_mark(by: &WokenBy, side: f32, cx: &App) -> AnyElement {
    if !by.is_slack() {
        let symbol = if by.app.is_some() {
            "bubble.left"
        } else {
            "envelope"
        };
        return icons::symbol(symbol)
            .with_size(px(side - 2.))
            .text_color(style::secondary_label(cx))
            .into_any_element();
    }
    // Slack's four pairs of strokes in a 20-point square.
    let unit = side / 20.;
    let stroke = |x: f32, y: f32, width: f32, height: f32, color| {
        div()
            .absolute()
            .left(px(unit * x))
            .top(px(unit * y))
            .w(px(unit * width))
            .h(px(unit * height))
            .rounded_full()
            .bg(rgb(color))
    };
    div()
        .relative()
        .flex_none()
        .size(px(side))
        .child(stroke(0.5, 5.5, 9., 4., 0x36c5f0))
        .child(stroke(5.5, 0.5, 4., 4., 0x36c5f0))
        .child(stroke(10.5, 0.5, 4., 9., 0x2eb67d))
        .child(stroke(15.5, 5.5, 4., 4., 0x2eb67d))
        .child(stroke(10.5, 10.5, 9., 4., 0xecb22e))
        .child(stroke(10.5, 15.5, 4., 4., 0xecb22e))
        .child(stroke(5.5, 10.5, 4., 9., 0xe01e5a))
        .child(stroke(0.5, 10.5, 4., 4., 0xe01e5a))
        .into_any_element()
}
