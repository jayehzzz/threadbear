// How each transcript row is drawn: RowRenderer.swift and Cells.swift. The rows
// themselves come from the reducer in threadbear-core; this is the look, in the
// order RowContent lists them. The work lines are in work.rs, diffs in diff.rs,
// cards in cards.rs and pictures in images.rs.
pub(crate) mod cards;
pub(crate) mod diff;
mod diff_highlight;
mod export;
mod folded_message;
mod images;
mod lab_review;
pub(crate) mod list;
pub(crate) mod markdown;
mod note;
mod parts;
mod review_note;
pub(crate) use markdown::reading_style;
pub(crate) mod metrics;
mod phone;
mod work;

use self::metrics::*;
use crate::style::{self, size, MAX_CONTENT_WIDTH, MAX_WIDE_WIDTH, SIDE_INSET};
use crate::thread::ThreadPane;
use crate::tips::Tip as _;
use gpui_kit::base::{SelectableText, TextView};
use gpui_kit::component::menu::ContextMenuExt as _;
use gpui_kit::component::{h_flex, v_flex, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use threadbear_core::reducer::{
    cost_text, duration, short_tokens, AgentHeader, Pending, PlanEntry, PlanStatus, PlanSummary,
    Row, RowContent, TextItem, TurnCompletion, TurnErrorKind, TurnOutcome, TurnTokens, UserMessage,
};

/// A `thread:` link was clicked: the app opens that thread.
pub struct OpenThreadRequest(pub String);
impl EventEmitter<OpenThreadRequest> for ThreadPane {}

/// Everything the rows hold on to between frames, so the rows themselves can
/// stay plain data from the reducer.
#[derive(Default)]
pub(crate) struct RowsState {
    pub(crate) task_receipts: crate::task_receipts::Receipts,
    pub(crate) watch: crate::event_watch::WatchDisplay,
    /// Parsed markdown by row id, so scrolling a row away and back doesn't
    /// parse it again and a streaming reply only parses what's new.
    pub(crate) documents: HashMap<String, Entity<gpui_kit::base::TextViewState>>,
    pub(crate) document_order: Vec<String>,
    /// Keyed by appearance and zoom: its sizes are zoomed when it's built.
    pub(crate) reading_style:
        Option<(crate::style::ReadingStyleKey, gpui_kit::base::TextViewStyle)>,
    /// Question cards' "Something else" fields, and their typed text.
    pub(crate) others: HashMap<String, Entity<gpui_kit::component::input::InputState>>,
    /// Secret cards' masked fields. Never kept past the card's own answer.
    pub(crate) secrets: HashMap<String, Entity<gpui_kit::component::input::InputState>>,
    pub(crate) secret_states: HashMap<String, cards::SecretState>,
    /// Approvals whose answer is on its way (`ThreadSession.answering`).
    pub(crate) answering: HashSet<String>,
    /// Calls Mike has unticked on a card with queued calls, by approval id.
    pub(crate) unticked: HashMap<String, HashSet<String>>,
    pub(crate) start_requests_loading: HashSet<String>,
    pub(crate) subscriptions: Vec<Subscription>,
    /// The working line's once-a-second redraw is queued.
    pub(crate) tick_scheduled: bool,
    /// The footers' once-a-minute redraw, for their "3 days ago", is queued.
    pub(crate) age_tick_scheduled: bool,
    /// A step lit up by a work link, for a moment.
    pub(crate) lit_row: Option<String>,
    /// Counts each lighting, so lighting the same row again starts its fade
    /// over (`light_row`).
    pub(crate) lit_serial: u64,
    /// His bubbles' edited drafts opened with Show, by "<row>-<n>".
    pub(crate) shown_drafts: HashSet<String>,
    /// The list's width at its last layout (for picture grids, which lay out
    /// to it). The list can't be asked mid-layout.
    pub(crate) list_width: f32,
    /// Messages lifting off the composer, by their words, and when Return
    /// went (`SendLift`): by the words so the runner's own row for it,
    /// coming in mid-lift, carries on with it.
    pub(crate) lifts: HashMap<String, std::time::Instant>,
    /// Each message row that's lifted in this pane, so one drawn again
    /// doesn't lift twice.
    pub(crate) lifted: HashSet<String>,
    /// Where to come back to once older pages have brought its row in: the
    /// pane is new each time a thread opens, with only the newest page.
    pub(crate) pending_restore: Option<ScrollMemory>,
    /// Each gap row's words as last drawn, by row id, for `dump` (work.rs).
    #[cfg(feature = "automation")]
    pub(crate) gap_labels: std::rc::Rc<std::cell::RefCell<HashMap<String, Bounds<Pixels>>>>,
    /// Each system note's opened box as last measured, by row id, for its
    /// spring open and closed (note.rs).
    pub(crate) note_heights: HashMap<String, std::rc::Rc<std::cell::Cell<f32>>>,
}

/// Where a thread was reading, kept across opening other threads (the pane is
/// new each time). `pinned` is at the bottom.
#[derive(Clone, Debug)]
pub struct ScrollMemory {
    pub pinned: bool,
    pub anchor_id: Option<String>,
    pub offset: f32,
}

static SCROLL_MEMORY: LazyLock<Mutex<HashMap<String, ScrollMemory>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn remember_scroll(thread_id: &str, memory: ScrollMemory) {
    if let Ok(mut map) = SCROLL_MEMORY.lock() {
        map.insert(thread_id.to_owned(), memory);
    }
}

pub(crate) fn recalled_scroll(thread_id: &str) -> Option<ScrollMemory> {
    SCROLL_MEMORY
        .lock()
        .ok()
        .and_then(|map| map.get(thread_id).cloned())
}

/// How many threads' places a restart keeps: the settings file holds them,
/// so not every thread ever opened.
const KEPT_ACROSS_RESTART: usize = 200;

/// Every thread's place that isn't its end, for a restart to keep
/// (app_update.rs, `restore_state`): `live` (the panes open now, measured
/// as the restart starts) over what was remembered as threads were left.
/// `{ "<thread id>": { "anchor": "<row id>", "offset": <f32> } }`.
pub(crate) fn scroll_memories_json(live: &[(String, ScrollMemory)]) -> serde_json::Value {
    let mut all: HashMap<String, ScrollMemory> =
        SCROLL_MEMORY.lock().map(|m| m.clone()).unwrap_or_default();
    all.extend(live.iter().cloned());
    encode_memories(&all)
}

fn encode_memories(all: &HashMap<String, ScrollMemory>) -> serde_json::Value {
    let mut out = serde_json::Map::new();
    let mut ids: Vec<&String> = all.keys().collect();
    ids.sort();
    for id in ids {
        let memory = &all[id];
        let Some(anchor) = memory.anchor_id.as_ref().filter(|_| !memory.pinned) else {
            continue;
        };
        if out.len() >= KEPT_ACROSS_RESTART {
            break;
        }
        out.insert(
            id.clone(),
            serde_json::json!({ "anchor": anchor, "offset": memory.offset }),
        );
    }
    serde_json::Value::Object(out)
}

fn decode_memories(saved: &serde_json::Value) -> Vec<(String, ScrollMemory)> {
    saved
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, v)| {
            let anchor = v["anchor"].as_str().filter(|a| !a.is_empty())?;
            let offset = v["offset"].as_f64().filter(|o| o.is_finite()).unwrap_or(0.) as f32;
            Some((
                id.clone(),
                ScrollMemory {
                    pinned: false,
                    anchor_id: Some(anchor.to_owned()),
                    offset,
                },
            ))
        })
        .collect()
}

/// A handover's "go": each open thread's place as it is now, its end too,
/// so the new copy can follow a scroll made while it loaded.
pub(crate) fn live_scroll_json(live: &[(String, ScrollMemory)]) -> serde_json::Value {
    let mut out = serde_json::Map::new();
    for (id, memory) in live {
        let entry = match memory.anchor_id.as_ref().filter(|_| !memory.pinned) {
            Some(anchor) => serde_json::json!({ "anchor": anchor, "offset": memory.offset }),
            None => serde_json::json!({ "pinned": true }),
        };
        out.insert(id.clone(), entry);
    }
    serde_json::Value::Object(out)
}

pub(crate) fn decode_live_scroll(saved: &serde_json::Value) -> Vec<(String, ScrollMemory)> {
    let mut all = decode_memories(saved);
    for (id, v) in saved.as_object().into_iter().flatten() {
        if v["pinned"].as_bool() == Some(true) {
            all.push((
                id.clone(),
                ScrollMemory {
                    pinned: true,
                    anchor_id: None,
                    offset: 0.,
                },
            ));
        }
    }
    all
}

