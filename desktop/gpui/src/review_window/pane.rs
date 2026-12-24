// A design review beside its thread: the review's card, a `review:` link, or
// the pending reviews bar opens it as a tab in the pane on the right. One
// option at a time, its pictures, pages, clips and sounds one under the other
// with the agent's notes under each; along the bottom, in line with the
// message box, a small picture of every option to flick between and tick.
// A review whose options have two questions or more has the
// answer tray there instead: a row for each question, a note and its own
// Send, and its picks never go on the message box.
//
// On macOS 14+ the option's page runs in the sealed WKWebView
// (`html_canvas.rs`, `web/src/review-pane-host.tsx`) so live HTML pages,
// clips, sounds and SVG marks render inline. On Windows and Linux (and older
// macOS), `pane/native_body.rs` renders the same stacked shots, hand-drawn agent
// marks, hover-linked notes and visible-shot tracking directly in GPUI.
//
// What ties it to the thread is in the message box (composer.rs): the ticks
// show over it as chips and Send sends them with its words as the review's
// answer (`reviews.respond`), and a chip says which option and shot is on
// show, which the next message carries a line about, as the Storybook chip
// does (story_chip.rs).
mod native_body;
use super::{queued_answer, reviews, riding_out, write_drafts};
use crate::app::Threadbear;
use crate::call;
use crate::composer::{Composer, RestoreDraft};
use crate::highlights::{icon, palette, tipped, tipped_as};
use crate::spinner::Spinner;
use crate::style::{self, px, size};
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use native_body::NativeBodyState;
use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;
use threadbear_client::runner::Client;
use threadbear_core::reducer::{DesignReview, ImageRef, ReviewDraft, ReviewOption};
use threadbear_core::review::{self as rules, QuestionAction, ReviewSession};

/// The panel's id in the dock: one for each thread, showing its review.
const PANEL_PREFIX: &str = "threadbear.review:";

/// How wide the pane opens for a review, and what that leaves the transcript
/// and the threads list: half the dock, clamped between `PANE_MIN_WIDTH` and
/// `PANE_MAX_WIDTH` (at 100% zoom). A page is laid out 1024 wide and scaled
/// down to it, so a fixed 700 pt floor barely budged on wide monitors; half
/// the dock gives real room on laptops, desktops and ultrawides alike without
/// stretching past `PANE_MAX_WIDTH` or crushing the thread.
const PANE_SHARE: f32 = 0.5;
const PANE_MIN_WIDTH: f32 = 700.;
const PANE_MAX_WIDTH: f32 = 1400.;
const PANE_KEEPS: f32 = 400.;
const THREADS_KEEPS: f32 = 200.;

fn review_pane_target_width(dock_width: f32, min_width: f32, max_width: f32) -> f32 {
    let cap = max_width.max(min_width);
    (dock_width.max(0.) * PANE_SHARE).clamp(min_width, cap)
}

/// An option's small picture on the strip: at least this wide (they share
/// the strip's width, and scroll sideways when there are too many), and
/// this tall.
const THUMB: (f32, f32) = (112., 80.);

/// An option's picture on the answer tray (Mike's pick, 21 Dec; the
/// sketch's 66 pt ones were too small to hit, so half as big again, the
/// same shape), the pick ring on its corner and the clickable square
/// round it, and its question's words beside the row.
const TRAY_THUMB: (f32, f32) = (108., 56.);
/// The narrowest a tray picture gets, in a narrow pane (CI's are about
/// 300 pt), so the first two still show with their rings.
const TRAY_THUMB_MIN_WIDTH: f32 = 64.;
const TRAY_TICK: f32 = 22.;
const TRAY_TICK_HIT: f32 = 34.;
const TRAY_LABEL_WIDTH: f32 = 96.;
const TRAY_LABEL_MIN_WIDTH: f32 = 48.;
const TRAY_THUMB_GAP: f32 = 6.;
/// What a tray row takes besides its pictures, at its narrowest: the
/// tray's margins and padding, the row's, the label at its least, the
/// gaps, and the ⋯ menu.
const TRAY_ROW_FIXED: f32 =
    2. * style::COMPOSER_PADDING + 12. + 16. + TRAY_LABEL_MIN_WIDTH + 12. + 36.;

/// How big a tray picture is in a pane this wide: full size while two fit
/// beside the label at its least, else as narrow as it takes, down to
/// `TRAY_THUMB_MIN_WIDTH`, the same shape. 0 (not drawn yet) is full size.
fn tray_thumb_size(pane_width: f32) -> (f32, f32) {
    let room = (pane_width - TRAY_ROW_FIXED - TRAY_THUMB_GAP) / 2.;
    let w = if pane_width <= 0. {
        TRAY_THUMB.0
    } else {
        room.clamp(TRAY_THUMB_MIN_WIDTH, TRAY_THUMB.0)
    };
    (w, (w * TRAY_THUMB.1 / TRAY_THUMB.0).round())
}
const NOTE_PLACEHOLDER: &str = "Add a note for the agent…";
const NOTE_TIP: &str = "A note for the agent, sent with your answers";
pub(crate) const TRAY_SEND_TIP: &str = "Send every answer and your note";
pub(crate) const TRAY_BLOCKED_TIP: &str = "Every question needs a pick, None or Decide later";
const TRAY_ALL_LATER_TIP: &str = "Answer at least one question now";

/// What a question on the tray has for an answer.
#[derive(Clone, Debug, PartialEq)]
enum TrayAnswer {
    /// The options picked, by name.
    Picked(String),
    None,
    Later,
    Open,
}

impl TrayAnswer {
    fn words(&self) -> String {
        match self {
            TrayAnswer::Picked(names) => names.clone(),
            TrayAnswer::None => "None of these".to_owned(),
            TrayAnswer::Later => "Decide later".to_owned(),
            TrayAnswer::Open => "Pick one".to_owned(),
        }
    }
}

fn tray_answer(review: &DesignReview, draft: &ReviewDraft, question: &str) -> TrayAnswer {
    let picked: Vec<&str> = review
        .options
        .iter()
        .filter(|o| o.question.as_deref() == Some(question) && draft.picked_ids.contains(&o.id))
        .map(|o| o.title.as_str())
        .collect();
    if !picked.is_empty() {
        TrayAnswer::Picked(picked.join(" + "))
    } else if draft.none || draft.none_for.iter().any(|q| q == question) {
        TrayAnswer::None
    } else if draft.later.iter().any(|q| q == question) {
        TrayAnswer::Later
    } else {
        TrayAnswer::Open
    }
}

/// The tray's Send: its words and tooltip. It says how many questions are
/// left until every one has a pick, None or Decide later.
fn tray_send_words(open: usize, ready: bool, sending: bool) -> (String, &'static str) {
    if sending {
        ("Sending…".to_owned(), TRAY_SEND_TIP)
    } else if open > 0 {
        (format!("Answer {open} more"), TRAY_BLOCKED_TIP)
    } else if ready {
        ("Send".to_owned(), TRAY_SEND_TIP)
    } else {
        ("Send".to_owned(), TRAY_ALL_LATER_TIP)
    }
}

pub(crate) const MARKS_ON_TIP: &str =
    "Hide the agent's marks. One still shows while you point at its note";
pub(crate) const MARKS_OFF_TIP: &str = "Show the agent's marks on the pictures";
pub(crate) const AT_TIP: &str =
    "Goes with your next message, so the agent knows which one you're looking at";
pub(crate) const AT_REMOVE_TIP: &str = "Don't tell the agent which one you're looking at";

pub(crate) fn panel(thread_id: &str) -> String {
    format!("{PANEL_PREFIX}{thread_id}")
}

/// The thread a review's panel belongs to, from the panel's id.
pub(crate) fn panel_thread(panel: &str) -> Option<&str> {
    panel.strip_prefix(PANEL_PREFIX).filter(|id| !id.is_empty())
}

/// Panels that live in the left sidebar column and can shrink to
/// `THREADS_KEEPS` while a review widens (kept by id to avoid a module cycle
/// with `shell`).
fn is_left_sidebar_panel(panel: &str) -> bool {
    matches!(
        panel,
        "threadbear.threads"
            | "threadbear.usage"
            | "threadbear.updates"
            | "threadbear.setup"
            | "threadbear.connectors"
            | "threadbear.runners"
    )
}

// ---------------------------------------------------------------- the page's view

/// The sealed web view: the Mac's. Elsewhere there's none yet, so a review
/// opens in its window as before.
#[cfg(target_os = "macos")]
mod page {
    use super::super::html_canvas;
    use futures::channel::mpsc::UnboundedReceiver;
    pub(super) use html_canvas::{CanvasEvent as Event, HtmlCanvas as Page, Watch, WATCH_EVERY};
    use threadbear_core::reducer::DesignReview;

    pub(super) fn supported() -> bool {
        html_canvas::supported()
    }

    pub(super) fn open(
        parent: *mut std::ffi::c_void,
        review: &DesignReview,
    ) -> Option<(Page, UnboundedReceiver<Event>)> {
        Page::open_pane(parent, review)
    }
}

#[cfg(not(target_os = "macos"))]
mod page {
    use futures::channel::mpsc::UnboundedReceiver;
    use serde_json::Value;
    use threadbear_core::reducer::DesignReview;

    #[allow(
        dead_code,
        reason = "no page's view here yet, so nothing says these; the Mac's does"
    )]
    pub(super) enum Event {
        Ready,
        At {
            option: usize,
            shot: usize,
            time: Option<u64>,
        },
    }

    #[allow(
        dead_code,
        reason = "no page's view here yet, so none is made; the Mac's is"
    )]
    pub(super) struct Page;

    #[allow(
        dead_code,
        reason = "no page's view here yet, so nothing watches one; the Mac's does"
    )]
    pub(super) enum Watch {
        Fine,
        Redraw,
        GaveUp,
    }

    pub(super) const WATCH_EVERY: std::time::Duration = std::time::Duration::from_secs(1);

    impl Page {
        pub(super) fn watch(&mut self) -> Watch {
            Watch::Fine
        }
        pub(super) fn mark_ready(&mut self) {}
        pub(super) fn place(&self, _x: f32, _y: f32, _w: f32, _h: f32, _hidden: bool) {}
        pub(super) fn hidden(&self) -> bool {
            true
        }
        pub(super) fn has_keyboard(&self) -> bool {
            false
        }
        pub(super) fn edit(&self, _command: &str) -> bool {
            false
        }
        pub(super) fn command(&mut self, _cmd: Value) {}
        pub(super) fn sync_pane(
            &mut self,
            _review: &DesignReview,
            _option: usize,
            _marks: bool,
            _dark: bool,
            _colors: &Value,
        ) -> bool {
            false
        }
    }

    pub(super) fn supported() -> bool {
        false
    }

    pub(super) fn open(
        _parent: *mut std::ffi::c_void,
        _review: &DesignReview,
    ) -> Option<(Page, UnboundedReceiver<Event>)> {
        None
    }
}

// ---------------------------------------------------------------- the open ones

/// Each thread's review open beside it. A global: the message box asks from
/// inside its own draw, where it can't read the app.
#[derive(Default)]
struct Panes {
    open: HashMap<String, Entity<ReviewPane>>,
}

impl Global for Panes {}

fn panes(cx: &mut App) -> &mut Panes {
    if !cx.has_global::<Panes>() {
        cx.set_global(Panes::default());
    }
    cx.global_mut::<Panes>()
}

fn open_for(thread_id: &str, cx: &App) -> Option<Entity<ReviewPane>> {
    cx.try_global::<Panes>()?.open.get(thread_id).cloned()
}

/// A visible review pane's web view owns its Edit commands while it has
/// keyboard focus (web_panels.rs).
pub(crate) fn edit_page_command(command: &str, cx: &App) -> bool {
    let Some(panes) = cx.try_global::<Panes>() else {
        return false;
    };
    panes.open.values().any(|pane| {
        pane.read(cx).page.as_ref().is_some_and(|p| {
            if p.hidden() || !p.has_keyboard() {
                return false;
            }
            p.edit(command)
        })
    })
}

