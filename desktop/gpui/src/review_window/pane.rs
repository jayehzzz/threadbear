// A design review beside its thread (the reviewPane experiment,
// runner/src/experiments/reviewPane.md): the review's card opens it as a tab
// in the pane on the right, in place of the comparison window. One option at
// a time, its pictures, pages, clips and sounds one under the other with the
// agent's notes under each; along the bottom, in line with the message box, a
// small picture of every option to flick between and tick. Mike, 4 Dec 2026,
// after four rounds of sketches: "like what we're doing with Storybook,
// having a more deep integration with the main chat panel so it knows what
// we are looking at".
//
// The option's page is the sealed web view the comparison board uses
// (html_canvas.rs) showing another document (web/src/review-pane-host.tsx):
// GPUI can't draw over a native view, so the marks on a live page and the
// notes that point at them have to be in the page. The bar's pen and the
// strip of options are GPUI's.
//
// What ties it to the thread is in the message box (composer.rs): the ticks
// show over it as chips and Send sends them with its words as the review's
// answer (`reviews.respond`, as the window's Send), and a chip says which
// option and shot is on show, which the next message carries a line about,
// as the Storybook chip does (story_chip.rs).
//
// It keeps a `ReviewSession`, as the window does, so the draft, its saves and
// their conflicts follow the same rules (core/src/review.rs), and a window
// open on the same review stays in step through the runner.
use super::{queued_answer, reviews, riding_out, write_drafts};
use crate::app::Threadbear;
use crate::call;
use crate::composer::{Composer, RestoreDraft};
use crate::highlights::{icon, palette, tipped};
use crate::style::{self, px, size};
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;
use threadbear_client::runner::Client;
use threadbear_core::reducer::{DesignReview, ImageRef, ReviewOption};
use threadbear_core::review::{self as rules, ReviewSession};

pub(crate) const EXPERIMENT: &str = "reviewPane";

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

pub(crate) const MARKS_ON_TIP: &str =
    "Hide the agent's marks. One still shows while you point at its note";