/// Back from a restart: each thread's place, as if it had been left there in
/// this run, so it opens where it was rather than at its end.
pub(crate) fn recall_scroll_memories(saved: &serde_json::Value) {
    for (id, memory) in decode_memories(saved) {
        remember_scroll(&id, memory);
    }
}

/// A scripted stand-in for a new launch (`updates` with `fresh`): no thread
/// remembered yet.
pub(crate) fn forget_scroll_memories() {
    if let Ok(mut map) = SCROLL_MEMORY.lock() {
        map.clear();
    }
}

impl ThreadPane {
    pub(crate) fn render_item(
        &mut self,
        ix: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(row) = self.feed.model().rows().get(ix).cloned() else {
            return div().into_any_element();
        };
        // The live watch has its own menu. Keep the transcript's generic
        // right-click actions off the chips.
        if matches!(&row.content, RowContent::Note(_) | RowContent::Asks(_))
            && self.find_watch_row() == Some(ix)
        {
            if let Some(watch) = self.render_event_watch(cx) {
                return row_wrap(&row, watch);
            }
        }
        let body: AnyElement = match &row.content {
            RowContent::User(message) => self.user_row(ix, &row, message, window, cx),
            RowContent::Assistant(item) => self.assistant_row(ix, &row, item, cx),
            RowContent::Reasoning(item) => self.thinking_row(ix, &row, item, cx),
            RowContent::Tool(tool) => self.tool_row(ix, &row, tool, cx),
            RowContent::Images {
                images, generated, ..
            } => self.images_row(&row, images, *generated, cx),
            RowContent::Approval(item) if item.resolution.is_some() => {
                self.settled_approval_row(ix, &row, item, cx)
            }
            RowContent::Approval(item) if !item.queued().is_empty() => {
                self.stacked_approval_card(ix, &row, item, window, cx)
            }
            RowContent::Approval(item) => self.approval_card(ix, &row, item, window, cx),
            RowContent::Question(item) => self.question_card(ix, &row, item, window, cx),
            RowContent::Secret(item) if item.resolution.is_some() => {
                self.settled_secret_row(ix, &row, item, cx)
            }
            RowContent::Secret(item) => self.secret_card(ix, &row, item, window, cx),
            RowContent::Review(review) => self.review_card(ix, &row, review, cx),
            RowContent::Plan(entries) => self.plan_row(ix, entries, cx),
            RowContent::PlanCard(card) => self.plan_card(ix, &row, card, window, cx),
            RowContent::Footer(done) => self.footer_row(&row, done, cx),
            // Open Needs you / Decision and Done cards live right here at the
            // bottom of the transcript and scroll naturally with it (the
            // composer shows a slim sticky bar once the card scrolls out of
            // view). While a reply is pending, the open card hides immediately
            // (and comes back if the send fails).
            RowContent::Asks(asks) if asks.is_open => {
                let is_current_open = self
                    .feed
                    .model()
                    .open_card()
                    .is_some_and(|open| open.id == row.id);
                if !is_current_open {
                    div().into_any_element()
                } else {
                    self.open_asks_row(&row, asks, window, cx)
                }
            }
            RowContent::Asks(asks) => self.asks_row(ix, asks, cx),
            RowContent::Note(note)
                if self.subagent_id.is_none()
                    && self
                        .summary
                        .find_local_watch()
                        .is_some_and(|w| w.covers_note(note))
                    && !self.feed.model().rows()[ix + 1..].iter().any(|later| {
                        matches!(
                            &later.content,
                            RowContent::User(_) | RowContent::Assistant(_)
                        )
                    }) =>
            {
                div().into_any_element()
            }
            RowContent::Note(note) if row.in_group => self.grouped_note_row(ix, &row, note, cx),
            RowContent::Note(note) => self.note_row(ix, &row, note, cx),
            RowContent::Error { message, kind } => self.error_row(message, *kind, cx),
            RowContent::Group(group) => self.group_row(ix, &row, group, cx),
            RowContent::Working(status) => self.working_row(status.started_at, window, cx),
            RowContent::Background(status) => self.background_row(status, cx),
            RowContent::Gap(gap) => self.gap_row(&row, gap, cx),
            RowContent::LabReview(review) => self.lab_review_row(ix, &row, review, cx),
        };
        // The tasks this reply changed without naming them, under it
        // (task_receipts.rs).
        let named = self
            .rows
            .task_receipts
            .mentioned
            .remove(&ix)
            .unwrap_or_default();
        let body = if let Some(line) = self.render_task_receipt(ix, &row, &named, cx) {
            v_flex().w_full().child(body).child(line).into_any_element()
        } else {
            body
        };
        // A step a work link went to: an accent rail and tint for a moment
        // (`TranscriptController.light`). The right-click menu goes over
        // everything else (`menu(forRow:)`).
        let lit = self.rows.lit_row.as_deref() == Some(row.id.as_str());
        let (accent, weak, menu_row, serial) = (
            style::control_accent(cx),
            cx.weak_entity(),
            row.clone(),
            self.rows.lit_serial,
        );
        // Behind the row's own drawing, held for 2.5 s and then faded out
        // over 0.8 s, as the Swift glow layer's opacity animation is.
        let glow = lit.then(|| {
            div()
                .absolute()
                .inset_0()
                .rounded(px(6.))
                .bg(accent.opacity(0.24))
                .border_l(px(3.))
                .border_color(accent)
                .with_animation(("row-light", serial), Animation::new(LIGHT_TIME), |d, t| {
                    let held = 2.5 / LIGHT_TIME.as_secs_f32();
                    d.opacity(if t < held {
                        1.
                    } else {
                        (1. - (t - held) / (1. - held)).max(0.)
                    })
                })
        });
        div()
            .id(("row", ix))
            .w_full()
            .relative()
            // Where a selection in a message starts, for the bar over it
            // (selection_bar.rs). It doesn't take the press.
            .on_mouse_down(
                MouseButton::Left,
                crate::selection_bar::pressed(self.summary.id.clone(), &row),
            )
            .children(glow)
            // The row with the find bar's picked match (thread/find.rs).
            .children(self.find_rail(&row.id, cx))
            .child(body)
            .context_menu(move |menu, window, cx| {
                // An open tool or thinking row says Collapse, as a group does.
                let open = weak
                    .upgrade()
                    .is_some_and(|pane| pane.read(cx).row_open(&menu_row));
                Self::row_context_menu(menu_row.clone(), menu, weak.clone(), open, window, cx)
            })
            .into_any_element()
    }