/// Whether a thread has a review open beside it (a panel left in a saved
/// layout by a quit has none, and isn't shown).
pub(crate) fn is_open(thread_id: &str, cx: &App) -> bool {
    open_for(thread_id, cx).is_some()
}

/// A `review.updated` from the runner (app.rs): the thread's pane takes the
/// newer copy, or the agent's next review in place of the one it shows.
pub(crate) fn receive_event(params: &Value, cx: &mut App) {
    let event = &params["event"];
    if event["type"].as_str() != Some("review.updated") {
        return;
    }
    let (Some(thread_id), Some(review)) = (
        params["threadId"].as_str(),
        DesignReview::decode(&event["review"]),
    ) else {
        return;
    };
    if let Some(pane) = open_for(thread_id, cx) {
        pane.update(cx, |p, cx| p.receive(review, cx));
    }
}

/// Run as the main window's frame ends (web_panels.rs, `sweep`): each open
/// review's page goes where its pane drew it this frame, and out of sight
/// if it wasn't drawn or something of the app's is over it.
pub(crate) fn sweep(
    frame: u64,
    covered: &dyn Fn(Bounds<Pixels>) -> bool,
    window: &mut Window,
    cx: &mut App,
) {
    let Some(open) = cx
        .try_global::<Panes>()
        .map(|p| p.open.values().cloned().collect::<Vec<_>>())
    else {
        return;
    };
    let mut flipped = false;
    for pane in open {
        let (stamp, b) = pane.read(cx).drawn.get();
        let show = stamp == frame
            && !covered(b)
            && f32::from(b.size.width) >= 2.
            && f32::from(b.size.height) >= 2.;
        if show {
            window.add_tooltip_exclusion(b);
        }
        flipped |= pane.update(cx, |p, _| p.place(b, show));
    }
    // The box's chip says what's on show, and this frame has drawn it.
    if flipped {
        cx.defer(|cx| cx.refresh_windows());
    }
}

/// What the message box shows and sends for a review ticked in the pane.
pub(crate) struct Picks {
    /// Each ticked option's id and name.
    pub picked: Vec<(String, String)>,
    pub none: bool,
}

/// What's on show, for the box's chip and the line a message carries.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct At {
    review: String,
    option: usize,
    shot: usize,
    /// The chip's words: "A · Mail activity panel › Handing one over · 0:04".
    pub label: String,
    pub line: String,
}

/// An option as the strip and the box's chips name it: "A · Mail activity
/// panel", or its title alone when that already starts with its letter or
/// it's there for reference ("Today").
fn option_name(option: &ReviewOption) -> String {
    if option.reference || option.label() == option.title {
        option.title.clone()
    } else {
        format!("{} \u{00B7} {}", option.id, option.title)
    }
}

fn clock(secs: u64) -> String {
    format!("{}:{:02}", secs / 60, secs % 60)
}

/// The chip's words and the message's line for an option's shot.
fn at_words(
    review: &DesignReview,
    option: &ReviewOption,
    shot: usize,
    time: Option<u64>,
) -> (String, String) {
    let shots = option.all_shots();
    let shown = shots.get(shot);
    let mut label = option_name(option);
    let mut line = format!(
        "(Looking at \"{}\" in the review \"{}\"",
        option.label(),
        review.title
    );
    if shots.len() > 1 {
        let title = shown.and_then(|s| s.title.clone());
        let place = format!("{} of {}", shot + 1, shots.len());
        label.push_str(" \u{203A} ");
        label.push_str(title.as_deref().unwrap_or(&place));
        match &title {
            Some(title) => line.push_str(&format!(", shot {place}, \"{title}\"")),
            None => line.push_str(&format!(", shot {place}")),
        }
    }
    if let Some(secs) = time.filter(|t| *t > 0) {
        let what = if shown.is_some_and(|s| s.audio().is_some()) {
            "sound"
        } else {
            "clip"
        };
        label.push_str(&format!(" \u{00B7} {}", clock(secs)));
        line.push_str(&format!(", {} into the {what}", clock(secs)));
    }
    line.push(')');
    (label, line)
}

/// Whether a review asks two questions or more: one question name alone
/// (the runner wants one beside `suggested`) is an ordinary review.
fn asks_several(review: &DesignReview) -> bool {
    let mut first: Option<&str> = None;
    review
        .options
        .iter()
        .filter_map(|o| o.question.as_deref())
        .any(|q| {
            let other = first.is_some_and(|f| f != q);
            first.get_or_insert(q);
            other
        })
}

/// The line a message carries while the tray's up: each question's answer
/// so far, by option id: `(Picks in the review "X": Account: B, Fallback:
/// none of these)`.
fn tray_line(review: &DesignReview, draft: &ReviewDraft) -> String {
    let mut seen: Vec<&str> = Vec::new();
    for q in review.options.iter().filter_map(|o| o.question.as_deref()) {
        if !seen.contains(&q) {
            seen.push(q);
        }
    }
    let answers: Vec<String> = seen
        .iter()
        .map(|q| {
            let picked: Vec<&str> = review
                .options
                .iter()
                .filter(|o| o.question.as_deref() == Some(*q) && draft.picked_ids.contains(&o.id))
                .map(|o| o.id.as_str())
                .collect();
            let answer = match tray_answer(review, draft, q) {
                TrayAnswer::Picked(_) => picked.join(" + "),
                TrayAnswer::None => "none of these".to_owned(),
                TrayAnswer::Later => "later".to_owned(),
                TrayAnswer::Open => "not yet".to_owned(),
            };
            format!("{q}: {answer}")
        })
        .collect();
    format!(
        "(Picks in the review \"{}\": {})",
        review.title,
        answers.join(", ")
    )
}

/// A colour as CSS, for the page.
fn css(c: Hsla) -> String {
    let c = Rgba::from(c);
    let part = |v: f32| (v.clamp(0., 1.) * 255.).round() as u8;
    format!(
        "rgba({},{},{},{:.3})",
        part(c.r),
        part(c.g),
        part(c.b),
        c.a.clamp(0., 1.)
    )
}

// ---------------------------------------------------------------- one review beside its thread

pub(crate) struct ReviewPane {
    app: WeakEntity<Threadbear>,
    client: Arc<Client>,
    thread_id: String,
    pub(super) is_remote: bool,
    loading: bool,
    loading_review_id: Option<String>,
    loading_note: Option<String>,
    load_error: Option<String>,
    load_seq: u64,
    load_task: Option<Task<()>>,
    session: ReviewSession,
    /// The option on show.
    option: usize,
    /// The agent's marks drawn on the pictures all the time (the bar's
    /// pen); off, one shows only while its note is pointed at.
    pub(super) marks_on: bool,
    /// The shot in view, and how far into its clip or sound it is, as the
    /// page last said.
    pub(super) shot: usize,
    time: Option<u64>,
    /// The option and shot already told with a message, or taken off the
    /// box with ×: no chip for it until something else is on show.
    told: Option<(String, usize, usize)>,
    page: Option<page::Page>,
    page_failed: bool,
    _events: Option<Task<()>>,
    /// The page's watchdog's ticks (html_canvas.rs, card_watch.rs).
    _watch: Option<Task<()>>,
    /// Pure-GPUI body state (Windows, Linux, or macOS fallback).
    native: NativeBodyState,
    /// The frame the page's place was last drawn in, and where.
    drawn: Rc<Cell<(u64, Bounds<Pixels>)>>,
    /// The page is in sight (`sweep`).
    showing: bool,
    /// What opening it changed of the dock's widths, to put back.
    widened: Option<threadbear_dock::Widened>,
    tab_positions: HashMap<String, usize>,
    strip: ScrollHandle,
    /// The save a moment after the last tick.
    save_timer: Option<Task<()>>,
    /// The save or send on its way: kept, as a dropped task stops.
    save_task: Option<Task<()>>,
    call_task: Option<Task<()>>,
    /// The answer tray's note for the agent (a review with questions),
    /// made with the first draw that has a window.
    note: Option<Entity<InputState>>,
    _note_sub: Option<Subscription>,
    /// Another review took this one's place: the note empties next draw.
    note_reset: bool,
    /// The tray's rows, for ← → and Return once a thumbnail's been clicked.
    tray_focus: FocusHandle,
}

/// Where the answer tray's Send gives back what was typed if the answer
/// doesn't land: the message box's words, or nothing (the tray's note stays
/// in its box until it lands).
pub(crate) enum GiveBack {
    Composer(RestoreDraft, WeakEntity<Composer>),
    Tray,
}

struct PaneInit {
    thread_id: String,
    is_remote: bool,
    review: DesignReview,
    option: usize,
    placeholder: bool,
}

impl ReviewPane {
    fn new(
        app: WeakEntity<Threadbear>,
        client: Arc<Client>,
        init: PaneInit,
        cx: &mut Context<Self>,
    ) -> Self {
        // Never bind a revision-0 placeholder stub to the real draft cache,
        // or an existing local pick on a higher revision would be marked
        // conflicted before the real review loads.
        let cache = if init.placeholder {
            std::rc::Rc::new(std::cell::RefCell::new(
                threadbear_core::review::DraftCache::default(),
            ))
        } else {
            reviews(cx).drafts.clone()
        };
        let option = init.option.min(init.review.options.len().saturating_sub(1));
        ReviewPane {
            app,
            client,
            thread_id: init.thread_id.clone(),
            is_remote: init.is_remote,
            loading: false,
            loading_review_id: None,
            loading_note: None,
            load_error: None,
            load_seq: 0,
            load_task: None,
            option,
            session: ReviewSession::new(&init.thread_id, init.review, cache),
            marks_on: true,
            shot: 0,
            time: None,
            told: None,
            page: None,
            page_failed: false,
            _events: None,
            _watch: None,
            native: NativeBodyState::default(),
            drawn: Rc::new(Cell::new((0, Bounds::default()))),
            showing: false,
            widened: None,
            tab_positions: HashMap::new(),
            strip: ScrollHandle::new(),
            save_timer: None,
            save_task: None,
            call_task: None,
            note: None,
            _note_sub: None,
            note_reset: false,
            tray_focus: cx.focus_handle(),
        }
    }

    /// Two questions or more: the answer tray instead of the single strip.
    fn uses_tray(&self) -> bool {
        asks_several(self.review())
    }

    fn uses_native_body(&self) -> bool {
        !page::supported() || self.page_failed
    }

    fn review(&self) -> &DesignReview {
        self.session.review()
    }