pub(crate) const MARKS_OFF_TIP: &str = "Show the agent's marks on the pictures";
pub(crate) const WINDOW_TIP: &str =
    "Open in the comparison window, to see them side by side or mark them up";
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
    pub(super) use html_canvas::{CanvasEvent as Event, HtmlCanvas as Page};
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

    impl Page {
        pub(super) fn mark_ready(&mut self) {}
        pub(super) fn place(&self, _x: f32, _y: f32, _w: f32, _h: f32, _hidden: bool) {}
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

/// Whether the experiment's on, and each thread's review open beside it. A
/// global: the message box asks from inside its own draw, where it can't
/// read the app.
#[derive(Default)]
struct Panes {
    on: bool,
    open: HashMap<String, Entity<ReviewPane>>,
}

impl Global for Panes {}

fn panes(cx: &mut App) -> &mut Panes {
    if !cx.has_global::<Panes>() {
        cx.set_global(Panes::default());
    }
    cx.global_mut::<Panes>()
}

pub(crate) fn set_on(on: bool, cx: &mut App) {
    if cx.try_global::<Panes>().map(|p| p.on) != Some(on) {
        panes(cx).on = on;
    }
}

fn is_on(cx: &App) -> bool {
    cx.try_global::<Panes>().is_some_and(|p| p.on)
}

fn open_for(thread_id: &str, cx: &App) -> Option<Entity<ReviewPane>> {
    cx.try_global::<Panes>()?.open.get(thread_id).cloned()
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
    session: ReviewSession,
    /// The option on show.
    option: usize,
    /// The agent's marks drawn on the pictures all the time (the bar's
    /// pen); off, one shows only while its note is pointed at.
    marks_on: bool,
    /// The shot in view, and how far into its clip or sound it is, as the
    /// page last said.
    shot: usize,
    time: Option<u64>,
    /// The option and shot already told with a message, or taken off the
    /// box with ×: no chip for it until something else is on show.
    told: Option<(String, usize, usize)>,
    page: Option<page::Page>,
    page_failed: bool,
    _events: Option<Task<()>>,
    /// The frame the page's place was last drawn in, and where.
    drawn: Rc<Cell<(u64, Bounds<Pixels>)>>,
    /// The page is in sight (`sweep`).
    showing: bool,
    /// What opening it changed of the dock's widths, to put back.
    widened: Option<threadbear_dock::Widened>,
    strip: ScrollHandle,
    /// The save a moment after the last tick.
    save_timer: Option<Task<()>>,
    /// The save or send on its way: kept, as a dropped task stops.
    save_task: Option<Task<()>>,
    call_task: Option<Task<()>>,
}

impl ReviewPane {
    fn new(
        app: WeakEntity<Threadbear>,
        client: Arc<Client>,
        thread_id: &str,
        review: DesignReview,
        option: usize,
        cx: &mut Context<Self>,
    ) -> Self {
        let cache = reviews(cx).drafts.clone();
        ReviewPane {
            app,
            client,
            thread_id: thread_id.to_owned(),
            option: option.min(review.options.len().saturating_sub(1)),
            session: ReviewSession::new(thread_id, review, cache),
            marks_on: true,
            shot: 0,
            time: None,
            told: None,
            page: None,
            page_failed: false,
            _events: None,
            drawn: Rc::new(Cell::new((0, Bounds::default()))),
            showing: false,
            widened: None,
            strip: ScrollHandle::new(),
            save_timer: None,
            save_task: None,
            call_task: None,
        }
    }

    fn review(&self) -> &DesignReview {
        self.session.review()
    }

    /// The card pressed again, or another review's: this one, on `option`.
    fn show(&mut self, review: DesignReview, option: Option<usize>, cx: &mut Context<Self>) {
        if review.id != self.review().id {
            self.take(review, cx);
        } else if review.revision != self.review().revision || review.status != self.review().status
        {
            self.session.receive(review);
        }
        if let Some(option) = option {
            self.go(option, cx);
        }
        cx.notify();
    }

    /// Another review in this one's place, on the same option if it has one.
    fn take(&mut self, review: DesignReview, cx: &mut Context<Self>) {
        let cache = reviews(cx).drafts.clone();
        self.option = self.option.min(review.options.len().saturating_sub(1));
        self.session = ReviewSession::new(&self.thread_id, review, cache);
        (self.shot, self.time) = (0, None);
        (self.save_timer, self.save_task, self.call_task) = (None, None, None);
    }

    fn receive(&mut self, review: DesignReview, cx: &mut Context<Self>) {
        let has = self.review();
        let became_answered =
            review.id == has.id && has.is_pending() && review.status == "answered";
        if review.id == has.id {
            if review.revision == has.revision && review.status == has.status {
                return;
            }
            self.session.receive(review);
        } else if review.is_pending() && review.created_at > has.created_at {
            // The agent's next one (the same options changed as asked, say).
            self.take(review, cx);
        } else {
            return;
        }
        self.tell_box(cx);
        if became_answered {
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
        self.option = option;
        (self.shot, self.time) = (0, None);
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
    fn tell_box(&self, cx: &mut Context<Self>) {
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
        self.showing = show && self.page.is_some();
        if let Some(page) = self.page.as_mut() {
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
        }
        was != self.showing
    }

    /// The thread's gone from the main panel: its page's view is let go, and
    /// made again when the thread comes back.
    fn rest(&mut self) {
        self.page = None;
        self._events = None;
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
            #[cfg(target_os = "macos")]
            _ => {}
        }
    }

    // ------------------------------------------------------------ ticks and the answer

    /// The ticks waiting to go with the next message.
    pub(crate) fn picks(&self) -> Option<Picks> {
        let draft = self.session.draft();
        if !self.review().is_pending()
            || self.session.submitting()
            || (draft.picked_ids.is_empty() && !draft.none)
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
        if !self.showing {
            return None;
        }
        let review = self.review();
        let option = review.options.get(self.option)?;
        let key = (review.id.clone(), self.option, self.shot);
        if self.told.as_ref() == Some(&key) {
            return None;
        }
        let (label, line) = at_words(review, option, self.shot, self.time);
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

    /// The draft changed: kept here at once, saved to the runner a moment
    /// after the last change (the window's `edited`).
    fn edited(&mut self, cx: &mut Context<Self>) {
        write_drafts(cx);
        if self.session.autosaves() {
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

    /// The message box's Send with something ticked here: its words and
    /// pictures are the review's reply, and the ticks go with them
    /// (`reviews.respond`, as the window's Send). False when it can't go, and
    /// nothing has changed. A send that fails gives the box its words back
    /// and says why over the strip.
    pub(crate) fn submit(
        &mut self,
        words: &str,
        images: Vec<ImageRef>,
        restore: RestoreDraft,
        composer: WeakEntity<Composer>,
        cx: &mut Context<Self>,
    ) -> bool {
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
            let answered = match riding_out(client.clone(), "reviews.respond", params, cx).await {
                Ok(v) => {
                    let answered = DesignReview::decode(&v["review"]);
                    // Behind the running turn: shown in the thread now.
                    if let Some(queued) = answered.as_ref().and_then(|_| queued_answer(&v)) {
                        cx.update(|cx| crate::thread::review_answer_queued(&thread_id, queued, cx));
                    }
                    this.update(cx, |this, _| {
                        if !still(this) {
                            return false;
                        }
                        match answered {
                            Some(answered) => this.session.submit_done(answered),
                            None => this.session.submit_failed_then_loaded(&sent, None),
                        }
                        this.review().status == "answered"
                    })
                    .unwrap_or(false)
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
                            return false;
                        }
                        this.session.submit_failed_then_loaded(&sent, latest);
                        this.review().status == "answered"
                    })
                    .unwrap_or(false)
                }
            };
            this.update(cx, |this, cx| {
                // The words go back in the box, where they can be seen and
                // changed; the ticks stay.
                if !answered && typed {
                    if still(this) {
                        this.session.set_reply_with_pictures("", Vec::new());
                    }
                    if let Some(composer) = composer.upgrade() {
                        composer.update(cx, |c, cx| c.restore_draft(restore, cx));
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
                .child(
                    img(crate::rows::markdown::file_picture(&shots[0].image.path))
                        .size_full()
                        .object_fit(ObjectFit::Cover),
                )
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
            if review.recommended.as_deref() == Some(option.id.as_str()) {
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
            "page": self.page.is_some(),
            "error": self.session.error,
            "wide": self.widened.is_some(),
        })
    }
}

impl Render for ReviewPane {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = palette(cx);
        let note = |text: &str| crate::files::pane_note(text, p).into_any_element();
        let main = self
            .app
            .upgrade()
            .is_some_and(|app| app.read(cx).main_window == window.window_handle());
        let body = if !main {
            // Its view is one, kept in the main window (as a url panel's).
            note("This shows when it's in the main window.")
        } else if self.review().options.is_empty() {
            note("This review has nothing to show.")
        } else {
            if self.page.is_none() && !self.page_failed {
                self.open_page(window, cx);
            }
            let dark = cx.theme().is_dark();
            let colors = Self::colors(cx);
            let (option, marks) = (self.option, self.marks_on);
            match self.page.as_mut() {
                None => note("This Mac can't show a review here. Its button on the bar opens it in a window."),
                Some(page) => {
                    page.sync_pane(self.session.review(), option, marks, dark, &colors);
                    let drawn = self.drawn.clone();
                    canvas(
                        move |bounds, window, _| {
                            // A drag's dimmed copy of the panel places nothing.
                            if window.element_opacity() >= 0.999 {
                                drawn.set((crate::web_panels::frame_now(), bounds));
                            }
                        },
                        |_, _, _, _| {},
                    )
                    .size_full()
                    .into_any_element()
                }
            }
        };
        // Why a tick wasn't saved or the answer didn't go.
        let error = self.session.error.clone().map(|why| {
            div()
                .flex_none()
                .w_full()
                .px(px(style::COMPOSER_PADDING + 6.))
                .pt(px(6.))
                .text_size(px(size::DETAIL))
                .line_height(px(style::natural_line(size::DETAIL)))
                .text_color(p.failed)
                .child(why)
        });
        v_flex()
            .id("review-pane")
            .size_full()
            .bg(cx.theme().background)
            .child(div().flex_1().min_h_0().w_full().child(body))
            .children(error)
            .child(self.render_strip(cx))
    }
}

// ---------------------------------------------------------------- the app's side

impl Threadbear {
    /// Opens `review` beside its thread, on `option`. False when it can't be
    /// (the experiment's off, another Mac's review, a thread that isn't the
    /// one in the main panel, no web view on this machine): the caller opens
    /// the window, as before.
    pub(crate) fn open_review_pane(
        &mut self,
        thread_id: &str,
        review: &DesignReview,
        option: Option<usize>,
        cx: &mut Context<Self>,
    ) -> bool {
        let here = self
            .threads
            .get(thread_id)
            .is_some_and(|t| t.runner_id.is_none());
        if !is_on(cx)
            || !page::supported()
            || !here
            || self.selected.as_deref() != Some(thread_id)
            || review.options.is_empty()
        {
            return false;
        }
        match open_for(thread_id, cx) {
            Some(pane) => pane.update(cx, |p, cx| p.show(review.clone(), option, cx)),
            None => {
                let (app, client) = (cx.entity().downgrade(), self.client.clone());
                let (id, review) = (thread_id.to_owned(), review.clone());
                let pane =
                    cx.new(|cx| ReviewPane::new(app, client, &id, review, option.unwrap_or(0), cx));
                panes(cx).open.insert(thread_id.to_owned(), pane);
            }
        }
        self.dock_review_panel(&panel(thread_id), cx);
        cx.notify();
        true
    }

    /// The panel as a tab of the thread's, wide enough for a page.
    fn dock_review_panel(&mut self, panel: &str, cx: &mut Context<Self>) {
        let Some(pane) = panel_thread(panel).and_then(|thread| open_for(thread, cx)) else {
            return;
        };
        self.dock_thread_tab(panel, None, cx);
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
            if self.selected.as_deref() == Some(thread.as_str()) {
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

    /// The bar's buttons: the pen, for the agent's marks, and the way into
    /// the comparison window.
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
        let button = |id: &'static str, symbol: &str, lit: bool| {
            div()
                .id(id)
                .size(px(26.))
                .flex()
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(px(6.))
                .when(lit, |s| s.bg(hover))
                .hover(move |s| s.bg(hover).text_color(fg))
                .cursor_pointer()
                .child(icon(
                    symbol,
                    size::LABEL,
                    if lit { p.fg } else { p.secondary },
                ))
        };
        let marks = {
            let pane = pane.clone();
            tipped(
                button("review-pane-marks", "pencil", marks_on),
                if marks_on {
                    MARKS_ON_TIP
                } else {
                    MARKS_OFF_TIP
                },
            )
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(move |_, _, cx| pane.update(cx, |p, cx| p.toggle_marks(cx)))
        };
        let app = cx.entity().downgrade();
        let window = tipped(
            button(
                "review-pane-window",
                "arrow.up.left.and.arrow.down.right",
                false,
            ),
            WINDOW_TIP,
        )
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |_, window, cx| {
            let (review, at) = {
                let p = pane.read(cx);
                (p.review().clone(), (p.option, p.shot))
            };
            app.update(cx, |t, cx| {
                t.open_review_window(&thread, review, Some(at), window, cx)
            })
            .ok();
        });
        Some(
            h_flex()
                .flex_none()
                .items_center()
                .pr(px(4.))
                .child(marks)
                .child(window)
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
        let sent = review.update(cx, |p, cx| p.submit(&reply, images, restore, composer, cx));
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
    use super::{at_words, clock, panel, panel_thread, review_pane_target_width};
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