    /// `userText`: Mike's words, or for a message answering asks or a review
    /// each question small and quiet with his answer under it.
    fn user_row(
        &mut self,
        ix: usize,
        row: &Row,
        message: &UserMessage,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        // A schedule's message is a note's pill and box, open or not.
        if message.scheduled_header().is_some() && self.message_folds(row, message) {
            return self.schedule_message_pill(ix, row, message, cx);
        }
        if self.message_folds(row, message) && !self.row_open(row) {
            return self.folded_message_row(ix, row, message, cx);
        }
        if message.is_from_schedule() {
            return self.schedule_message_row(ix, row, message, cx);
        }
        if let Some(note) = message
            .review_note
            .as_deref()
            .filter(|_| message.is_from_runner())
        {
            return self.review_note_row(ix, row, note, message.review_ledger.as_deref(), cx);
        }
        if message.shows_as_note() {
            return self.runner_note_row(message, cx);
        }
        if let Some(header) = message.agent_header() {
            return self.agent_message_row(ix, row, &header, cx);
        }
        // Drafts he changed went on the end, after a line asking the agent
        // to use them: his bubble shows his words and a chip for each
        // instead (composer_drafts.rs). The lift still goes by what was sent.
        let sent_text = message.text.clone();
        let stripped;
        let (message, edited) = match threadbear_core::draft_block::split_edited(&message.text) {
            Some((words, drafts)) => {
                stripped = UserMessage {
                    text: words,
                    ..message.clone()
                };
                (&stripped, drafts)
            }
            None => (message, Vec::new()),
        };
        let bubble_bg = style::bubble_background(cx);
        let label = style::label_text(cx);
        let quiet = style::quiet_text(cx);
        let faint = style::faint_text(cx);
        let pending = message.pending;
        let faded = pending.is_some();
        let mut col = v_flex()
            .items_end()
            .pt(px(user_top()))
            .pb(px(user_bottom()));
        if !message.images.is_empty() {
            col = col.child(self.user_images(
                &message.images,
                ix,
                message.text.is_empty()
                    && edited.is_empty()
                    && message.origin.as_deref() == Some("phone"),
                cx,
            ));
        }
        let show_text = !message.text.is_empty() || message.images.is_empty() || !edited.is_empty();
        if show_text {
            let mut line = h_flex().w_full().justify_end().items_end().gap(px(6.));
            match pending {
                // A spinner while it's on its way, a clock when queued behind
                // the running turn; the note below says the rest.
                Some(Pending::Sending) => {
                    line = line.child(
                        mark_box()
                            .id(("sending", ix))
                            .tip("Sending to the runner")
                            .child(self.spinner(14., cx)),
                    )
                }
                Some(Pending::Queued) => {
                    line = line.child(
                        mark_box()
                            .id(("queued", ix))
                            .tip("Waiting for the current turn to finish")
                            .child(parts::icon("clock", 14., quiet)),
                    )
                }
                _ => {}
            }
            let has_words = !message.text.is_empty();
            let text = if message.text.is_empty() {
                " ".to_string()
            } else {
                message.text.clone()
            };
            let answered_words = answered_words(message);
            let answered = answered_words.is_some();
            // As wide as its widest line, as the Swift bubble is (its text's
            // used width): GPUI's wrapped text takes all the width it's
            // given. The text keeps room for a wrapped line's trailing space,
            // reaching into the padding, so it wraps where it was measured.
            // The column as `row_wrap` lays it out, in the window's pixels
            // (its inset and width zoom; the list's width is already real).
            let list = self.rows.list_width;
            let column = if list > 0. {
                (list - style::zoomed(SIDE_INSET) * 2.)
                    .min(style::zoomed(MAX_CONTENT_WIDTH))
                    .max(0.)
            } else {
                style::zoomed(MAX_CONTENT_WIDTH)
            };
            let max_text = gpui_kit::px((column * BUBBLE_SHARE).floor()) - px(BUBBLE_PAD_H * 2.);
            // Pictures, cards and threads among the words are chips, the
            // lines laid out round them (chips.rs); the rest is one text.
            let chips = if answered {
                None
            } else {
                self.chip_lines(ix, &row.id, message, max_text, window, cx)
            };
            let fit = (!answered && chips.is_none() && (has_words || edited.is_empty()))
                .then(|| widest_line(&text, max_text, window));
            let words = fit
                .is_some()
                .then(|| self.bubble_words(("user-text", ix), text, &row.id, cx));
            let drafts = (!edited.is_empty()).then(|| {
                self.edited_drafts(ix, &row.id, &edited, has_words || answered, window, cx)
            });
            // A draft opened under his words takes the bubble's whole width,
            // not the width of a short "Send it".
            let draft_open = (0..edited.len())
                .any(|n| self.rows.shown_drafts.contains(&format!("{}-{n}", row.id)));
            let bubble = div()
                .max_w(relative(BUBBLE_SHARE))
                .when_some(fit.filter(|_| !draft_open), |d, (ink, _)| {
                    d.w(ink + px(BUBBLE_PAD_H * 2.))
                })
                .when_some(
                    chips.as_ref().map(|c| c.0).filter(|_| !draft_open),
                    |d, ink| d.w(ink + px(BUBBLE_PAD_H * 2.)),
                )
                .when(draft_open, |d| d.w(relative(BUBBLE_SHARE)))
                .px(px(BUBBLE_PAD_H))
                .py(px(BUBBLE_PAD_V))
                .rounded(px(BUBBLE_RADIUS))
                .bg(bubble_bg)
                .text_size(px(size::BODY))
                .line_height(px(size::BODY_LINE))
                .text_color(label)
                .when(faded, |d| d.opacity(0.5))
                // A point over, as the layout rounds widths and a line that
                // fits exactly would wrap.
                .when_some(fit.zip(words), |d, ((ink, span), words)| {
                    d.child(div().w(span + px(1.)).mr(ink - span - px(1.)).child(words))
                })
                .when_some(chips.map(|c| c.1), |d, lines| d.child(lines))
                .when_some(answered_words, |d, words| {
                    d.child(answers_body(ix, &words, cx))
                })
                // Room for the chip under a short line.
                .when(drafts.is_some(), |d| d.min_w(px(EDITED_DRAFTS_MIN)))
                .children(drafts);
            // The pencil, left of the bubble and level with its last line, on
            // hover, as Codex and ChatGPT put theirs (`Cells.updateEdit`).
            let editable = message.editable
                && pending.is_none()
                && self.can_rewind(cx)
                && self.subagent_id.is_none();
            if editable {
                let (row_id, group) =
                    (row.id.clone(), SharedString::from(format!("user-row-{ix}")));
                let hover = style::primary_opacity(cx, 0.08);
                line = line.child(
                    crate::highlights::tipped(
                        div()
                            .id(("edit-message", ix))
                            .flex_none()
                            .size(px(22.))
                            .mb(px(4.))
                            .rounded(px(5.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .invisible()
                            .group_hover(group.clone(), |s| s.visible())
                            .hover(move |s| s.bg(hover)),
                        "Edit this message: sending it goes back to here".to_owned(),
                    )
                    .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                        this.edit_message(&row_id, window, cx)
                    }))
                    .child(parts::icon("pencil", 12., quiet)),
                );
                col = col.group(group);
            }
            if message.origin.as_deref() == Some("phone") {
                line = line.child(div().mb(px(4.)).mr(px(-4.)).child(phone::mark(ix, cx)));
            }
            col = col.child(line.child(bubble));
        }
        if pending == Some(Pending::WaitingForRunner) {
            col = col.child(
                div()
                    .mt(px(WAITING_NOTE_GAP))
                    .pr(px(4.))
                    .h(px(WAITING_NOTE_HEIGHT))
                    .text_size(px(size::SMALL))
                    .text_color(faint)
                    .child("Runner restarting. Sends when it's back."),
            );
        }
        let lift = self.send_lift(&row.id, &sent_text, pending, window, cx);
        let col = match lift {
            Some((fade, below)) => div()
                .relative()
                .top(px(below))
                .opacity(fade)
                .child(col)
                .into_any_element(),
            None => col.into_any_element(),
        };
        row_wrap(row, col)
    }

    /// Mike's words as selectable text, any web address in them a link in
    /// the reply's link colour that a click follows as a reply's link does
    /// (`follow_link`: the open gate, the browser Default, ⌘ for the
    /// browser). Its colour alone marks it, so the bubble's width is
    /// measured the same.
    pub(crate) fn bubble_words(
        &self,
        id: impl Into<ElementId>,
        text: String,
        row_id: &str,
        cx: &mut Context<Self>,
    ) -> SelectableText {
        let links = threadbear_core::chips::web_links(&text);
        let words = SelectableText::new(id, text);
        if links.is_empty() {
            return words;
        }
        let (weak, row_id) = (cx.weak_entity(), row_id.to_owned());
        words.links(
            links,
            style::link_text(cx),
            move |url, event, window, cx| {
                let command = event.modifiers.secondary(cx);
                let _ = weak.update(cx, |this, cx| {
                    this.follow_link(&url, &row_id, command, window, cx)
                });
            },
        )
    }

    /// A message just sent lifting off the composer into the thread: Return
    /// is the most-used thing in the app, so it's well under 200 ms and holds
    /// nothing up (`SendLift`; the mockup Mike picked, 13 Nov). Only one on
    /// its way now, not one queued behind a turn or from history. Its
    /// (opacity, distance below its place) while it rises.
    fn send_lift(
        &mut self,
        id: &str,
        text: &str,
        pending: Option<Pending>,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<(f32, f32)> {
        let reduce = cx.reduce_motion();
        let now = std::time::Instant::now();
        self.rows
            .lifts
            .retain(|_, at| threadbear_core::juice::send_lifting(now - *at, reduce));
        if pending == Some(Pending::Sending) && self.rows.lifted.insert(id.to_owned()) {
            self.rows.lifts.insert(text.to_owned(), now);
        }
        if pending.is_some_and(|p| p != Pending::Sending) {
            return None;
        }
        let at = *self.rows.lifts.get(text)?;
        window.request_animation_frame();
        Some(threadbear_core::juice::send_lift(now - at, reduce))
    }

    /// `runnerMessageText`: a centred quiet note saying the runner sent it,
    /// then the message itself.
    fn runner_note_row(&mut self, message: &UserMessage, cx: &mut Context<Self>) -> AnyElement {
        let faint = style::faint_text(cx);
        let quiet = style::quiet_text(cx);
        let (header, body) = (message.runner_header(), message.text.clone());
        let body = body.trim().to_owned();
        let col = v_flex()
            .pt(px(RUNNER_TOP))
            .pb(px(RUNNER_BOTTOM))
            .items_center()
            .child(
                div()
                    .text_size(px(size::SMALL))
                    .line_height(px(17.))
                    .text_color(faint)
                    .text_center()
                    .child(header),
            )
            .when(!body.is_empty(), |d| {
                d.child(
                    div()
                        .text_size(px(size::LABEL))
                        .line_height(px(19.))
                        .text_color(quiet)
                        .text_center()
                        .child(body),
                )
            });
        h_flex()
            .w_full()
            .px(px(SIDE_INSET))
            .justify_center()
            .child(div().w_full().max_w(px(MAX_CONTENT_WIDTH)).child(col))
            .into_any_element()
    }

    /// `agentMessageText`: another thread's agent wrote this, so a card on the
    /// left that can't pass for Mike's bubble, headed by that thread.
    fn agent_message_row(
        &mut self,
        ix: usize,
        row: &Row,
        header: &AgentHeader,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        // Its first line names the sending thread as a chip (chips.rs), and
        // thread ids in its words are chips too.
        let title = self.agent_header_line(&format!("agent-{ix}"), header, cx);
        self.message_card(ix, row, title, &header.body, cx)
    }

    /// A schedule's message: the same card, a clock with the schedule's name
    /// and when it runs on top, then its words as a reply's, so a code block
    /// is a code block (Mike, 20 Nov, from the phone's raw `[Scheduled: ...]`
    /// bubble). It was a centred note of plain text, which a check's output
    /// in a fence didn't survive.
    fn schedule_message_row(
        &mut self,
        ix: usize,
        row: &Row,
        message: &UserMessage,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (label, body) = match message.scheduled_header() {
            Some(h) => {
                let name = if h.title.is_empty() {
                    "Untitled".to_owned()
                } else {
                    h.title
                };
                (
                    if h.when_text.is_empty() {
                        name
                    } else {
                        format!("{name} \u{b7} {}", h.when_text)
                    },
                    h.body,
                )
            }
            None => ("Sent by a schedule".to_owned(), message.text.clone()),
        };
        let faint = style::faint_text(cx);
        let title = h_flex()
            .min_h(px(17.))
            .items_center()
            .text_size(px(size::SMALL))
            .line_height(px(17.))
            .text_color(faint)
            .child(
                div().flex_none().mr(px(3.)).child(
                    crate::icons::symbol("clock")
                        .size(px(size::SMALL))
                        .text_color(faint),
                ),
            )
            .child(div().min_w_0().truncate().child(label))
            .into_any_element();
        self.message_card(ix, row, title, &body, cx)
    }

    /// `agentMessageText`'s card: on the left so it can't pass for Mike's
    /// bubble, a quiet line saying who sent it, then the words as markdown.
    fn message_card(
        &mut self,
        ix: usize,
        row: &Row,
        title: AnyElement,
        body: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (card_bg, border) = (style::card_background(cx), style::card_border(cx));
        // Opened from its folded line: the top line folds it again.
        let title = match &row.content {
            RowContent::User(message) if self.message_folds(row, message) => {
                let (hover, faint_icon) = (style::hover_fill(cx), style::faint_icon(cx));
                h_flex()
                    .id(("fold-message", ix))
                    .role(Role::Button)
                    .aria_label("Fold to one line")
                    .mx(px(-4.))
                    .px(px(4.))
                    .rounded(px(4.))
                    .items_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .child(div().min_w_0().child(title))
                    .child(div().flex_none().ml(px(3.)).child(parts::icon(
                        "chevron.down",
                        11.,
                        faint_icon,
                    )))
                    .on_click(self.toggle_listener(row, cx))
                    .tip("Fold to one line")
                    .into_any_element()
            }
            _ => title,
        };
        let text = self.message_text(ix, row, body, cx);
        let card = v_flex()
            .p(px(CARD_PAD))
            .rounded(px(BUBBLE_RADIUS))
            .bg(card_bg)
            .border_1()
            .border_color(border)
            // 8 under the line when words follow it, as its paragraph spacing
            // is on the Mac: TextKit leaves a last paragraph's off.
            .child(div().when(text.is_some(), |d| d.mb(px(8.))).child(title))
            .when_some(text, |d, text| d.child(text));
        h_flex()
            .w_full()
            .px(px(SIDE_INSET))
            .justify_center()
            .child(
                div()
                    .w_full()
                    .max_w(px(MAX_CONTENT_WIDTH))
                    .pt(px(user_top()))
                    .pb(px(user_bottom()))
                    .child(card),
            )
            .into_any_element()
    }

    /// A message's words as a reply's: its pictures, thread chips, link
    /// marks and links' own menus. None when it has none.
    pub(crate) fn message_text(
        &mut self,
        ix: usize,
        row: &Row,
        body: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        // Its pictures as a reply's: another Mac's thread draws none from
        // this Mac, and only picture files are drawn (`markdown::pictures`).
        let body = markdown::pictures(body.trim(), self.summary.runner_id.is_none()).into_owned();
        let body = self.with_thread_chips(body, cx);
        let body = self.with_link_marks(body, cx);
        if body.is_empty() {
            return None;
        }
        let doc = self.markdown_state(&format!("agent-{ix}"), &body, cx);
        let text_style = self.reading_style(cx);
        // Its links' own menus and cards, as a reply's (reply_links.rs).
        let text = self
            .linked_text(&doc, &format!("agent-{ix}"), cx)
            .selectable(true)
            .style(text_style)
            .shared_code_block_highlighter(code_blocks(cx));
        let text = crate::shell_blocks::with_header(text, &body, &self.summary.id);
        let text = crate::reply_links::link_aware(text, ix, row, &self.summary.id, cx);
        Some(
            div()
                .text_size(px(size::BODY))
                .line_height(px(size::BODY_LINE))
                .child(text)
                .into_any_element(),
        )
    }

    /// A row's markdown, its links going to `link_clicked` (and from there
    /// through the open gate), never to the system's opener as gpui's own
    /// text view would send them.
    pub(crate) fn linked_text(
        &self,
        doc: &Entity<gpui_kit::base::TextViewState>,
        row_id: &str,
        cx: &mut Context<Self>,
    ) -> TextView {
        let weak = cx.weak_entity();
        let drafts = crate::draft_boxes::DraftBoxes {
            origin: self.origin(),
            thread: self.summary.id.clone(),
            cwd: self.summary.cwd.clone(),
            row: row_id.to_owned(),
        };
        let chips = crate::chips::ThreadChipPills {
            row: row_id.to_owned(),
        };
        let row_id = row_id.to_owned();
        let local = self.summary.runner_id.is_none();
        crate::open_gate::text_view(doc, self.origin(), &self.summary.cwd)
            .on_link_click(
                move |url: &SharedString, event: &ClickEvent, window: &mut Window, cx: &mut App| {
                    // Asked which link is under the pointer (reply_links.rs), or
                    // a right click, which is the link's menu: nothing to follow.
                    if crate::reply_links::noted_by_probe(url)
                        || !crate::reply_links::follows(event)
                    {
                        return;
                    }
                    // ⌘ (Control elsewhere) opens a file in its app and a page in
                    // the browser, whatever Default says.
                    let command = event.modifiers().secondary(cx);
                    let (url, row_id) = (url.to_string(), row_id.clone());
                    let _ = weak.update(cx, |this, cx| {
                        this.follow_link(&url, &row_id, command, window, cx)
                    });
                },
            )
            // `[title](button:<id>)` as a pill that presses it.
            // Only this thread's own buttons, pressed as this thread.
            .plugin(crate::reply_buttons::Pills {
                thread: self.summary.id.clone(),
            })
            // Pictures from files on this Mac, in this Mac's threads only
            // (`markdown::picture_source`).
            .image_source(move |uri| markdown::picture_source(uri, local))
            // A closed ```slack, ```email or ```draft fence as the draft's box.
            .plugin(drafts)
            // A thread's id as its chip (`with_thread_chips`).
            .plugin(chips)
            // The live mark before a link to another thread (`with_link_marks`).
            .plugin(crate::thread_link_marks::Marks)
            // A PR's state before a link to it (pr_view.rs).
            .plugin(crate::pr_view::PrMarks)
            // A closed ```mermaid or ```html fence as what it shows (rich_boxes.rs).
            .plugin(crate::rich_boxes::RichBoxes::default())
            // A live page's card (live_pages.rs).
            .plugin(crate::live_pages::Cards)
    }

    /// The reading column's text: markdown, selectable, links going where they
    /// go. `row.rs`'s `TextItem::text` is the whole reply so far; `prepare`
    /// escapes work links and `set_text` appends what's new.
    fn assistant_row(
        &mut self,
        ix: usize,
        row: &Row,
        item: &TextItem,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let local = self.summary.runner_id.is_none();
        // A link to a file that isn't here as its words (`dead_file_links`).
        // After `prepare`, which links paths in backticks: a dead one of those
        // goes back to plain code too.
        // A page shown in the reply as a live page's card (live_pages.rs), first.
        let text = if local {
            markdown::live_pages(&item.text)
        } else {
            std::borrow::Cow::Borrowed(item.text.as_str())
        };
        let source = markdown::dead_file_links(
            &markdown::prepare(&markdown::pictures(&text, local), &self.summary.id),
            local,
        )
        .into_owned();
        // Thread ids as chips (chips.rs), and a live mark before each link
        // to another thread (thread_link_marks.rs).
        let source = self.with_thread_chips(source, cx);
        let source = self.with_link_marks(source, cx);
        // A task's number as its pill (task_pills.rs).
        let tasks = self.task_pills(ix, cx);
        let source = if tasks.is_empty() || row.in_group {
            source
        } else {
            let (linked, named) = threadbear_core::task_mentions::with_task_links(&source, &|n| {
                tasks.contains_key(&n)
            });
            let linked = linked.into_owned();
            self.rows
                .task_receipts
                .mentioned
                .insert(ix, named.into_iter().collect());
            linked
        };
        let doc = self.markdown_state(&item.item_id, &source, cx);
        let text_style = self.reading_style(cx);
        let text_style = if row.in_group {
            text_style
        } else {
            text_style.with_reading_width(px(MAX_CONTENT_WIDTH))
        };
        let text = self
            .linked_text(&doc, &row.id, cx)
            .when(local, |text| text.plugin(markdown::pictures::Pictures))
            .plugin(crate::task_pills::Pills {
                row: row.id.clone(),
                tasks,
            })
            .selectable(true)
            .style(text_style)
            .shared_code_block_highlighter(code_blocks(cx));
        // Each code block's header bar: language, copy, and play on a ```bash
        // block (shell_blocks.rs).
        let text = crate::shell_blocks::with_header(text, &source, &self.summary.id);
        // TextKit leaves out the space over a text's first paragraph, so a
        // reply that opens with a heading starts without the heading's 6.
        let top = if markdown::starts_with_heading(&source) {
            ROW_TOP - 6.
        } else {
            ROW_TOP
        };
        // Its links' own menus and cards (reply_links.rs).
        let text = crate::reply_links::link_aware(text, ix, row, &self.summary.id, cx);
        let body = div()
            .w_full()
            .pt(px(top))
            .pb(px(10.))
            .text_size(px(size::BODY))
            .line_height(px(size::BODY_LINE))
            .text_color(style::label_text(cx))
            .child(text);
        if row.in_group {
            row_wrap(row, body)
        } else {
            wide_row_wrap(body)
        }
    }

    /// The plan an agent is working through (`planText`): a title and its
    /// steps, in a card.
    fn plan_row(&mut self, ix: usize, entries: &[PlanEntry], cx: &mut Context<Self>) -> AnyElement {
        let (card_bg, border, label) = (
            style::card_background(cx),
            style::card_border(cx),
            style::label_text(cx),
        );
        let card = v_flex()
            .mt(px(ROW_TOP + 2.))
            .mb(px(ROW_BOTTOM + 2.))
            .p(px(CARD_PAD))
            .rounded(px(10.))
            .bg(card_bg)
            .border_1()
            .border_color(border)
            .child(
                div()
                    .pb(px(8.))
                    .text_size(px(size::WORK))
                    .line_height(px(size::WORK_LINE))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(label)
                    .child(PlanSummary::title(entries)),
            )
            .child(plan_steps(ix, entries, cx));
        h_flex()
            .w_full()
            .px(px(SIDE_INSET))
            .justify_center()
            .child(div().w_full().max_w(px(MAX_CONTENT_WIDTH)).child(card))
            .into_any_element()
    }

    /// `footerText`: how long it took, what it cost and how long ago it was
    /// sent; a failure the runner doesn't explain says why after it.
    fn footer_row(
        &mut self,
        row: &Row,
        done: &TurnCompletion,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let failed = done.outcome == TurnOutcome::Failed;
        let color = if failed {
            style::failed_text(cx)
        } else {
            style::faint_text(cx)
        };
        // "3 days ago" (Mike, 19 Dec 2026), redrawn each minute while a footer
        // is on screen so it keeps up.
        let sent = row.at.as_deref().and_then(threadbear_core::inbox::parse_ms);
        let age = sent.map(|ms| threadbear_core::context_breakdown::age(ms, crate::now_ms()));
        self.ensure_age_ticking(sent.is_some(), cx);
        // When it was sent, and the tokens broken out with what they'd cost
        // at API prices, over the words only (`footerTip`).
        let words = div().truncate().child(footer_text(done, age.as_deref()));
        let tip: Vec<String> = sent
            .and_then(sent_words)
            .into_iter()
            .chain(TurnTokens::from_usage(done.usage.as_ref()).map(|t| t.tip(done.cost_usd)))
            .collect();
        let words: AnyElement = if tip.is_empty() {
            words.into_any_element()
        } else {
            crate::highlights::tipped_as(
                div()
                    .id(SharedString::from(format!("footer-{}", done.turn_id)))
                    .min_w_0()
                    .child(words),
                tip.join("\n"),
                gpui_kit::Role::GenericContainer,
            )
            .into_any_element()
        };
        h_flex()
            .w_full()
            .px(px(SIDE_INSET))
            .justify_center()
            .child(
                div()
                    .w_full()
                    .max_w(px(MAX_CONTENT_WIDTH))
                    .h(px(FOOTER_HEIGHT))
                    .flex()
                    .items_center()
                    .text_size(px(size::SMALL))
                    .text_color(color)
                    .child(words),
            )
            .into_any_element()
    }

    /// A failed turn's message in its pink box, and what to do about it when
    /// the runner said why.
    fn error_row(
        &mut self,
        message: &str,
        kind: Option<TurnErrorKind>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (bg, failed, quiet) = (
            style::error_background(cx),
            style::failed_text(cx),
            style::quiet_text(cx),
        );
        let advice = kind.and_then(error_advice);
        let box_ = v_flex()
            .mt(px(ROW_TOP))
            .mb(px(ROW_BOTTOM))
            .p(px(BOX_PAD))
            .rounded(px(10.))
            .bg(bg)
            .child(
                div()
                    .text_size(px(size::BODY))
                    .line_height(px(size::BODY_LINE))
                    .text_color(failed)
                    .child(message.to_owned()),
            )
            .when_some(advice, |d, advice| {
                d.child(
                    div()
                        .text_size(px(size::DETAIL))
                        .line_height(px(19.))
                        .text_color(quiet)
                        .child(advice),
                )
            });
        h_flex()
            .w_full()
            .px(px(SIDE_INSET))
            .justify_center()
            .child(div().w_full().max_w(px(MAX_CONTENT_WIDTH)).child(box_))
            .into_any_element()
    }

    pub(crate) fn spinner(&self, side: f32, cx: &App) -> crate::spinner::Spinner {
        let color = style::quiet_text(cx);
        crate::spinner::Spinner::new()
            .with_size(px(side))
            .color(color)
    }

    /// The reading column's text style, one per appearance (see `reading_style`).
    pub(crate) fn reading_style(
        &mut self,
        cx: &mut Context<Self>,
    ) -> gpui_kit::base::TextViewStyle {
        let key = crate::style::reading_style_key(cx);
        match &self.rows.reading_style {
            Some((k, style)) if *k == key => style.clone(),
            _ => {
                let built = markdown::reading_style(cx);
                self.rows.reading_style = Some((key, built.clone()));
                built
            }
        }
    }

    /// The open card (Needs you / Decision or Done) at the bottom of the
    /// transcript: scrolls naturally with the thread instead of pinning over
    /// the composer (the composer shows a slim sticky jump bar once this row
    /// scrolls out of view).
    fn open_asks_row(
        &mut self,
        row: &Row,
        asks: &threadbear_core::reducer::AsksCard,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if asks.is_done() && crate::composer_card::done_card_empty_for(&self.summary, asks) {
            return div().into_any_element();
        }
        let origin = if self.summary.is_remote() {
            crate::open_gate::Origin::OtherMac
        } else {
            crate::open_gate::Origin::ThisMac
        };
        let cwd = self.summary.cwd.clone();
        let hides_done_archive = self.summary.hides_done_archive();
        let is_archived = self.summary.is_archived();
        let mut link_cards = HashMap::new();
        if !asks.is_done() {
            // Pre-build any hovered link peek card while we hold `&self`, so the
            // composer never reads back into this pane while it is being updated.
            let home = crate::files::home_dir();
            for (a, ask) in asks.asks.iter().enumerate() {
                for (n, link) in ask.links.iter().enumerate() {
                    let Some(target) = link.target(&home) else {
                        continue;
                    };
                    if !crate::reply_links::has_card(&target) {
                        continue;
                    }
                    let key = format!("ask-link:{}:{a}:{n}", self.summary.id);
                    if crate::chips::card_shown(&key, crate::chips::SLOWER) {
                        if let Some(card) = self.ask_link_card(&link.title, &target, cx) {
                            link_cards.insert((link.title.clone(), target), card);
                        }
                    }
                }
            }
        }
        // The thread's tasks, for a `#N` in a done card's row, read here as
        // the card can't read this pane while it's being drawn.
        let tasks = if asks.is_done() {
            self.task_pills(usize::MAX, cx)
        } else {
            Default::default()
        };
        let body = self.composer.update(cx, |composer, cx| {
            composer.render_transcript_open_card(
                asks,
                origin,
                cwd,
                hides_done_archive,
                is_archived,
                link_cards,
                tasks,
                window,
                cx,
            )
        });
        let accent = if !asks.is_done() {
            Some(style::needs_you(cx))
        } else if !asks.still_running()
            && !crate::composer_card::done_heading_dropped_for(&self.summary)
            && !self.summary.waiting_on_work()
        {
            Some(style::tick_green(cx))
        } else {
            None
        };
        cards::card_row(row, cards::card_frame(body, accent, cx))
    }

    /// A closed card left in the transcript (`asksText` once `isOpen` is
    /// false): quiet, as nothing waits on it now. A done card is one grey
    /// "✓ Done" line with Archive at its right (`doneText`); a card of asks
    /// is a grey "Needed you" over the asks, numbered when there are several.
    /// Every finished turn leaves a done card, so this is on screen all day:
    /// it used to be a bold "Done" over every old follow-up (13 Nov audit).
    fn asks_row(
        &mut self,
        ix: usize,
        asks: &threadbear_core::reducer::AsksCard,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        use crate::composer_card::{card_button, metrics, ButtonLook};
        let (card_bg, border, secondary) = (
            style::card_background(cx),
            style::card_border(cx),
            style::secondary_label(cx),
        );
        let title = |words: &'static str| {
            div()
                .text_size(px(size::CARD_TITLE))
                .font_weight(FontWeight::MEDIUM)
                .text_color(secondary)
                .child(words)
        };
        let mut body = v_flex().w_full();
        if asks.is_done() {
            // This transcript's thread, which in a panel of its own isn't
            // the main panel's.
            let (app, id) = (self.app.clone(), self.summary.id.clone());
            let archive_words =
                crate::composer_card::done_archive_words(self.summary.is_archived());
            let archive_tip = match app.upgrade().and_then(|a| {
                a.read(cx)
                    .shortcut_display(threadbear_core::shortcuts::ShortcutCommand::Archive)
            }) {
                Some(key) => format!("{} ({key})", archive_words.1),
                None => archive_words.1.to_owned(),
            };
            body = body.child(
                h_flex()
                    .w_full()
                    .h(px(metrics::PAGED_HEADING))
                    .justify_between()
                    .child(
                        h_flex()
                            .items_center()
                            .gap(px(2.5))
                            .child(
                                crate::icons::tall_checkmark()
                                    .with_size(px(16.))
                                    .text_color(style::tick_green(cx)),
                            )
                            .child(title("Done")),
                    )
                    .child(
                        card_button(
                            ("past-done-archive", ix),
                            archive_words.0,
                            ButtonLook::Plain,
                            archive_tip,
                            cx,
                        )
                        .on_click(move |_ev, window, cx| {
                            if let Some(app) = app.upgrade() {
                                let id = id.clone();
                                app.update(cx, |app, cx| app.toggle_archive_of(id, window, cx));
                            }
                        }),
                    ),
            );
        } else {
            body = body.child(
                div()
                    .h(px(size::WORK_LINE))
                    .flex()
                    .items_center()
                    .child(title("Needed you")),
            );
            let numbered = asks.asks.len() > 1;
            for (n, ask) in asks.asks.iter().enumerate() {
                let action = threadbear_core::sidebar::preview_plain(&ask.action);
                let words = if numbered {
                    format!("{}  {action}", n + 1)
                } else {
                    action
                };
                body = body.child(
                    div()
                        .mt(px(metrics::ASK_BEFORE))
                        .text_size(px(size::BODY))
                        .line_height(px(size::BODY_LINE))
                        .text_color(secondary)
                        .child(words),
                );
            }
        }
        let card = div()
            .mt(px(ROW_TOP + 2.))
            .mb(px(ROW_BOTTOM + 2.))
            .px(px(CARD_PAD))
            .py(px(CARD_PAD - 2.))
            .rounded(px(10.))
            .bg(card_bg)
            .border_1()
            .border_color(border)
            .child(body);
        h_flex()
            .w_full()
            .px(px(SIDE_INSET))
            .justify_center()
            .child(div().w_full().max_w(px(MAX_CONTENT_WIDTH)).child(card))
            .into_any_element()
    }
}