    /// Starts fetching the full review (and, for a remote runner, caching its
    /// stills and media locally) while showing a spinner immediately.
    fn begin_load(
        &mut self,
        review_id: String,
        option: Option<usize>,
        note: String,
        cx: &mut Context<Self>,
    ) {
        self.load_seq = self.load_seq.wrapping_add(1);
        let seq = self.load_seq;
        self.loading = true;
        self.loading_review_id = Some(review_id.clone());
        self.loading_note = Some(note);
        self.load_error = None;
        self.page = None;
        self._events = None;
        self._watch = None;
        self.showing = false;
        self.tell_box(cx);
        let (client, thread_id) = (self.client.clone(), self.thread_id.clone());
        self.load_task = Some(cx.spawn(async move |this, cx| {
            let found = call(
                client,
                "reviews.get",
                json!({ "threadId": thread_id, "reviewId": review_id }),
            )
            .await;
            let loaded = match &found {
                Ok(v) => DesignReview::decode(&v["review"])
                    .ok_or_else(|| "The runner didn't return that review.".to_owned()),
                Err(e) => Err(e.message.clone()),
            };
            this.update(cx, |this, cx| {
                if this.load_seq != seq {
                    return;
                }
                this.loading = false;
                this.loading_review_id = None;
                this.loading_note = None;
                match loaded {
                    Ok(review) => {
                        this.load_error = None;
                        this.take(review, cx);
                        if let Some(opt) = option {
                            this.option = opt.min(this.review().options.len().saturating_sub(1));
                        }
                        this.tell_box(cx);
                    }
                    Err(why) => {
                        this.load_error = Some(why);
                        this.tell_box(cx);
                    }
                }
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    /// The card pressed again, or another review's: this one, on `option`.
    fn show(&mut self, review: DesignReview, option: Option<usize>, cx: &mut Context<Self>) {
        self.load_seq = self.load_seq.wrapping_add(1);
        self.loading = false;
        self.loading_review_id = None;
        self.loading_note = None;
        self.load_error = None;
        self.load_task = None;
        if review.id != self.review().id {
            self.take(review, cx);
        } else if review.revision != self.review().revision || review.status != self.review().status
        {
            self.session.receive(review);
        }
        if let Some(option) = option {
            self.go(option, cx);
        }
        self.tell_box(cx);
        cx.notify();
    }

    /// Another review in this one's place, on the same option if it has one.
    fn take(&mut self, review: DesignReview, cx: &mut Context<Self>) {
        let cache = reviews(cx).drafts.clone();
        self.tab_positions.clear();
        self.option = self.option.min(review.options.len().saturating_sub(1));
        self.session = ReviewSession::new(&self.thread_id, review, cache);
        (self.shot, self.time) = (0, None);
        self.native.reset_option();
        (self.save_timer, self.save_task, self.call_task) = (None, None, None);
        self.note_reset = true;
    }

    fn receive(&mut self, review: DesignReview, cx: &mut Context<Self>) {
        // While explicitly loading review B, never let a late event for old
        // review A cancel B's load or re-expose A's picks.
        if self.loading {
            if self.loading_review_id.as_deref() == Some(review.id.as_str()) {
                self.load_seq = self.load_seq.wrapping_add(1);
                self.loading = false;
                self.loading_review_id = None;
                self.loading_note = None;
                self.load_error = None;
                self.load_task = None;
                self.take(review, cx);
                self.tell_box(cx);
                cx.notify();
            }
            return;
        }
        let has = self.review();
        let became_answered =
            review.id == has.id && has.is_pending() && review.status == "answered";
        let assets_changed = review.id == has.id
            && (review.options.len() != has.options.len()
                || review
                    .options
                    .iter()
                    .zip(has.options.iter())
                    .any(|(a, b)| a.all_shots() != b.all_shots()));
        if review.id == has.id {
            if review.revision == has.revision && review.status == has.status && !assets_changed {
                return;
            }
            self.session.receive(review);
        } else if !self.is_remote
            && !self.session.submitting()
            && review.is_pending()
            && review.created_at > has.created_at
            && !(has.is_pending() && asks_several(has))
        {
            // The agent's next one (the same options changed as asked, say).
            self.take(review, cx);
        } else {
            return;
        }
        self.tell_box(cx);
        if became_answered && !self.session.submitting() {
            self.close_self(cx);
        }
        cx.notify();
    }

    /// Closes this review's panel from the dock, freeing its widened space.
    fn close_self(&self, cx: &mut Context<Self>) {
        let (app, thread) = (self.app.clone(), self.thread_id.clone());
        cx.defer(move |cx| {
            if let Some(app) = app.upgrade() {
                app.update(cx, |app, cx| app.close_review_pane(&thread, cx));
            }
        });
    }

    fn go(&mut self, option: usize, cx: &mut Context<Self>) {
        if option >= self.review().options.len() || option == self.option {
            return;
        }
        if let Some(q) = self
            .review()
            .options
            .get(self.option)
            .and_then(|o| o.question.clone())
        {
            self.tab_positions.insert(q, self.option);
        }
        self.option = option;
        (self.shot, self.time) = (0, None);
        self.native.reset_option();
        self.strip.scroll_to_item(option);
        self.tell_box(cx);
        cx.notify();
    }

    fn toggle_marks(&mut self, cx: &mut Context<Self>) {
        self.marks_on = !self.marks_on;
        cx.notify();
    }

    /// The message box draws its chips from here: it follows, once this
    /// update is over (a chip's own × gets here from inside the box's).
    pub(super) fn tell_box(&self, cx: &mut Context<Self>) {
        let (app, thread) = (self.app.clone(), self.thread_id.clone());
        cx.defer(move |cx| {
            let Some(app) = app.upgrade() else { return };
            let composer = app.read(cx).composers.get(&thread).cloned();
            if let Some(composer) = composer {
                composer.update(cx, |_, cx| cx.notify());
            }
        });
    }

    /// Where the page goes this frame, or out of sight. True if it came into
    /// sight or went.
    fn place(&mut self, b: Bounds<Pixels>, show: bool) -> bool {
        let was = self.showing;
        if let Some(page) = self.page.as_mut() {
            self.showing = show;
            page.place(
                f32::from(b.origin.x),
                f32::from(b.origin.y),
                f32::from(b.size.width),
                f32::from(b.size.height),
                !show,
            );
            // A clip left playing out of sight would be heard and not seen.
            if was && !show {
                page.command(json!({ "kind": "pause" }));
            }
        } else if self.uses_native_body() {
            self.showing = show
                && !self.loading
                && self.load_error.is_none()
                && !self.review().options.is_empty();
        } else {
            self.showing = false;
        }
        was != self.showing
    }

    /// The thread's gone from the main panel: its page's view is let go, and
    /// made again when the thread comes back.
    fn rest(&mut self) {
        self.page = None;
        self._events = None;
        self._watch = None;
        self.showing = false;
    }

    fn open_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        use futures::StreamExt as _;
        let opened = crate::web_panels::native_view(window)
            .and_then(|parent| page::open(parent, self.session.review()));
        let Some((page, mut events)) = opened else {
            self.page_failed = true;
            return;
        };
        self.page = Some(page);
        self._events = Some(cx.spawn(async move |this, cx| {
            while let Some(event) = events.next().await {
                if this.update(cx, |this, cx| this.heard(event, cx)).is_err() {
                    break;
                }
            }
        }));
        // Its cards run within a budget the app holds: a page that freezes
        // the pane, or takes it past its processor time or memory, is
        // stopped and shown as its still from then on.
        self._watch = Some(cx.spawn(async move |this, cx| loop {
            cx.background_executor().timer(page::WATCH_EVERY).await;
            if !matches!(this.update(cx, |this, cx| this.watch_page(cx)), Ok(true)) {
                break;
            }
        }));
    }

    /// The page's watchdog's tick. False once there's no page to watch.
    fn watch_page(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(page) = self.page.as_mut() else {
            return false;
        };
        match page.watch() {
            page::Watch::Fine => true,
            page::Watch::Redraw => {
                cx.notify();
                true
            }
            page::Watch::GaveUp => {
                // The app draws the review itself from now on.
                self.page_failed = true;
                self.page = None;
                self._events = None;
                self.showing = false;
                cx.notify();
                false
            }
        }
    }

    fn heard(&mut self, event: page::Event, cx: &mut Context<Self>) {
        match event {
            page::Event::Ready => {
                if let Some(page) = self.page.as_mut() {
                    page.mark_ready();
                }
                cx.notify();
            }
            page::Event::At { option, shot, time } => {
                // One from the option it was on a moment ago isn't news.
                if option != self.option || (shot, time) == (self.shot, self.time) {
                    return;
                }
                (self.shot, self.time) = (shot, time);
                self.tell_box(cx);
            }
        }
    }

    // ------------------------------------------------------------ ticks and the answer

    /// The ticks waiting to go with the next message.
    pub(crate) fn picks(&self) -> Option<Picks> {
        let draft = self.session.draft();
        // A review with two questions or more sends from its tray, not the box.
        if self.uses_tray()
            || self.loading
            || self.load_error.is_some()
            || !self.review().is_pending()
            || self.session.submitting()
            || (draft.picked_ids.is_empty()
                && !draft.none
                && draft.none_for.is_empty()
                && draft.later.is_empty())
        {
            return None;
        }
        Some(Picks {
            picked: draft
                .picked_ids
                .iter()
                .filter_map(|id| {
                    let option = self.review().options.iter().find(|o| &o.id == id)?;
                    Some((id.clone(), option.title.clone()))
                })
                .collect(),
            none: draft.none,
        })
    }

    /// What's on show, while it's in sight and hasn't been told or taken off.
    pub(crate) fn at(&self) -> Option<At> {
        if !self.showing || self.loading || self.load_error.is_some() {
            return None;
        }
        let review = self.review();
        let option = review.options.get(self.option)?;
        let key = (review.id.clone(), self.option, self.shot);
        if self.told.as_ref() == Some(&key) {
            return None;
        }
        let (label, mut line) = at_words(review, option, self.shot, self.time);
        // On the tray, what's on show says little about which question a
        // message means: it says the picks so far instead (a comment was
        // put on the last option looked at, Dec).
        if self.uses_tray() {
            line = tray_line(review, self.session.shown_draft());
        }
        Some(At {
            review: key.0,
            option: self.option,
            shot: self.shot,
            label,
            line,
        })
    }

    /// Sent with a message, or taken off with ×.
    pub(crate) fn settle(&mut self, at: &At, cx: &mut Context<Self>) {
        self.told = Some((at.review.clone(), at.option, at.shot));
        self.tell_box(cx);
    }

    pub(crate) fn pick(&mut self, option: &str, cx: &mut Context<Self>) {
        if self.session.pick(option) {
            self.edited(cx);
        }
    }

    pub(crate) fn toggle_none(&mut self, cx: &mut Context<Self>) {
        if self.session.toggle_none() {
            self.edited(cx);
        }
    }

    /// The draft changed: kept here at once, and for a local thread saved to
    /// the runner a moment after the last change. Remote threads keep drafts
    /// locally until Send (`reviews.respond`).
    fn edited(&mut self, cx: &mut Context<Self>) {
        write_drafts(cx);
        if !self.is_remote && self.session.autosaves() {
            self.save_timer = Some(cx.spawn(async move |this, cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(rules::SAVE_AFTER_MS))
                    .await;
                this.update(cx, |this, cx| this.save(cx)).ok();
            }));
        }
        self.tell_box(cx);
        cx.notify();
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        let Some(sent) = self.session.begin_save() else {
            return;
        };
        self.save_timer = None;
        let (thread_id, review_id, client) = (
            self.thread_id.clone(),
            self.review().id.clone(),
            self.client.clone(),
        );
        self.save_task = Some(cx.spawn(async move |this, cx| {
            let params = json!({ "threadId": thread_id, "reviewId": review_id, "revision": sent.revision, "draft": sent.draft.to_json() });
            // Another review may have taken this one's place meanwhile.
            let still = |this: &ReviewPane| this.review().id == review_id;
            match riding_out(client.clone(), "reviews.save", params, cx).await {
                Ok(v) => {
                    let saved = DesignReview::decode(&v["review"]);
                    this.update(cx, |this, _| {
                        if !still(this) {
                            return;
                        }
                        match saved {
                            Some(saved) => this.session.save_done(saved),
                            None => this
                                .session
                                .save_failed("The runner's answer didn't make sense."),
                        }
                    })
                    .ok();
                }
                Err(e) => {
                    this.update(cx, |this, _| {
                        if still(this) {
                            this.session.save_failed(&e.message);
                        }
                    })
                    .ok();
                    let latest = call(
                        client,
                        "reviews.get",
                        json!({ "threadId": thread_id, "reviewId": review_id }),
                    )
                    .await
                    .ok()
                    .and_then(|v| DesignReview::decode(&v["review"]));
                    if let Some(latest) = latest {
                        this.update(cx, |this, _| {
                            if still(this) {
                                this.session.save_failed_then_loaded(&sent, latest);
                            }
                        })
                        .ok();
                    }
                }
            }
            this.update(cx, |this, cx| {
                write_drafts(cx);
                // A newer tick may have come while it was on its way.
                if still(this) && this.session.save_again() {
                    this.edited(cx);
                }
                this.tell_box(cx);
                cx.notify();
            })
            .ok();
        }));
    }

    /// The message box's Send with something ticked here, or the answer
    /// tray's: its words and pictures are the review's reply, and the ticks
    /// go with them (`reviews.respond`, as the window's Send). False when it
    /// can't go, and nothing has changed. A send that fails gives the box its
    /// words back (the tray's note never left) and says why over the strip.
    pub(crate) fn submit(
        &mut self,
        words: &str,
        images: Vec<ImageRef>,
        give_back: GiveBack,
        cx: &mut Context<Self>,
    ) -> bool {
        if let Some(question) = self
            .session
            .draft()
            .unanswered_question(&self.review().options)
        {
            let question = question.to_owned();
            self.open_question(&question, cx);
            self.session.error = Some(format!("Choose an option for {question} before sending."));
            cx.notify();
            return false;
        }
        if !self.session.draft().later.is_empty()
            && self.session.draft().picked_ids.is_empty()
            && self.session.draft().none_for.is_empty()
        {
            self.session.error = Some("Answer at least one question before sending.".into());
            cx.notify();
            return false;
        }
        let typed = !words.is_empty() || !images.is_empty();
        // Pictures alone still need their places said.
        let reply = if words.is_empty() {
            (1..=images.len())
                .map(|n| format!("[Picture {n}]"))
                .collect::<Vec<_>>()
                .join(" ")
        } else {
            words.to_owned()
        };
        if typed {
            self.session.set_reply_with_pictures(&reply, images);
        }
        if !self.session.begin_submit() {
            if typed {
                self.session.set_reply_with_pictures("", Vec::new());
            }
            cx.notify();
            return false;
        }
        self.save_timer = None;
        let (thread_id, review_id, client) = (
            self.thread_id.clone(),
            self.review().id.clone(),
            self.client.clone(),
        );
        cx.notify();
        self.call_task = Some(cx.spawn(async move |this, cx| {
            let still = |this: &ReviewPane| this.review().id == review_id;
            // A save already on its way owns the revision.
            while this
                .update(cx, |this, _| still(this) && this.session.saving())
                .unwrap_or(false)
            {
                cx.background_executor()
                    .timer(Duration::from_millis(10))
                    .await;
            }
            let Ok(Some(sent)) = this.update(cx, |this, cx| {
                cx.notify();
                still(this).then(|| this.session.send_call()).flatten()
            }) else {
                return;
            };
            let params = json!({ "threadId": thread_id, "reviewId": review_id, "revision": sent.revision, "draft": sent.draft.to_json() });
            let (answered, mine_landed) =
                match riding_out(client.clone(), "reviews.respond", params, cx).await {
                    Ok(v) => {
                        let answered = DesignReview::decode(&v["review"]);
                        // Behind the running turn: shown in the thread now.
                        if let Some(queued) = answered.as_ref().and_then(|_| queued_answer(&v)) {
                            cx.update(|cx| {
                                crate::thread::review_answer_queued(&thread_id, queued, cx)
                            });
                        }
                        this.update(cx, |this, _| {
                            if !still(this) {
                                return (false, false);
                            }
                            match answered {
                                Some(answered) => {
                                    this.session.submit_done(answered);
                                    let is_answered = this.review().status == "answered";
                                    (is_answered, is_answered)
                                }
                                None => {
                                    this.session.submit_failed_then_loaded(&sent, None);
                                    (false, false)
                                }
                            }
                        })
                        .unwrap_or((false, false))
                    }
                    Err(e) => {
                        this.update(cx, |this, _| {
                            if still(this) {
                                this.session.submit_failed(&e.message);
                            }
                        })
                        .ok();
                        let latest = call(
                            client,
                            "reviews.get",
                            json!({ "threadId": thread_id, "reviewId": review_id }),
                        )
                        .await
                        .ok()
                        .and_then(|v| DesignReview::decode(&v["review"]));
                        this.update(cx, |this, _| {
                            if !still(this) {
                                return (false, false);
                            }
                            this.session.submit_failed_then_loaded(&sent, latest);
                            let is_answered = this.review().status == "answered";
                            let mine = is_answered
                                && this.review().response.as_ref().is_some_and(|r| {
                                    r.normalized()
                                        .same_but_picture_copies(&sent.draft.normalized())
                                });
                            (is_answered, mine)
                        })
                        .unwrap_or((false, false))
                    }
                };
            this.update(cx, |this, cx| {
                // If our answer didn't land (failed, or answered elsewhere with
                // a different reply), restore the typed draft back to the box.
                if !mine_landed && typed {
                    if still(this) {
                        this.session.set_reply_with_pictures("", Vec::new());
                    }
                    if let GiveBack::Composer(restore, composer) = give_back {
                        if let Some(composer) = composer.upgrade() {
                            composer.update(cx, |c, cx| c.restore_draft(restore, cx));
                        }
                    }
                }
                write_drafts(cx);
                this.tell_box(cx);
                if answered && still(this) {
                    this.close_self(cx);
                }
                cx.notify();
            })
            .ok();
        }));
        true
    }

    // ------------------------------------------------------------ drawing

    /// The page's own colours, the app's.
    fn colors(cx: &App) -> Value {
        json!({
            "text": css(style::label_text(cx)),
            "quiet": css(style::secondary_text(cx)),
            "hairline": css(style::hairline(cx)),
            "fill": css(style::code_background(cx)),
        })
    }

    fn open_question(&mut self, question: &str, cx: &mut Context<Self>) {
        if self
            .review()
            .options
            .get(self.option)
            .and_then(|o| o.question.as_deref())
            == Some(question)
        {
            return;
        }
        let options = &self.review().options;
        let index = self
            .tab_positions
            .get(question)
            .copied()
            .filter(|&i| {
                options
                    .get(i)
                    .is_some_and(|o| o.question.as_deref() == Some(question))
            })
            .or_else(|| {
                options.iter().position(|o| {
                    o.question.as_deref() == Some(question)
                        && self.session.shown_draft().picked_ids.contains(&o.id)
                })
            })
            .or_else(|| {
                options
                    .iter()
                    .position(|o| o.question.as_deref() == Some(question))
            });
        if let Some(i) = index {
            self.go(i, cx);
        }
    }

    // ------------------------------------------------------------ the answer tray

    /// The tray's rows: each question in the order it first comes, with its
    /// options; any option with no question last, under no name.
    fn tray_rows(&self) -> Vec<(Option<String>, Vec<usize>)> {
        let mut rows: Vec<(Option<String>, Vec<usize>)> = Vec::new();
        for (i, option) in self.review().options.iter().enumerate() {
            match rows.iter_mut().find(|(q, _)| *q == option.question) {
                Some((_, list)) => list.push(i),
                None => rows.push((option.question.clone(), vec![i])),
            }
        }
        rows.sort_by_key(|(q, _)| q.is_none());
        rows
    }

    /// How many questions still have no pick, None or Decide later.
    fn tray_open(&self) -> usize {
        let (review, draft) = (self.review(), self.session.shown_draft());
        self.tray_rows()
            .iter()
            .filter_map(|(q, _)| q.as_deref())
            .filter(|q| tray_answer(review, draft, q) == TrayAnswer::Open)
            .count()
    }

    /// The tray's Send: every answer, None and Decide later, the marks, and
    /// the note as the reply, through the same `reviews.respond` as the
    /// message box's (`submit`).
    fn send_tray(&mut self, cx: &mut Context<Self>) {
        if !self.session.can_submit() {
            return;
        }
        // No runner and no restart to wait for: nothing goes, and the error
        // bar says why, as the message box's Send.
        let away = self.app.upgrade().and_then(|app| {
            let composer = app.read(cx).composers.get(&self.thread_id)?.clone();
            let pane = composer.read(cx).pane()?;
            pane.read(cx).cant_send_now()
        });
        if let Some(why) = away {
            let app = self.app.clone();
            cx.defer(move |cx| {
                if let Some(app) = app.upgrade() {
                    app.update(cx, |app, cx| app.show_connection_error(why, cx));
                }
            });
            return;
        }
        let words = self
            .note
            .as_ref()
            .map(|n| n.read(cx).value().trim().to_owned())
            .unwrap_or_default();
        self.submit(&words, Vec::new(), GiveBack::Tray, cx);
    }

    /// The note's box, made the first time there's a window to make it in.
    fn note_input(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Entity<InputState> {
        if let Some(note) = self.note.clone() {
            if std::mem::take(&mut self.note_reset) {
                note.update(cx, |s, cx| s.set_value("", window, cx));
            }
            return note;
        }
        let note = cx.new(|cx| InputState::new(window, cx).placeholder(NOTE_PLACEHOLDER));
        self._note_sub = Some(cx.subscribe_in(&note, window, |this, _, event, _, cx| {
            if let InputEvent::PressEnter { .. } = event {
                this.send_tray(cx);
            }
        }));
        self.note = Some(note.clone());
        self.note_reset = false;
        note
    }

    /// ← and → move between the options of the question on show; Return
    /// picks the one on show, or takes it back.
    fn tray_key(&mut self, event: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let keystroke = &event.keystroke;
        if keystroke.modifiers.modified() {
            return;
        }
        let options = &self.review().options;
        let Some(current) = options.get(self.option) else {
            return;
        };
        let same: Vec<usize> = options
            .iter()
            .enumerate()
            .filter(|(_, o)| o.question == current.question)
            .map(|(i, _)| i)
            .collect();
        let at = same.iter().position(|&i| i == self.option).unwrap_or(0);
        match keystroke.key.as_str() {
            "left" | "right" if same.len() > 1 => {
                let n = same.len();
                let next = if keystroke.key == "right" {
                    (at + 1) % n
                } else {
                    (at + n - 1) % n
                };
                self.go(same[next], cx);
                cx.stop_propagation();
            }
            "enter" if !current.reference => {
                let id = current.id.clone();
                self.pick(&id, cx);
                cx.stop_propagation();
            }
            _ => {}
        }
    }

    /// The answer tray along the bottom, for a review with questions: a row
    /// for each question (its answer, its options' small pictures, and ⋯ for
    /// None of these or Decide later), then a note for the agent and Send.
    fn render_tray(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let p = palette(cx);
        let review = self.review().clone();
        let draft = self.session.shown_draft().clone();
        let pending = review.is_pending() && !self.session.submitting();
        // None of these and Decide later, as the tabs had them: not for
        // another Mac's review.
        let can_say = pending && !self.is_remote;
        let current = review.options[self.option].question.clone();
        let mut list = v_flex()
            .id("review-tray-rows")
            .track_focus(&self.tray_focus)
            .on_key_down(cx.listener(Self::tray_key));
        for (row_ix, (q, indices)) in self.tray_rows().into_iter().enumerate() {
            let active = q == current;
            let answer = q.as_deref().map(|q| tray_answer(&review, &draft, q));
            let group: SharedString = format!("review-tray-row-{row_ix}").into();
            // In a narrow pane the question's name gives way first, so the
            // first two pictures and their rings stay in sight.
            let label = v_flex()
                .w(px(TRAY_LABEL_WIDTH))
                .flex_shrink(1.)
                .min_w(px(TRAY_LABEL_MIN_WIDTH))
                .child(
                    div()
                        .line_clamp(2)
                        .text_ellipsis()
                        .text_size(px(size::WORK))
                        .line_height(px(style::natural_line(size::WORK)))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(p.fg)
                        .child(q.clone().unwrap_or_else(|| "Also here".to_owned())),
                )
                .when_some(answer.clone(), |s, answer| {
                    let color = match answer {
                        TrayAnswer::Picked(_) => style::tick_green(cx),
                        TrayAnswer::None | TrayAnswer::Later => style::status_warning(cx),
                        TrayAnswer::Open => p.secondary,
                    };
                    s.child(
                        div()
                            .truncate()
                            .text_size(px(size::DETAIL))
                            .line_height(px(style::natural_line(size::DETAIL)))
                            .text_color(color)
                            .child(answer.words()),
                    )
                });
            let shown = indices.len().min(2) as f32;
            let thumb = tray_thumb_size(f32::from(self.drawn.get().1.size.width));
            let mut thumbs = h_flex()
                .id(("review-tray-thumbs", row_ix))
                .flex_1()
                .min_w(px(shown * thumb.0 + (shown - 1.).max(0.) * TRAY_THUMB_GAP))
                .gap(px(TRAY_THUMB_GAP))
                // The pictures stay level when only some titles take two lines.
                .items_start()
                .overflow_x_scroll();
            for index in indices {
                thumbs = thumbs
                    .child(self.render_tray_thumb(index, thumb, &review, &draft, pending, cx));
            }
            let mut line = h_flex()
                .id(("review-tray-row", row_ix))
                .group(group.clone())
                .w_full()
                .items_center()
                .gap(px(12.))
                .pl(px(10.))
                .pr(px(6.))
                .py(px(2.))
                .rounded(px(10.))
                .when(active, |s| s.bg(p.hover))
                .child(label)
                .child(thumbs);
            if let (Some(q), true) = (q.as_deref(), can_say) {
                let set = answer
                    .as_ref()
                    .is_some_and(|a| matches!(a, TrayAnswer::None | TrayAnswer::Later));
                line =
                    line.child(self.render_tray_more(q, row_ix, active || set, &draft, group, cx));
            }
            list = list.child(line);
        }
        // The note and Send, while there's an answer to send.
        let footer = (review.is_pending() || self.session.submitting()).then(|| {
            let note = self.note_input(window, cx);
            let sending = self.session.submitting();
            let ready = self.session.can_submit();
            let (words, tip) = tray_send_words(self.tray_open(), ready, sending);
            let on = ready && !sending;
            let send = tipped(
                h_flex()
                    .id("review-tray-send")
                    .flex_none()
                    .min_w(px(112.))
                    .h(px(30.))
                    .px(px(12.))
                    .gap(px(6.))
                    .justify_center()
                    .rounded(px(8.))
                    .text_size(px(size::WORK))
                    .font_weight(FontWeight::MEDIUM)
                    .when(on, |s| {
                        s.bg(style::control_accent(cx))
                            .text_color(style::on_accent_text(cx))
                            .cursor_pointer()
                    })
                    .when(!on, |s| s.bg(p.hover).text_color(p.faint))
                    .when(sending, |s| {
                        s.child(Spinner::new().color(p.secondary).with_size(px(12.)))
                    })
                    .child(words),
                tip,
            )
            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.send_tray(cx)));
            h_flex()
                .w_full()
                .gap(px(8.))
                .items_center()
                .mt(px(4.))
                .pt(px(6.))
                .px(px(2.))
                .pb(px(2.))
                .border_t(px(1.))
                .border_color(p.hairline)
                .child(tipped_as(
                    div()
                        .id("review-tray-note")
                        .flex_1()
                        .min_w_0()
                        .h(px(30.))
                        .flex()
                        .items_center()
                        .px(px(4.))
                        .rounded(px(8.))
                        .border(px(1.))
                        .border_color(p.hairline)
                        .bg(cx.theme().background)
                        .child(Input::new(&note).small().appearance(false)),
                    NOTE_TIP,
                    Role::GenericContainer,
                ))
                .child(send)
        });
        div()
            .flex_none()
            .mx(px(style::COMPOSER_PADDING))
            .mt(px(4.))
            .mb(px(20.))
            .relative()
            .rounded(px(style::COMPOSER_RADIUS))
            .bg(style::composer_fill(cx))
            .when(!cx.theme().is_dark(), |s| s.shadow_md())
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .rounded(px(style::COMPOSER_RADIUS))
                    .border(px(0.5))
                    .border_color(p.hairline),
            )
            .child(v_flex().px(px(6.)).py(px(4.)).child(list).children(footer))
            .into_any_element()
    }

    /// One option's small picture on the tray: a click shows it; the ring on
    /// its corner picks it.
    fn render_tray_thumb(
        &self,
        index: usize,
        size: (f32, f32),
        review: &DesignReview,
        draft: &ReviewDraft,
        pending: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        let (green, blue) = (style::tick_green(cx), style::control_accent(cx));
        let option = &review.options[index];
        let on = index == self.option;
        let ticked = draft.picked_ids.contains(&option.id);
        let shots = option.all_shots();
        let name = option_name(option);
        let starred = option.suggested || review.recommended.as_deref() == Some(option.id.as_str());
        let mut picture = div()
            .relative()
            .w_full()
            .h(px(size.1))
            .rounded(px(6.))
            .overflow_hidden()
            .bg(style::primary_opacity(cx, 0.08))
            .when(option.reference, |s| s.opacity(0.75))
            .when(!shots[0].image.path.is_empty(), |s| {
                s.child(
                    img(crate::rows::markdown::file_picture(&shots[0].image.path))
                        .size_full()
                        .object_fit(ObjectFit::Cover),
                )
            });
        // How many things it has to scroll through.
        if shots.len() > 1 {
            picture = picture.child(
                div()
                    .absolute()
                    .bottom(px(2.))
                    .left(px(2.))
                    .px(px(3.))
                    .rounded(px(3.))
                    .bg(black().opacity(0.7))
                    .text_color(white())
                    .text_size(px(9.5))
                    .line_height(px(12.))
                    .child(shots.len().to_string()),
            );
        }
        let caption = h_flex()
            .w_full()
            .gap(px(3.))
            .items_start()
            .text_size(px(11.5))
            .line_height(px(15.))
            .text_color(if on { p.fg } else { p.secondary })
            // Its title, not its id: ids are the agent's own. Two lines, as
            // one cut most titles short (Mike, 22 Dec).
            .child(
                div()
                    .min_w_0()
                    .line_clamp(2)
                    .text_ellipsis()
                    .child(option.title.clone()),
            )
            .when(starred, |s| {
                s.child(div().flex_none().pt(px(3.)).child(icon(
                    "star.fill",
                    9.,
                    style::recommended_star(cx),
                )))
            });
        let mut thumb = v_flex()
            .id(("review-pane-option", index))
            .relative()
            .flex_none()
            .w(px(size.0))
            .p(px(2.))
            .gap(px(2.))
            .rounded(px(9.))
            .border(px(2.))
            .border_color(if ticked {
                green
            } else if on {
                blue
            } else {
                transparent_black()
            })
            .when(on, |s| s.bg(blue.opacity(0.16)))
            .cursor_pointer()
            .child(picture)
            .child(caption);
        // Today's version is there to compare with, not to pick.
        if !option.reference && (pending || ticked) {
            let id = option.id.clone();
            // The ring sits in the picture's corner; the square round it
            // takes the click, so it's easy to hit.
            let ring = div()
                .id(("review-pane-tick", index))
                .absolute()
                .top_0()
                .right_0()
                .size(px(TRAY_TICK_HIT))
                .flex()
                .items_center()
                .justify_center()
                .child(
                    div()
                        .size(px(TRAY_TICK))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_full()
                        .border(px(1.5))
                        .border_color(if ticked { green } else { white().opacity(0.8) })
                        .bg(if ticked { green } else { black().opacity(0.55) })
                        .when(ticked, |s| s.child(icon("checkmark", 12., black()))),
                );
            thumb = thumb.child(if pending {
                tipped(
                    ring.cursor_pointer(),
                    if ticked {
                        format!("Take back {name}")
                    } else {
                        format!("Pick {name}")
                    },
                )
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    this.pick(&id, cx);
                    this.go(index, cx);
                    window.focus(&this.tray_focus, cx);
                    crate::web_panels::keyboard_to_app(window);
                }))
                .into_any_element()
            } else {
                ring.into_any_element()
            });
        }
        tipped(thumb, format!("Show {name}"))
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.go(index, cx);
                window.focus(&this.tray_focus, cx);
                crate::web_panels::keyboard_to_app(window);
            }))
            .into_any_element()
    }

    /// ⋯ at a row's end: None of these, or Decide later, for its question.
    fn render_tray_more(
        &self,
        question: &str,
        row_ix: usize,
        shown: bool,
        draft: &ReviewDraft,
        group: SharedString,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        use gpui_kit::component::button::{Button, ButtonVariants as _};
        use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
        let none = draft.none_for.iter().any(|q| q == question);
        let later = draft.later.iter().any(|q| q == question);
        let pane = cx.entity().downgrade();
        let key = question.to_owned();
        let menu = crate::popup_host::dropdown_button(
            format!("review-tray-more-{row_ix}"),
            Button::new(("review-tray-more-button", row_ix))
                .icon(crate::icons::symbol("ellipsis"))
                .xsmall()
                .ghost(),
            px(250.),
            move |mut menu: PopupMenu, _, _, _| {
                for (label, detail, action, on) in [
                    (
                        "None of these",
                        "Tell the agent none of them work",
                        QuestionAction::None,
                        none,
                    ),
                    (
                        "Decide later",
                        "Answer the rest now, this one later",
                        QuestionAction::Later,
                        later,
                    ),
                ] {
                    let (pane, key) = (pane.clone(), key.clone());
                    menu = menu.item(
                        PopupMenuItem::new(label)
                            .detail(detail)
                            .checked(on)
                            .on_click(move |_, _, cx| {
                                pane.update(cx, |p, cx| {
                                    if p.session.toggle_question(&key, action) {
                                        p.edited(cx);
                                    }
                                })
                                .ok();
                            }),
                    );
                }
                menu
            },
        );
        tipped_as(
            div()
                .id(("review-tray-more", row_ix))
                .flex_none()
                .when(!shown, |s| {
                    s.opacity(0.).group_hover(group, |s| s.opacity(1.))
                })
                .child(menu),
            format!("None of these, or decide later, for {question}"),
            Role::GenericContainer,
        )
        .into_any_element()
    }

    /// The strip along the bottom: each option's small picture, to show it,
    /// over its name with its tick.
    fn render_strip(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let p = palette(cx);
        let review = self.review().clone();
        let pending = review.is_pending() && !self.session.submitting();
        let picked: HashSet<String> = self
            .session
            .shown_draft()
            .picked_ids
            .iter()
            .cloned()
            .collect();
        let green = style::tick_green(cx);
        let mut row = h_flex()
            .id("review-pane-strip")
            .w_full()
            .items_start()
            .gap(px(10.))
            .overflow_x_scroll()
            .track_scroll(&self.strip);
        for (index, option) in review.options.iter().enumerate() {
            let on = index == self.option;
            let ticked = picked.contains(&option.id);
            let shots = option.all_shots();
            let name = option_name(option);
            let mut picture = div()
                .relative()
                .w_full()
                .h(px(THUMB.1))
                .rounded(px(7.))
                .overflow_hidden()
                .bg(style::primary_opacity(cx, 0.08))
                .when(!shots[0].image.path.is_empty(), |s| {
                    s.child(
                        img(crate::rows::markdown::file_picture(&shots[0].image.path))
                            .size_full()
                            .object_fit(ObjectFit::Cover),
                    )
                })
                // The edge over the picture, so the one on show's thicker
                // edge moves nothing.
                .child(
                    div()
                        .absolute()
                        .inset_0()
                        .rounded(px(7.))
                        .border(px(if on { 2. } else { 0.5 }))
                        .border_color(if on {
                            p.fg
                        } else if ticked {
                            green
                        } else {
                            p.hairline
                        }),
                );
            // The agent's pick, on its picture where the eye goes first and
            // no long name can push it out of sight (Mike's pick, 5 Dec).
            if option.suggested || review.recommended.as_deref() == Some(option.id.as_str()) {
                picture = picture.child(
                    h_flex()
                        .absolute()
                        .top(px(5.))
                        .left(px(5.))
                        .gap(px(4.))
                        .items_center()
                        .pl(px(5.))
                        .pr(px(6.))
                        .rounded(px(4.))
                        .bg(black().opacity(0.7))
                        .text_color(white())
                        .text_size(px(10.5))
                        .line_height(px(15.))
                        .child(icon("star.fill", 10., style::recommended_star(cx)))
                        .child("Recommended"),
                );
            }
            // How many things it has to scroll through.
            if shots.len() > 1 {
                picture = picture.child(
                    div()
                        .absolute()
                        .bottom(px(5.))
                        .right(px(5.))
                        .px(px(5.))
                        .rounded(px(4.))
                        .bg(black().opacity(0.7))
                        .text_color(white())
                        .text_size(px(10.5))
                        .line_height(px(15.))
                        .child(shots.len().to_string()),
                );
            }
            let mut words = h_flex().w_full().gap(px(6.)).items_center();
            // Today's version is there to compare with, not to pick.
            if !option.reference && (pending || ticked) {
                let id = option.id.clone();
                let tick = div()
                    .id(("review-pane-tick", index))
                    .flex_none()
                    .size(px(15.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded_full()
                    .border(px(1.5))
                    .border_color(if ticked { green } else { p.faint })
                    .when(ticked, |s| {
                        s.bg(green).child(icon("checkmark", 9., black()))
                    });
                words = words.child(if pending {
                    tipped(
                        tick.cursor_pointer(),
                        if ticked {
                            format!("Take back {name}")
                        } else {
                            format!("Pick {name}")
                        },
                    )
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        cx.stop_propagation();
                        this.pick(&id, cx);
                    }))
                    .into_any_element()
                } else {
                    tick.into_any_element()
                });
            }
            words = words.child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(px(size::DETAIL))
                    .line_height(px(style::natural_line(size::DETAIL)))
                    .text_color(if on { p.fg } else { p.secondary })
                    .when(on, |s| s.font_weight(FontWeight::SEMIBOLD))
                    .child(name.clone()),
            );
            row = row.child(
                tipped(
                    v_flex()
                        .id(("review-pane-option", index))
                        .flex_1()
                        .min_w(px(THUMB.0))
                        .gap(px(6.))
                        .cursor_pointer()
                        .child(picture)
                        .child(words),
                    format!("Show {name}"),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.go(index, cx))),
            );
        }
        div()
            .flex_none()
            .mx(px(style::COMPOSER_PADDING))
            .mt(px(4.))
            .mb(px(20.))
            .relative()
            .rounded(px(style::COMPOSER_RADIUS))
            .bg(style::composer_fill(cx))
            .when(!cx.theme().is_dark(), |s| s.shadow_md())
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .rounded(px(style::COMPOSER_RADIUS))
                    .border(px(0.5))
                    .border_color(p.hairline),
            )
            .child(div().p(px(style::COMPOSER_PADDING)).child(row))
            .into_any_element()
    }

    /// `dump`'s line for it.
    #[cfg(feature = "automation")]
    fn dump(&self) -> Value {
        let review = self.review();
        let has_body = self.page.is_some()
            || (self.uses_native_body()
                && !self.loading
                && self.load_error.is_none()
                && !review.options.is_empty());
        json!({
            "review": review.id,
            "status": review.status,
            "option": review.options.get(self.option).map(|o| o.id.clone()),
            "recommended": review.recommended,
            "shot": self.shot,
            "time": self.time,
            "marks": self.marks_on,
            "picked": self.session.shown_draft().picked_ids,
            "showing": self.showing,
            "page": has_body,
            "loading": self.loading,
            "error": self.load_error.as_ref().or(self.session.error.as_ref()),
            "wide": self.widened.is_some(),
            // The answer tray's rows ("Account · One picker") and its Send.
            "tray": self.uses_tray().then(|| {
                let draft = self.session.shown_draft();
                json!({
                    "questions": self
                        .tray_rows()
                        .iter()
                        .filter_map(|(q, _)| q.as_deref())
                        .map(|q| format!("{q} \u{00B7} {}", tray_answer(review, draft, q).words()))
                        .collect::<Vec<_>>(),
                    "send": tray_send_words(
                        self.tray_open(),
                        self.session.can_submit(),
                        self.session.submitting(),
                    )
                    .0,
                })
            }),
        })
    }
}