/// The widest line `text` makes wrapped at `max`, in the bubble's font, as
/// (its ink, its span): the ink stops at the last letter, the span takes in a
/// wrapped line's trailing space. Shaped and wrapped as GPUI's own text is,
/// so text given the span wraps where it was measured.
fn widest_line(text: &str, max: Pixels, window: &Window) -> (Pixels, Pixels) {
    let style = window.text_style();
    let run = TextRun {
        len: text.len(),
        font: style.font(),
        color: style.color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let Ok(lines) = window.text_system().shape_text(
        text.to_owned().into(),
        px(size::BODY),
        &[run],
        Some(max),
        None,
    ) else {
        return (max, max);
    };
    let (mut ink, mut span) = (Pixels::ZERO, Pixels::ZERO);
    for line in &lines {
        let layout = &line.unwrapped_layout;
        let glyphs: Vec<(Pixels, usize)> = layout
            .runs
            .iter()
            .flat_map(|r| r.glyphs.iter().map(|g| (g.position.x, g.index)))
            .collect();
        let mut run_starts = Vec::with_capacity(layout.runs.len());
        let mut total = 0;
        for r in &layout.runs {
            run_starts.push(total);
            total += r.glyphs.len();
        }
        // Each wrapped line's first glyph: a boundary's glyph starts the next.
        let mut starts = vec![0];
        starts.extend(
            line.wrap_boundaries
                .iter()
                .map(|b| run_starts[b.run_ix] + b.glyph_ix),
        );
        starts.push(glyphs.len());
        let source = line.text.as_ref();
        for pair in starts.windows(2) {
            let (first, end) = (pair[0], pair[1]);
            if first >= end {
                continue;
            }
            let x0 = glyphs[first].0;
            let right = |g: usize| {
                if g + 1 < glyphs.len() {
                    glyphs[g + 1].0
                } else {
                    layout.width
                }
            };
            span = span.max(right(end - 1) - x0);
            if let Some(last) = (first..end).rev().find(|&g| {
                source
                    .get(glyphs[g].1..)
                    .and_then(|s| s.chars().next())
                    .is_some_and(|c| !c.is_whitespace())
            }) {
                ink = ink.max(right(last) - x0);
            }
        }
    }
    (ink.min(max), span.min(max).max(ink.min(max)))
}

/// The left mark's box, as tall as the bubble's last line.
fn mark_box() -> Div {
    div().size(px(22.)).flex().items_center().justify_center()
}

/// The reading column, centred, with an open group's items indented
/// (`RowMetrics.column`).
pub(crate) fn row_wrap(row: &Row, inner: impl IntoElement) -> AnyElement {
    h_flex()
        .w_full()
        .px(px(SIDE_INSET))
        .justify_center()
        .child(
            div()
                .w_full()
                .min_w_0()
                .max_w(px(MAX_CONTENT_WIDTH))
                .when(row.in_group, |d| d.pl(px(GROUP_INDENT)))
                .child(inner),
        )
        .into_any_element()
}

/// Wider container for top-level replies so wide tables and wide Mermaid
/// diagrams can break out symmetrically past `MAX_CONTENT_WIDTH`, while prose
/// stays centred inside `reading_width`.
fn wide_row_wrap(inner: impl IntoElement) -> AnyElement {
    h_flex()
        .w_full()
        .px(px(SIDE_INSET))
        .justify_center()
        .child(
            div()
                .w_full()
                .min_w_0()
                .max_w(px(MAX_WIDE_WIDTH))
                .child(inner),
        )
        .into_any_element()
}

/// What a message that answered asks or a review draws (`userWords`): each
/// question with its answer, then what he wrote under them. None for any
/// other message, and for text that doesn't start with its answers, which is
/// shown as it is. His words used to be dropped (thread 3fdaaeec, 12 Nov).
pub(crate) struct AnsweredWords {
    pub lines: Vec<(String, String)>,
    pub review: bool,
    pub extra: String,
}

pub(crate) fn answered_words(message: &UserMessage) -> Option<AnsweredWords> {
    if let Some(review) = &message.review {
        return Some(AnsweredWords {
            lines: review
                .lines
                .iter()
                .map(|l| (l.label.clone(), l.text.clone()))
                .collect(),
            extra: String::new(),
            review: true,
        });
    }
    let extra = threadbear_core::composer::answers_extra(&message.text, &message.answers)?;
    Some(AnsweredWords {
        lines: message
            .answers
            .iter()
            .map(|a| (a.action.clone(), a.answer.clone()))
            .collect(),
        extra,
        review: false,
    })
}

/// The body of a message that answered asks or a review (`userWords`): each
/// question small and quiet, its answer as his own words, then the rest.
fn answers_body(ix: usize, words: &AnsweredWords, cx: &App) -> Div {
    let question = style::secondary_label(cx);
    let AnsweredWords {
        lines,
        extra,
        review,
    } = words;
    let mut body = v_flex().gap(px(8.));
    for (i, (label, text)) in lines.iter().enumerate() {
        let heading = h_flex()
            .items_center()
            .gap(px(4.))
            .text_size(px(size::SMALL))
            .line_height(px(18.))
            .text_color(question)
            .when(*review && i == 0, |d| {
                d.child(
                    div()
                        .id(("review-answer", ix))
                        .tip("Review")
                        .child(parts::icon("rectangle.on.rectangle", size::SMALL, question)),
                )
            })
            // A long question wraps inside the bubble: as a bare row child its
            // text kept its one-line width and ran out past the bubble's edge
            // (Mike, 15 Nov), while the short answer under it set nothing.
            .child(div().flex_1().min_w_0().child(label.clone()));
        body = body.child(
            v_flex()
                .when(!label.is_empty() || (*review && i == 0), |d| {
                    d.child(heading)
                })
                .child(SelectableText::new(
                    ("answer-text", ix * 1000 + i),
                    text.clone(),
                )),
        );
    }
    if !extra.is_empty() {
        body = body.child(SelectableText::new(("answer-extra", ix), extra.to_owned()));
    }
    body
}

pub(crate) fn plan_steps(ix: usize, entries: &[PlanEntry], cx: &App) -> Div {
    let (added, accent, faint, label, secondary) = (
        style::added_text(cx),
        style::control_accent(cx),
        style::faint_text(cx),
        style::label_text(cx),
        style::secondary_label(cx),
    );
    let mut col = v_flex()
        .gap(px(4.))
        .text_size(px(size::BODY))
        .line_height(px(22.));
    for (i, entry) in entries.iter().enumerate() {
        let (mark, color, text_color): (&str, Hsla, Hsla) = match entry.status {
            PlanStatus::Completed => ("✓", added, secondary),
            PlanStatus::InProgress => ("●", accent, label),
            PlanStatus::Pending => ("○", faint, label),
        };
        col = col.child(
            h_flex()
                .items_start()
                .child(div().flex_none().w(px(24.)).text_color(color).child(mark))
                .child(
                    div()
                        .id(("plan-step", ix * 1000 + i))
                        .flex_1()
                        .min_w_0()
                        .text_color(text_color)
                        .when(entry.status == PlanStatus::Completed, |d| d.line_through())
                        .child(entry.text.clone()),
                ),
        );
    }
    col
}

/// `RowRenderer.errorAdvice`.
fn error_advice(kind: TurnErrorKind) -> Option<&'static str> {
    match kind {
        TurnErrorKind::ContextWindow => {
            Some("The conversation is too long for this model. Start a new thread to carry on.")
        }
        TurnErrorKind::Auth => {
            Some("Its login was refused. Sign in again from the line above, then send again.")
        }
        TurnErrorKind::Network => Some(
            "The internet dropped. This thread carries on by itself once the connection is back.",
        ),
        TurnErrorKind::UsageLimit => None,
    }
}

/// The footer's tooltip line for when a reply was sent:
/// "Sent Wed 16 Dec 2026, 2:05 pm".
fn sent_words(ms: i64) -> Option<String> {
    use threadbear_core::chrono::{Local, TimeZone as _};
    let when = Local.timestamp_millis_opt(ms).single()?;
    let clock = if style::uses_24_hour_clock() {
        "%H:%M"
    } else {
        "%-I:%M %P"
    };
    Some(format!(
        "Sent {}, {}",
        when.format("%a %-d %b %Y"),
        when.format(clock)
    ))
}

/// `footerText`: "12s · 1.7k out · 381k in · 3 days ago".
fn footer_text(done: &TurnCompletion, age: Option<&str>) -> String {
    let mut parts = vec![match done.outcome {
        TurnOutcome::Completed => duration(done.duration_ms),
        TurnOutcome::Interrupted => format!("Stopped after {}", duration(done.duration_ms)),
        TurnOutcome::Failed => format!("Failed after {}", duration(done.duration_ms)),
    }];
    if let Some(tokens) = TurnTokens::from_usage(done.usage.as_ref()) {
        parts.push(format!(
            "{} out · {} in",
            short_tokens(tokens.output),
            short_tokens(tokens.read())
        ));
    } else if let Some(cost) = cost_text(done.cost_usd) {
        parts.push(cost);
    }
    parts.extend(age.map(str::to_owned));
    let mut text = parts.join(" · ");
    if let Some(error) = done
        .error
        .as_deref()
        .filter(|e| !e.is_empty() && done.error_kind.is_none())
    {
        text.push_str(": ");
        text.push_str(error.lines().next().unwrap_or(""));
    }
    text
}