impl Render for ReviewPane {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = palette(cx);
        let note = |text: &str| crate::files::pane_note(text, p).into_any_element();
        let (main, cwd, is_remote) = self
            .app
            .upgrade()
            .map(|app| {
                let app = app.read(cx);
                let main = app.main_window == window.window_handle();
                let (cwd, is_remote) = app
                    .threads
                    .get(&self.thread_id)
                    .map(|t| (t.cwd.clone(), t.runner_id.is_some()))
                    .unwrap_or((String::new(), self.is_remote));
                (main, cwd, is_remote)
            })
            .unwrap_or((false, String::new(), self.is_remote));
        self.is_remote = is_remote;
        let drawn = self.drawn.clone();
        let track_drawn = move || {
            let drawn = drawn.clone();
            canvas(
                move |bounds, window, _| {
                    // A drag's dimmed copy of the panel places nothing.
                    if window.element_opacity() >= 0.999 {
                        drawn.set((crate::web_panels::frame_now(), bounds));
                    }
                },
                |_, _, _, _| {},
            )
        };
        let body = if !main {
            // Its view is one, kept in the main window (as a url panel's).
            note("This shows when it's in the main window.")
        } else if self.loading {
            let text = self
                .loading_note
                .clone()
                .unwrap_or_else(|| "Loading review…".to_owned());
            h_flex()
                .size_full()
                .items_center()
                .justify_center()
                .gap(px(8.))
                .text_size(px(size::WORK))
                .text_color(p.secondary)
                .child(Spinner::new().color(p.secondary).with_size(px(14.)))
                .child(text)
                .into_any_element()
        } else if let Some(why) = self.load_error.clone() {
            note(&why)
        } else if self.review().options.is_empty() {
            note("This review has nothing to show.")
        } else {
            if page::supported() && self.page.is_none() && !self.page_failed {
                self.open_page(window, cx);
            }
            if !self.uses_native_body() {
                let dark = cx.theme().is_dark();
                let colors = Self::colors(cx);
                let (option, marks) = (self.option, self.marks_on);
                if let Some(page) = self.page.as_mut() {
                    page.sync_pane(self.session.review(), option, marks, dark, &colors);
                }
                track_drawn().size_full().into_any_element()
            } else {
                let option_idx = self.option;
                let option = self.review().options.get(option_idx).cloned();
                match option {
                    Some(option) => div()
                        .relative()
                        .size_full()
                        .child(self.render_native_body(option_idx, &option, &cwd, cx))
                        .child(track_drawn().absolute().inset_0())
                        .into_any_element(),
                    None => note("This review has nothing to show."),
                }
            }
        };
        // Why a tick wasn't saved or the answer didn't go, with recovery
        // actions when the review changed elsewhere so the pane never wedges.
        let conflict = self.session.conflict();
        let error = self.session.error.clone().map(|why| {
            let mut bar = h_flex()
                .flex_none()
                .w_full()
                .items_center()
                .gap(px(8.))
                .px(px(style::COMPOSER_PADDING + 6.))
                .pt(px(6.))
                .text_size(px(size::DETAIL))
                .line_height(px(style::natural_line(size::DETAIL)))
                .child(div().flex_1().min_w_0().text_color(p.failed).child(why));
            if conflict {
                bar = bar
                    .child(
                        div()
                            .id("review-pane-keep-mine")
                            .role(Role::Button)
                            .aria_label("Keep my picks")
                            .flex_none()
                            .px(px(8.))
                            .py(px(2.))
                            .rounded(px(5.))
                            .border_1()
                            .border_color(p.hairline)
                            .hover(move |s| s.bg(p.hover))
                            .text_color(p.fg)
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                                if this.session.keep_my_draft() {
                                    this.edited(cx);
                                }
                            }))
                            .child("Keep mine"),
                    )
                    .child(
                        div()
                            .id("review-pane-use-latest")
                            .role(Role::Button)
                            .aria_label("Use latest review draft")
                            .flex_none()
                            .px(px(8.))
                            .py(px(2.))
                            .rounded(px(5.))
                            .border_1()
                            .border_color(p.hairline)
                            .hover(move |s| s.bg(p.hover))
                            .text_color(p.secondary)
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                                this.session.use_latest();
                                write_drafts(cx);
                                this.tell_box(cx);
                                cx.notify();
                            }))
                            .child("Use latest"),
                    );
            }
            bar
        });
        let show_strip =
            !self.loading && self.load_error.is_none() && self.option < self.review().options.len();
        // Questions get the answer tray; the rest the single strip. Either
        // keeps its height, and the body above scrolls in what's left.
        let bottom = if !show_strip {
            None
        } else if self.uses_tray() {
            Some(self.render_tray(window, cx))
        } else {
            Some(self.render_strip(cx))
        };
        v_flex()
            .id("review-pane")
            .size_full()
            .bg(cx.theme().background)
            .child(div().flex_1().min_h_0().w_full().child(body))
            .children(error)
            .children(bottom)
    }
}