/// How long a lit step stays lit, its fade included (`light`: 2.5 s, then 0.8).
pub(crate) const LIGHT_TIME: std::time::Duration = std::time::Duration::from_millis(3300);

/// What a code block's highlighter is.
type CodeHighlighter = std::sync::Arc<gpui_kit::component::text::SharedCodeBlockHighlighter>;

/// The transcript's code blocks, coloured by their fence's language with the
/// theme's syntax colours, as the file preview colours a file (Mike, 24 Nov:
/// "code snippets like this aren't syntax highlighted"). A fence with no
/// language, or one syntect doesn't know, stays plain.
///
/// The same one every frame for a theme, never a new closure: the kit
/// compares highlighters by pointer, and a new one tells it the text is
/// reflowing, so it keeps the selection it had through it and doesn't take a
/// new one. With a new closure every render, a Shift-click's selection (or
/// any made while the pane redrew) was neither drawn nor copied (12 Nov; the
/// bar over words with nothing highlighted in Mike's recording).
///
/// Coloured off the main thread (code_colours.rs): done during layout, a
/// long block's colours made a 60 ms frame each time it scrolled into view.
pub(crate) fn code_blocks(cx: &gpui_kit::App) -> CodeHighlighter {
    use gpui_kit::component::ActiveTheme as _;
    crate::code_colours::highlighter(&cx.theme().highlight_theme, cx)
}