// ---------------------------------------------------------------- the app's side

fn placeholder_review(id: &str, title: Option<&str>) -> DesignReview {
    DesignReview {
        id: id.to_owned(),
        title: title.unwrap_or("Review").to_owned(),
        note: None,
        recommended: None,
        options: Vec::new(),
        status: "pending".to_owned(),
        revision: 0,
        created_at: String::new(),
        updated_at: String::new(),
        draft: ReviewDraft::default(),
        response: None,
        reply_turn_id: None,
    }
}

impl Threadbear {
    /// Opens `review` beside its thread, on `option`. Works on every desktop
    /// OS and for threads on other runners: when a review is a stub (from
    /// `reviews.list` on another runner) or needs its assets fetched locally,
    /// the pane opens immediately with a spinner and loads via `reviews.get`.
    pub(crate) fn open_review_pane(
        &mut self,
        thread_id: &str,
        review: &DesignReview,
        option: Option<usize>,
        cx: &mut Context<Self>,
    ) -> bool {
        let in_main = self.selected.as_deref() == Some(thread_id);
        let in_panel = !in_main && self.has_thread_panel(thread_id, cx);
        if !in_main && !in_panel {
            return false;
        }
        let remote_runner = self
            .threads
            .get(thread_id)
            .and_then(|t| t.runner_id.clone());
        let is_remote = remote_runner.is_some();
        let needs_fetch = review.options.is_empty()
            || (is_remote
                && review.options.iter().any(|o| {
                    let p = &o.image.path;
                    !p.is_empty() && !std::path::Path::new(p).exists()
                }));
        let pane = match open_for(thread_id, cx) {
            Some(pane) => {
                pane.update(cx, |p, cx| {
                    p.is_remote = is_remote;
                    if !needs_fetch {
                        p.show(review.clone(), option, cx);
                    }
                });
                pane
            }
            None => {
                let (app, client) = (cx.entity().downgrade(), self.client.clone());
                let init = PaneInit {
                    thread_id: thread_id.to_owned(),
                    is_remote,
                    review: review.clone(),
                    option: option.unwrap_or(0),
                    placeholder: needs_fetch,
                };
                let pane = cx.new(|cx| ReviewPane::new(app, client, init, cx));
                panes(cx).open.insert(thread_id.to_owned(), pane.clone());
                pane
            }
        };
        if needs_fetch {
            let note = match remote_runner {
                Some(ref runner) => format!("Loading review from {}…", self.runner_name_of(runner)),
                None => "Loading review…".to_owned(),
            };
            let review_id = review.id.clone();
            pane.update(cx, |p, cx| p.begin_load(review_id, option, note, cx));
        }
        self.dock_review_panel(&panel(thread_id), cx);
        cx.notify();
        true
    }

    /// Opens a review by id beside its thread: shows a spinner immediately
    /// while fetching the review (and caching remote assets) via `reviews.get`.
    pub(crate) fn open_review_pane_by_id(
        &mut self,
        thread_id: &str,
        review_id: &str,
        cx: &mut Context<Self>,
    ) {
        let stub = placeholder_review(review_id, None);
        self.open_review_pane(thread_id, &stub, None, cx);
    }

    /// The panel as a tab of the thread's, wide enough for a page.
    fn dock_review_panel(&mut self, panel: &str, cx: &mut Context<Self>) {
        let Some(thread) = panel_thread(panel) else {
            return;
        };
        let Some(pane) = open_for(thread, cx) else {
            return;
        };
        if self.selected.as_deref() == Some(thread) {
            self.dock_thread_tab(panel, None, cx);
        } else {
            self.dock.update(cx, |m, cx| {
                m.show(
                    panel,
                    &[],
                    threadbear_dock::DockDrop::window(threadbear_dock::DockEdge::Right),
                    cx,
                )
            });
        }
        // Worked out here and handed over, where the dock's view would ask
        // its content: that reads this app, which is in the middle of this
        // update.
        let available: HashSet<String> = self
            .dock
            .read(cx)
            .layout()
            .panels()
            .into_iter()
            .filter(|p| self.panel_available(p, cx))
            .collect();
        let dock_width = self.dock.read(cx).controller.bounds.width as f32;
        let (width, keep_main, keep_threads) = (
            review_pane_target_width(
                dock_width,
                style::zoomed(PANE_MIN_WIDTH),
                style::zoomed(PANE_MAX_WIDTH),
            ),
            style::zoomed(PANE_KEEPS),
            style::zoomed(THREADS_KEEPS),
        );
        let keep = |p: &str| {
            if is_left_sidebar_panel(p) {
                keep_threads
            } else {
                keep_main
            }
        };
        let widened = self.dock.update(cx, |m, cx| {
            m.widen_panel_with(panel, width, &keep, &|p: &str| available.contains(p), cx)
        });
        // Nothing changed (wide enough already) leaves an earlier widening's
        // record be, so that one can still be put back. A follow-up widen on
        // the same split chains onto the original pre-widening widths.
        if let Some(widened) = widened {
            pane.update(cx, |p, _| {
                p.widened = Some(match p.widened.take() {
                    Some(prev) => prev.chain(widened),
                    None => widened,
                });
            });
        }
    }