impl crate::thread::ThreadPane {
    /// The pictures of the last row with at least `count` of them, for
    /// scripts (the `tile` command presses one of them).
    #[cfg(feature = "automation")]
    pub(crate) fn last_row_images(
        &self,
        count: usize,
    ) -> Result<Vec<threadbear_core::reducer::ImageRef>, String> {
        self.feed
            .model()
            .rows()
            .iter()
            .rev()
            .find_map(|row| match &row.content {
                RowContent::Images { images, .. } if images.len() >= count.max(1) => {
                    Some(images.clone())
                }
                RowContent::User(message) if message.images.len() >= count.max(1) => {
                    Some(message.images.clone())
                }
                _ => None,
            })
            .ok_or_else(|| format!("no row of {count} pictures in this thread"))
    }
}

#[cfg(test)]
mod footer_tests {
    use super::footer_text;
    use threadbear_core::reducer::TurnCompletion;

    /// How long ago it was sent goes on the end, after the tokens.
    #[test]
    fn the_footer_ends_with_how_long_ago() {
        let done = TurnCompletion {
            duration_ms: 12_000.,
            usage: Some(serde_json::json!({"inputTokens": 381_000, "outputTokens": 1_700})),
            ..TurnCompletion::default()
        };
        assert_eq!(
            footer_text(&done, Some("3 days ago")),
            "12s · 1.7k out · 381k in · 3 days ago"
        );
        assert_eq!(footer_text(&done, None), "12s · 1.7k out · 381k in");
    }
}

#[cfg(test)]
mod highlighter_tests {
    use gpui_kit::component::highlighter::HighlightTheme;
    use gpui_kit::component::text::shared_code_block_highlighter;