    /// Closes a thread's review panel once its answer has landed, freeing its
    /// widened space. If the user switched threads while the send was in
    /// flight, forgets the saved tab so it doesn't reopen when they return.
    pub(crate) fn close_review_pane(&mut self, thread_id: &str, cx: &mut Context<Self>) {
        let p = panel(thread_id);
        if self.dock.read(cx).layout().contains(&p) {
            self.dock.update(cx, |m, cx| m.close(&p, cx));
            return;
        }
        for saved in self.thread_panels.saved_thread_tabs.values_mut() {
            saved.panels.retain(|id| id != &p);
            if saved.selected.as_deref() == Some(p.as_str()) {
                saved.selected = None;
            }
        }
        if let Some(pane) = panes(cx).open.remove(thread_id) {
            let widened = pane.update(cx, |pane, _| {
                pane.rest();
                pane.widened.take()
            });
            if let Some(widened) = widened {
                self.dock.update(cx, |m, cx| m.restore_width(&widened, cx));
            }
        }
        if let Some(composer) = self.composers.get(thread_id) {
            composer.update(cx, |_, cx| cx.notify());
        }
    }

    /// Puts back any temporary review widening in a layout copy before it's
    /// written to `desktop-settings.json`, so quitting mid-review doesn't
    /// leave the sidebar stuck wide on the next launch.
    pub(crate) fn restore_review_widths(&self, layout: &mut threadbear_dock::DockLayout, cx: &App) {
        let Some(open) = cx.try_global::<Panes>() else {
            return;
        };
        for pane in open.open.values() {
            if let Some(widened) = &pane.read(cx).widened {
                widened.restore(layout);
            }
        }
    }

    /// A thread's review panel again, when the main panel comes back to the
    /// thread or the panels are shown again (thread_panels.rs, shell.rs).
    pub(crate) fn reopen_review_panel(&mut self, panel: &str, cx: &mut Context<Self>) {
        self.dock_review_panel(panel, cx);
    }