    /// The kit takes a different highlighter for a reflow, which keeps the old
    /// selection over a new one: a Shift-click in a reply showed and copied
    /// nothing whenever the pane redrew (proven with the kit's own logs and
    /// the real pointer, features/tools/real-select.ts, 12 Nov).
    #[test]
    fn the_transcript_hands_over_the_same_highlighter_every_time() {
        let theme = HighlightTheme::default_dark();
        assert!(std::sync::Arc::ptr_eq(
            &shared_code_block_highlighter(&theme),
            &shared_code_block_highlighter(&theme)
        ));
    }

    /// A ```ts fence in a reply is coloured; one with no language isn't.
    #[test]
    fn a_fence_with_a_language_is_coloured() {
        use gpui_kit::base::text::CodeBlock;
        let highlight = shared_code_block_highlighter(&HighlightTheme::default_dark());
        let code = "const added = labels.filter((l) => !old.includes(l));";
        assert!(!highlight(&CodeBlock::from_code(code, Some("ts"))).is_empty());
        assert!(highlight(&CodeBlock::from_code(code, None::<&str>)).is_empty());
    }
}

/// A selection from one of Mike's messages (plain selectable text) on into
/// a reply (the kit's text view) copies the words of both. (The Swift app
/// can't select across rows: each is a text view of its own.)
#[cfg(all(test, feature = "automation"))]
mod across_tests {
    use gpui_kit::base::{SelectableText, TextSelection, TextViewState};
    use gpui_kit::prelude::*;
    use gpui_kit::test::{TestEventExt as _, TestWindowExt as _};
    // By name: a glob of the kit would bring its `test` over the one the
    // test macro's own expansion uses.
    use gpui_kit::{
        div, point, px, size, Bounds, Entity, MouseButton, Point, TestAppContext, Window,
        WindowBounds, WindowOptions,
    };

    struct Thread {
        reply: Entity<TextViewState>,
    }

    impl Render for Thread {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            div()
                .size_full()
                .child(div().w(px(320.)).child(SelectableText::new(
                    ("user-text", 0usize),
                    "Where do things stand",
                )))
                .child(
                    div().w(px(320.)).child(
                        crate::open_gate::text_view(
                            &self.reply,
                            crate::open_gate::Origin::ThisMac,
                            "",
                        )
                        .selectable(true)
                        .shared_code_block_highlighter(super::code_blocks(cx)),
                    ),
                )
        }
    }

    #[gpui_kit::test]
    fn a_drag_from_a_message_into_a_reply_copies_both(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let window = cx.update(|cx| {
            let bounds = Bounds {
                origin: Point::default(),
                size: size(px(400.), px(300.)),
            };
            let options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                ..Default::default()
            };
            gpui_kit::open_window(options, cx, |_, cx| {
                cx.new(|cx| Thread {
                    reply: cx.new(|cx| TextViewState::markdown("Here is the answer", cx)),
                })
            })
            .expect("a test window")
            .0
        });
        let selected = cx
            .update_window(window, |_, window, cx| {
                window.render_frame(cx);
                let line = |words: &str, window: &Window| {
                    gpui_kit::base::test_support::texts(window)
                        .into_iter()
                        .find(|t| t.visible() && t.text().starts_with(words))
                        .unwrap_or_else(|| panic!("no {words:?} drawn"))
                        .bounds()
                };
                // The message's plain text isn't in the kit's list of texts:
                // it's the window's first line, above the reply.
                let reply = line("Here", window);
                let (from, to) = (
                    point(px(1.), reply.top() / 2.),
                    point(reply.right() - px(1.), reply.center().y),
                );
                window.pointer_move(from, None, cx);
                window.pointer_down(from, MouseButton::Left, cx);
                window.pointer_move(to, Some(MouseButton::Left), cx);
                window.pointer_up(to, MouseButton::Left, cx);
                window.render_frame(cx);
                TextSelection::selected_text(window, cx)
            })
            .expect("the test window");
        assert_eq!(selected.trim(), "Where do things stand\nHere is the answer");
    }
}

#[cfg(test)]
mod scroll_memory_tests {
    use super::{decode_memories, encode_memories, ScrollMemory};
    use std::collections::HashMap;

    #[test]
    fn a_restart_keeps_each_threads_place_but_not_the_ones_at_their_end() {
        let mut all = HashMap::new();
        all.insert(
            "t1".to_owned(),
            ScrollMemory {
                pinned: false,
                anchor_id: Some("row-9".into()),
                offset: -42.5,
            },
        );
        all.insert(
            "t2".to_owned(),
            ScrollMemory {
                pinned: true,
                anchor_id: None,
                offset: 0.,
            },
        );
        let saved = encode_memories(&all);
        assert_eq!(
            saved,
            serde_json::json!({ "t1": { "anchor": "row-9", "offset": -42.5 } })
        );
        let back = decode_memories(&saved);
        assert_eq!(back.len(), 1);
        assert_eq!(
            (
                back[0].0.as_str(),
                back[0].1.anchor_id.as_deref(),
                back[0].1.offset,
                back[0].1.pinned
            ),
            ("t1", Some("row-9"), -42.5, false)
        );
        // What an older build saved, or nothing at all, puts nothing back.
        assert!(decode_memories(&serde_json::Value::Null).is_empty());
        assert!(decode_memories(&serde_json::json!({ "t3": { "offset": 4 } })).is_empty());
    }

    #[test]
    fn a_handovers_go_carries_threads_at_their_end_too() {
        let live = vec![
            (
                "t1".to_owned(),
                ScrollMemory {
                    pinned: false,
                    anchor_id: Some("r".into()),
                    offset: 3.,
                },
            ),
            (
                "t2".to_owned(),
                ScrollMemory {
                    pinned: true,
                    anchor_id: None,
                    offset: 0.,
                },
            ),
        ];
        let mut back = super::decode_live_scroll(&super::live_scroll_json(&live));
        back.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(
            back.iter()
                .map(|(id, m)| (id.as_str(), m.pinned, m.anchor_id.clone()))
                .collect::<Vec<_>>(),
            vec![("t1", false, Some("r".to_owned())), ("t2", true, None)]
        );
    }
}

/// The narrowest a bubble with edited drafts gets, so a chip fits under
/// "Send it".
const EDITED_DRAFTS_MIN: f32 = 240.;

impl ThreadPane {
    /// His changed drafts under his words (`split_edited`): a chip each, as
    /// the box showed before he sent them, with Show to read the draft he
    /// sent, drawn line for line in a box as a reply's draft is.
    fn edited_drafts(
        &mut self,
        ix: usize,
        row_id: &str,
        drafts: &[threadbear_core::draft_block::DraftBlock],
        after_words: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        use gpui_kit::base::TestSupportExt as _;
        let (label, secondary, accent) = (
            style::label_text(cx),
            style::secondary_label(cx),
            style::accent(cx),
        );
        let mut col = v_flex()
            .gap(px(6.))
            .items_start()
            .when(after_words, |d| d.mt(px(8.)));
        for (n, draft) in drafts.iter().enumerate() {
            let key = format!("{row_id}-{n}");
            let (row, toggled) = (row_id.to_owned(), key.clone());
            let shown = self.rows.shown_drafts.contains(&key);
            let tip = if shown {
                "Hide the draft you sent"
            } else {
                "Show the draft you sent"
            };
            let toggle = div()
                .id(("edited-draft-show", ix * 100 + n))
                .test_support()
                .role(Role::Button)
                .aria_label(tip)
                .cursor_pointer()
                .text_color(accent)
                .child(if shown { "Hide" } else { "Show" })
                .tip(tip)
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if !this.rows.shown_drafts.remove(&toggled) {
                        this.rows.shown_drafts.insert(toggled.clone());
                    }
                    // The row's height changes: the list measures it again.
                    if let Some(i) = this.feed.model().index_of(&row) {
                        this.scroller
                            .update(cx, |s, cx| s.remeasure_items(i..i + 1, cx));
                    }
                    cx.notify();
                }));
            col = col.child(
                crate::composer_drafts::chip_frame(("edited-draft", ix * 100 + n), cx)
                    .tip(crate::composer_drafts::SENT_TIP)
                    .child(crate::composer_drafts::kind_icon(draft.kind, secondary))
                    .child(div().text_color(label).child(draft.kind.edited_label()))
                    .child(toggle),
            );
            if shown {
                let words = crate::draft_boxes::sent_draft(
                    &key,
                    draft,
                    self.origin(),
                    self.summary.cwd.clone(),
                    window,
                    cx,
                );
                col = col.child(
                    div()
                        .w_full()
                        .px(px(10.))
                        .py(px(8.))
                        .rounded(px(8.))
                        .bg(style::code_background(cx))
                        .border(gpui_kit::px(0.5))
                        .border_color(style::card_border(cx))
                        .text_size(px(size::BODY))
                        .line_height(px(size::BODY_LINE))
                        .child(words),
                );
            }
        }
        col.into_any_element()
    }
}