    /// After a dock layout change: a review's panel that's gone was closed
    /// (its review is let go) or went with its thread (kept for the thread
    /// coming back, without its page's view). Either way the pane's width
    /// goes back, unless a divider there has been dragged since or another
    /// thread's review is open in its place.
    pub(crate) fn review_panels_layout_changed(
        &mut self,
        _layout: &threadbear_dock::DockLayout,
        cx: &mut Context<Self>,
    ) {
        let current = self.dock.read(cx).layout().clone();
        let gone: Vec<(String, Entity<ReviewPane>)> = cx
            .try_global::<Panes>()
            .map(|p| {
                p.open
                    .iter()
                    .filter(|(thread, _)| !current.contains(&panel(thread)))
                    .map(|(thread, pane)| (thread.clone(), pane.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let active_review = current
            .panels()
            .into_iter()
            .find_map(|p| panel_thread(&p).and_then(|t| open_for(t, cx)));
        for (thread, pane) in gone {
            let widened = pane.update(cx, |p, _| {
                p.rest();
                p.widened.take()
            });
            if let Some(widened) = widened {
                if let Some(other) = &active_review {
                    // Switching straight from one thread's review to another:
                    // keep the widened space and hand the original widths over
                    // so closing the second review puts them back.
                    other.update(cx, |p, _| {
                        if p.widened.is_none() {
                            p.widened = Some(widened);
                        }
                    });
                } else {
                    self.dock.update(cx, |m, cx| m.restore_width(&widened, cx));
                }
            }
            if self.selected.as_deref() == Some(thread.as_str())
                || self.has_thread_panel(&thread, cx)
            {
                panes(cx).open.remove(&thread);
                if let Some(composer) = self.composers.get(&thread) {
                    composer.update(cx, |_, cx| cx.notify());
                }
            }
        }
    }

    pub(crate) fn review_panel_title(&self, panel: &str, cx: &App) -> Option<String> {
        let thread = panel_thread(panel)?;
        Some(match open_for(thread, cx) {
            Some(pane) => pane.read(cx).review().title.clone(),
            None => "Review".to_owned(),
        })
    }

    pub(crate) fn review_panel_icon(&self, panel: &str, cx: &App) -> Option<AnyElement> {
        panel_thread(panel)?;
        Some(
            crate::icons::symbol("rectangle.split.2x1")
                .with_size(px(13.))
                .text_color(cx.theme().muted_foreground)
                .into_any_element(),
        )
    }

    /// The bar's button: the pen, for the agent's marks.
    pub(crate) fn review_panel_buttons(
        &mut self,
        panel: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let thread = panel_thread(panel)?.to_owned();
        let pane = open_for(&thread, cx)?;
        let p = palette(cx);
        let (hover, fg) = (p.hover, p.fg);
        let marks_on = pane.read(cx).marks_on;
        let marks = tipped(
            div()
                .id("review-pane-marks")
                .size(px(26.))
                .flex()
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(px(6.))
                .when(marks_on, |s| s.bg(hover))
                .hover(move |s| s.bg(hover).text_color(fg))
                .cursor_pointer()
                .child(icon(
                    "pencil",
                    size::LABEL,
                    if marks_on { p.fg } else { p.secondary },
                )),
            if marks_on {
                MARKS_ON_TIP
            } else {
                MARKS_OFF_TIP
            },
        )
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |_, _, cx| pane.update(cx, |p, cx| p.toggle_marks(cx)));
        Some(
            h_flex()
                .flex_none()
                .items_center()
                .pr(px(4.))
                .child(marks)
                .into_any_element(),
        )
    }

    pub(crate) fn review_panel_view(
        &mut self,
        panel: &str,
        ghost: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let pane = panel_thread(panel).and_then(|thread| open_for(thread, cx));
        match pane {
            Some(pane) if !ghost => AnyView::from(pane).into_any_element(),
            _ => div()
                .size_full()
                .bg(cx.theme().background)
                .into_any_element(),
        }
    }

    /// `dump`'s `reviewPane`: the open thread's.
    #[cfg(feature = "automation")]
    pub(crate) fn review_pane_dump(&self, cx: &App) -> Value {
        self.selected
            .as_deref()
            .and_then(|thread| open_for(thread, cx))
            .map_or(Value::Null, |pane| pane.read(cx).dump())
    }

    /// The open thread's review strip, for a script's click to scroll an
    /// option's tick into sight: on GitHub's 1024 by 768 Macs the pane shows
    /// only A and part of B (4 Dec).
    #[cfg(feature = "automation")]
    pub(crate) fn review_pane_strip(&self, cx: &App) -> Option<ScrollHandle> {
        let thread = self.selected.as_deref()?;
        Some(open_for(thread, cx)?.read(cx).strip.clone())
    }
}

// ---------------------------------------------------------------- the message box

impl Composer {
    /// This thread's review beside it. None while an older message is being
    /// edited, or the asks card has picks of its own to send.
    fn review_pane(&self, cx: &App) -> Option<Entity<ReviewPane>> {
        if self.editing.is_some() {
            return None;
        }
        open_for(self.thread_id.as_ref()?, cx)
    }

    fn review_pane_picks(&self, cx: &App) -> Option<(Entity<ReviewPane>, Picks)> {
        if !self.card.picks.is_empty() || !self.card.next_picks.is_empty() {
            return None;
        }
        let pane = self.review_pane(cx)?;
        let picks = pane.read(cx).picks()?;
        Some((pane, picks))
    }

    /// Something's ticked on the review beside the thread, so Send has an
    /// answer to send with nothing typed.
    pub(crate) fn has_review_pane_picks(&self, cx: &App) -> bool {
        self.review_pane_picks(cx).is_some()
    }

    /// What's on show beside the thread, for the next message to say.
    pub(crate) fn review_pane_at(&self, cx: &App) -> Option<At> {
        self.review_pane(cx)?.read(cx).at()
    }

    /// The message went with its line: no chip until something else is on show.
    pub(crate) fn review_pane_told(&self, at: &At, cx: &mut Context<Self>) {
        if let Some(pane) = self.review_pane(cx) {
            pane.update(cx, |p, cx| p.settle(at, cx));
        }
    }

    /// Closes the review beside the thread once the user sends a message,
    /// freeing its widened space.
    pub(crate) fn close_review_pane_on_send(&self, cx: &mut Context<Self>) {
        if let Some(pane) = self.review_pane(cx) {
            pane.update(cx, |p, cx| p.close_self(cx));
        }
    }

    /// Over the box: the ticks, so it's plain they go with the message, each
    /// with × to take it back, and what's on show beside the thread.
    pub(crate) fn render_review_pane_chips(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let picks = self.review_pane_picks(cx);
        let at = self.review_pane_at(cx);
        if picks.is_none() && at.is_none() {
            return None;
        }
        let green = style::tick_green(cx);
        let (label, secondary) = (style::label_text(cx), style::secondary_label(cx));
        let remove = |id: ElementId, tip: &'static str| {
            div()
                .id(id)
                .test_support()
                .role(Role::Button)
                .aria_label(tip)
                .cursor_pointer()
                .child(
                    gpui_kit::component::Icon::from(gpui_kit::assets::IconName::X)
                        .with_size(px(10.))
                        .text_color(secondary),
                )
                .tip(tip)
        };
        let mut row = h_flex()
            .id("review-pane-chips")
            .w_full()
            .gap(px(6.))
            .overflow_x_scroll();
        if let Some((pane, picks)) = picks {
            let mut chips: Vec<(Option<String>, String)> = picks
                .picked
                .iter()
                .map(|(id, title)| (Some(id.clone()), format!("{id} \u{00B7} {title}")))
                .collect();
            if picks.none {
                chips.push((None, "None of them".to_owned()));
            }
            for (index, (option, words)) in chips.into_iter().enumerate() {
                let pane = pane.clone();
                row = row.child(
                    h_flex()
                        .id(("review-pane-pick", index))
                        .flex_none()
                        .gap(px(6.))
                        .px(px(9.))
                        .py(px(4.))
                        .rounded_full()
                        .bg(green.opacity(0.14))
                        .border(gpui_kit::px(0.5))
                        .border_color(green.opacity(0.45))
                        .text_size(px(size::CHIP))
                        .line_height(px(style::natural_line(size::CHIP)))
                        .child(
                            div()
                                .max_w(px(260.))
                                .truncate()
                                .text_color(label)
                                .child(words),
                        )
                        .child(
                            remove(
                                ("review-pane-pick-remove", index).into(),
                                "Take this pick back",
                            )
                            .on_click(cx.listener(
                                move |_, _: &ClickEvent, _, cx| {
                                    cx.stop_propagation();
                                    pane.update(cx, |p, cx| match &option {
                                        Some(id) => p.pick(id, cx),
                                        None => p.toggle_none(cx),
                                    });
                                    cx.notify();
                                },
                            )),
                        ),
                );
            }
        }
        if let Some(at) = at {
            let settled = at.clone();
            row = row.child(
                crate::composer_drafts::chip_frame("review-pane-at", cx)
                    .test_support()
                    .role(Role::Group)
                    .aria_label(SharedString::from(format!("Looking at {}", at.label)))
                    .tip(AT_TIP)
                    .child(
                        gpui_kit::component::Icon::from(gpui_kit::assets::IconName::Eye)
                            .with_size(px(11.))
                            .text_color(secondary),
                    )
                    .child(
                        div()
                            .max_w(px(360.))
                            .truncate()
                            .text_color(label)
                            .child(at.label),
                    )
                    .child(
                        remove("review-pane-at-remove".into(), AT_REMOVE_TIP).on_click(
                            cx.listener(move |this, _: &ClickEvent, _, cx| {
                                cx.stop_propagation();
                                this.review_pane_told(&settled, cx);
                                cx.notify();
                            }),
                        ),
                    ),
            );
        }
        Some(row.into_any_element())
    }

    /// The chips as the dump's `composer.reviewPicks` and `composer.reviewAt`.
    #[cfg(feature = "automation")]
    pub(crate) fn review_pane_lines(&self, cx: &App) -> (Vec<String>, Option<String>) {
        let picks = self
            .review_pane_picks(cx)
            .map(|(_, picks)| {
                picks
                    .picked
                    .iter()
                    .map(|(id, title)| format!("{id} \u{00B7} {title}"))
                    .chain(picks.none.then(|| "None of them".to_owned()))
                    .collect()
            })
            .unwrap_or_default();
        (picks, self.review_pane_at(cx).map(|at| at.label))
    }

    /// Send, with something ticked on the review beside the thread: the
    /// box's words and pictures go as the review's answer. False when
    /// there's nothing ticked (or the words are a command), and the message
    /// goes as usual.
    pub(crate) fn send_review_pane_answer(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some((review, _)) = self.review_pane_picks(cx) else {
            return false;
        };
        let Some(pane) = self.pane() else {
            return false;
        };
        let (draft_text, images) = self.draft(cx);
        let words = threadbear_core::composer::sent_text(&draft_text, 1)
            .trim()
            .to_owned();
        // A command is a message of its own, and leaves the ticks alone.
        if words.starts_with('/') {
            return false;
        }
        if let Some(why) = pane.read(cx).cant_send_now() {
            if let Some(app) = self.app.upgrade() {
                app.update(cx, |app, cx| app.show_connection_error(why, cx));
            }
            return true;
        }
        // Which one's on show goes with words about it.
        let at = (!words.is_empty())
            .then(|| self.review_pane_at(cx))
            .flatten();
        let reply = match &at {
            Some(at) => format!("{words}\n\n{}", at.line),
            None => words,
        };
        let restore = RestoreDraft::plain(draft_text, images.clone());
        let composer = cx.entity().downgrade();
        let sent = review.update(cx, |p, cx| {
            p.submit(&reply, images, GiveBack::Composer(restore, composer), cx)
        });
        if sent {
            self.input.update(cx, |s, cx| s.set_value("", window, cx));
            self.forget_chips();
            if let Some(at) = &at {
                self.review_pane_told(at, cx);
            }
            cx.notify();
        }
        // Not sent (a draft that changed elsewhere, say): the pane says why
        // over its strip, and the words stay in the box.
        true
    }
}

#[cfg(test)]
mod tests {
    // Not super::*: gpui_kit's own `test` would come with it.
    use super::{
        asks_several, at_words, clock, panel, panel_thread, review_pane_target_width, tray_answer,
        tray_line, tray_send_words, tray_thumb_size, TrayAnswer, TRAY_BLOCKED_TIP, TRAY_ROW_FIXED,
        TRAY_SEND_TIP, TRAY_THUMB, TRAY_THUMB_GAP, TRAY_THUMB_MIN_WIDTH,
    };
    use serde_json::json;
    use threadbear_core::reducer::DesignReview;

    fn review() -> DesignReview {
        DesignReview::decode(&json!({
            "id": "r1",
            "title": "Email watcher",
            "status": "pending",
            "revision": 1,
            "createdAt": "2026-12-04T00:00:00Z",
            "updatedAt": "2026-12-04T00:00:00Z",
            "draft": { "notes": {} },
            "options": [
                { "id": "A", "title": "Mail activity panel", "image": { "path": "/tmp/a.png", "mediaType": "image/png" },
                  "shots": [
                    { "image": { "path": "/tmp/a.png", "mediaType": "image/png" } },
                    { "title": "Handing one over", "image": { "path": "/tmp/a2.png", "mediaType": "image/png" },
                      "media": { "path": "/tmp/a2.mp4", "mediaType": "video/mp4" } }
                  ] },
                { "id": "B", "title": "Gmail labels", "image": { "path": "/tmp/b.png", "mediaType": "image/png" } }
            ]
        }))
        .expect("a review")
    }

    #[test]
    fn tray_pictures_are_full_size_where_two_fit_and_narrow_in_a_narrow_pane() {
        assert_eq!(tray_thumb_size(0.), TRAY_THUMB);
        assert_eq!(tray_thumb_size(520.), TRAY_THUMB);
        // CI's pane, about 300 pt: two pictures still fit beside the label.
        let (w, h) = tray_thumb_size(300.);
        assert!(w < TRAY_THUMB.0 && w >= TRAY_THUMB_MIN_WIDTH);
        assert!(TRAY_ROW_FIXED + 2. * w + TRAY_THUMB_GAP <= 300.);
        assert_eq!(h, (w * TRAY_THUMB.1 / TRAY_THUMB.0).round());
        assert_eq!(tray_thumb_size(120.).0, TRAY_THUMB_MIN_WIDTH);
    }

    #[test]
    fn a_panel_is_its_threads() {
        assert_eq!(panel_thread(&panel("t1")), Some("t1"));
        assert_eq!(panel_thread("threadbear.review:"), None);
        assert_eq!(panel_thread("threadbear.highlights"), None);
    }

    #[test]
    fn the_chip_and_the_line_say_what_is_on_show() {
        let review = review();
        // An option with one picture is just itself.
        assert_eq!(
            at_words(&review, &review.options[1], 0, None),
            (
                "B \u{00B7} Gmail labels".to_owned(),
                "(Looking at \"B. Gmail labels\" in the review \"Email watcher\")".to_owned()
            )
        );
        // One of several says which, by its title or its place.
        let (label, line) = at_words(&review, &review.options[0], 0, None);
        assert_eq!(label, "A \u{00B7} Mail activity panel \u{203A} 1 of 2");
        assert_eq!(
            line,
            "(Looking at \"A. Mail activity panel\" in the review \"Email watcher\", shot 1 of 2)"
        );
        // A clip part-way through says how far in.
        let (label, line) = at_words(&review, &review.options[0], 1, Some(64));
        assert_eq!(
            label,
            "A \u{00B7} Mail activity panel \u{203A} Handing one over \u{00B7} 1:04"
        );
        assert_eq!(
            line,
            "(Looking at \"A. Mail activity panel\" in the review \"Email watcher\", shot 2 of 2, \"Handing one over\", 1:04 into the clip)"
        );
        assert_eq!(clock(5), "0:05");
    }

    #[test]
    fn the_tray_says_each_questions_answer_and_what_send_needs() {
        let mut review = review();
        review.options[0].question = Some("Panel".into());
        review.options[1].question = Some("Labels".into());
        let mut draft = review.draft.clone();
        assert_eq!(tray_answer(&review, &draft, "Panel"), TrayAnswer::Open);
        assert_eq!(TrayAnswer::Open.words(), "Pick one");
        draft.picked_ids = vec!["A".into()];
        assert_eq!(
            tray_answer(&review, &draft, "Panel"),
            TrayAnswer::Picked("Mail activity panel".into())
        );
        draft.later = vec!["Labels".into()];
        assert_eq!(tray_answer(&review, &draft, "Labels"), TrayAnswer::Later);
        draft.later.clear();
        draft.none_for = vec!["Labels".into()];
        assert_eq!(
            tray_answer(&review, &draft, "Labels").words(),
            "None of these"
        );
        // Send says how many are left, and only sends once none are.
        assert_eq!(
            tray_send_words(2, false, false),
            ("Answer 2 more".to_owned(), TRAY_BLOCKED_TIP)
        );
        assert_eq!(
            tray_send_words(0, true, false),
            ("Send".to_owned(), TRAY_SEND_TIP)
        );
        assert_eq!(tray_send_words(0, true, true).0, "Sending…");
        assert_ne!(tray_send_words(0, false, false).1, TRAY_SEND_TIP);
    }

    #[test]
    fn one_question_is_an_ordinary_review_and_the_tray_line_says_each_pick() {
        let mut review = review();
        assert!(!asks_several(&review));
        review.options[0].question = Some("Panel".into());
        review.options[1].question = Some("Panel".into());
        assert!(!asks_several(&review), "one question name is no tray");
        review.options[1].question = Some("Labels".into());
        assert!(asks_several(&review));
        let mut draft = review.draft.clone();
        assert_eq!(
            tray_line(&review, &draft),
            "(Picks in the review \"Email watcher\": Panel: not yet, Labels: not yet)"
        );
        draft.picked_ids = vec!["A".into()];
        draft.later = vec!["Labels".into()];
        assert_eq!(
            tray_line(&review, &draft),
            "(Picks in the review \"Email watcher\": Panel: A, Labels: later)"
        );
    }

    #[test]
    fn review_pane_target_scales_with_window_between_floor_and_cap() {
        // Small / unlaid-out windows clamp up to the 700 pt floor.
        assert_eq!(review_pane_target_width(0., 700., 1400.), 700.);
        assert_eq!(review_pane_target_width(1200., 700., 1400.), 700.);
        // Laptop and desktop windows take half the dock.
        assert_eq!(review_pane_target_width(1464., 700., 1400.), 732.);
        assert_eq!(review_pane_target_width(2421., 700., 1400.), 1210.5);
        // Ultrawide docks stop at the 1,400 pt cap.
        assert_eq!(review_pane_target_width(3552., 700., 1400.), 1400.);
        // Zoomed bounds scale the floor and cap together.
        assert_eq!(review_pane_target_width(1464., 875., 1750.), 875.);
        assert_eq!(review_pane_target_width(3552., 875., 1750.), 1750.);
    }
}
