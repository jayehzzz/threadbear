// Design reviews (`show_options`, docs/protocol/events.md): opened beside the
// thread in its own right-hand pane (`pane.rs`). On macOS 14+ the option view
// runs in the sealed WKWebView (`html_canvas.rs`); on Windows, Linux and older
// macOS it renders directly in GPUI (`pane/native_body.rs`). Threads on other
// runners load and answer reviews through Convex (`relay.ts`).
//
// Ways in: the review card's button and option tiles (`rows/cards.rs`), a
// `review:` link in a reply or on an ask (`reply_links.rs`), and the bar over
// a thread with reviews waiting (`pending_reviews_bar` here).
use crate::app::Threadbear;
use crate::call;
use crate::spinner::Spinner;
use crate::style::{self, px};
use crate::tips::Tip as _;
use gpui_kit::assets::IconName;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Icon, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::ops::Range;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use threadbear_client::runner::{Client, RpcError};
use threadbear_core::open_policy::Origin;
use threadbear_core::reducer::DesignReview;
use threadbear_core::review::{self as rules, DraftCache, SharedDraftCache};

#[cfg(target_os = "macos")]
mod card_watch;
#[cfg(target_os = "macos")]
mod html_canvas;
mod pane;
pub(crate) use pane::{
    edit_page_command, is_open as review_pane_is_open, panel_thread as review_panel_thread,
    receive_event as review_pane_event, sweep as sweep_review_panes, ReviewPane,
};

// ---------------------------------------------------------------- shared drafts and pending list

/// Review drafts kept on this computer and the pending-reviews bar popover.
pub(crate) struct Reviews {
    /// Unsent review ticks kept locally, by thread and review, so a draft
    /// survives a runner that's away, a closed pane and a quit.
    drafts: SharedDraftCache,
    drafts_path: Option<PathBuf>,
    /// The pending-reviews bar's popover while open.
    pending: Option<PendingList>,
}

impl Global for Reviews {}

struct PendingList {
    thread_id: String,
    loading: bool,
    reviews: Vec<DesignReview>,
    error: Option<String>,
}

fn reviews(cx: &mut App) -> &mut Reviews {
    if !cx.has_global::<Reviews>() {
        let path = threadbear_client::config::RunnerConfig::from_env()
            .home
            .join("desktop-review-drafts.json");
        let cache = std::fs::read(&path)
            .ok()
            .and_then(|data| serde_json::from_slice::<Value>(&data).ok())
            .map(|v| DraftCache::decode(&v))
            .unwrap_or_default();
        cx.set_global(Reviews {
            drafts: std::rc::Rc::new(std::cell::RefCell::new(cache)),
            drafts_path: Some(path),
            pending: None,
        });
    }
    cx.global_mut::<Reviews>()
}

/// From `reviews.respond`'s answer, its `queued`: an answer the runner holds
/// behind the running turn, with the id of the turn it goes as.
fn queued_answer(v: &Value) -> Option<crate::thread::QueuedAnswer> {
    let queued = &v["queued"];
    let images = queued
        .get("images")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(threadbear_core::reducer::ImageRef::decode)
                .collect()
        })
        .unwrap_or_default();
    Some(crate::thread::QueuedAnswer {
        turn_id: v.get("turnId")?.as_str()?.to_owned(),
        text: queued.get("text")?.as_str()?.to_owned(),
        images,
        after_seq: queued.get("afterSeq")?.as_i64()?,
    })
}

/// Writes the drafts kept here if they've changed: whole, renamed into place
/// and readable only by Mike's account.
fn write_drafts(cx: &mut App) {
    let reviews = reviews(cx);
    if !reviews.drafts.borrow_mut().take_changed() {
        return;
    }
    let Some(path) = reviews.drafts_path.clone() else {
        return;
    };
    let cache = reviews.drafts.borrow();
    let result = if cache.is_empty() {
        match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    } else {
        threadbear_core::private_file::write(
            &path,
            &serde_json::to_vec(&cache.encode()).unwrap_or_default(),
        )
    };
    if let Err(e) = result {
        use std::io::Write as _;
        let _ = writeln!(
            std::io::stderr(),
            "threadbear: couldn't save the review drafts: {e}"
        );
    }
}

/// A call to the runner that waits out one that's restarting: an identical
/// answer to a review already answered returns the first one.
async fn riding_out(
    client: Arc<Client>,
    method: &'static str,
    params: Value,
    cx: &mut AsyncApp,
) -> Result<Value, RpcError> {
    let deadline = Instant::now() + Duration::from_millis(rules::RECONNECT_WAIT_MS);
    loop {
        match call(client.clone(), method, params.clone()).await {
            Err(e) if rules::runner_away(e.code) && Instant::now() < deadline => {
                cx.background_executor()
                    .timer(Duration::from_millis(250))
                    .await
            }
            other => return other,
        }
    }
}

/// Inline markdown for a review note: bold, italic, mono code and links
/// opened through the open gate, keeping the surrounding line height.
pub(crate) fn inline_note(
    id: impl Into<ElementId>,
    source: &str,
    color: Hsla,
    origin: Origin,
    cwd: &str,
    cx: &App,
) -> AnyElement {
    let (base, mono, link_color) = (
        cx.theme().font_family.clone(),
        cx.theme().mono_font_family.clone(),
        style::link_text(cx),
    );
    let mut text = String::new();
    let mut runs: Vec<TextRun> = vec![];
    let mut links: Vec<(Range<usize>, std::sync::Arc<str>)> = vec![];
    for run in rules::inline_markdown(source) {
        let start = text.len();
        text.push_str(&run.text);
        let mut face = font(if run.code { mono.clone() } else { base.clone() });
        if run.bold {
            face.weight = FontWeight::BOLD;
        }
        if run.italic {
            face.style = FontStyle::Italic;
        }
        runs.push(TextRun {
            len: run.text.len(),
            font: face,
            color: if run.link.is_some() {
                link_color
            } else {
                color
            },
            background_color: None,
            underline: None,
            strikethrough: None,
        });
        if let Some(url) = run.link {
            links.push((start..text.len(), url));
        }
    }
    let styled = StyledText::new(text).with_runs(runs);
    if links.is_empty() {
        return styled.into_any_element();
    }
    let (ranges, urls): (Vec<Range<usize>>, Vec<std::sync::Arc<str>>) = links.into_iter().unzip();
    let cwd = cwd.to_owned();
    InteractiveText::new(id, styled)
        .on_click(ranges, move |ix, _, cx| {
            crate::open_gate::open_link(&urls[ix], origin, &cwd, cx)
        })
        .into_any_element()
}

// ---------------------------------------------------------------- entry points

impl Threadbear {
    /// Opens a design review beside its thread.
    pub(crate) fn open_review(
        &mut self,
        thread_id: &str,
        review: DesignReview,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_review_where(thread_id, review, None, window, cx);
    }

    /// Opens a design review beside its thread, optionally on a specific
    /// `(option, shot)` index.
    pub(crate) fn open_review_where(
        &mut self,
        thread_id: &str,
        review: DesignReview,
        at: Option<(usize, usize)>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_review_pane(thread_id, &review, at.map(|(option, _)| option), cx);
    }

    /// Opens a review by id beside its thread: shows a spinner immediately
    /// while loading via `reviews.get`.
    pub(crate) fn open_review_by_id(
        &mut self,
        thread_id: &str,
        review_id: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_review_pane_by_id(thread_id, review_id, cx);
    }

    /// Bar over a thread when one or more reviews are waiting: lists them so
    /// even reviews paged out of a long transcript are one click away.
    pub(crate) fn pending_reviews_bar(
        &mut self,
        thread: &threadbear_core::inbox::ThreadSummary,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let count = thread.pending_reviews.unwrap_or(0);
        if count == 0 {
            return None;
        }
        let secondary = style::secondary_text(cx);
        let id = thread.id.clone();
        let open = reviews(cx)
            .pending
            .as_ref()
            .is_some_and(|p| p.thread_id == id);
        let button = crate::highlights::tipped(
            h_flex()
                .id("pending-reviews")
                .relative()
                .gap(px(6.))
                .items_center()
                .cursor_pointer(),
            "Review the options the agent made beside the thread",
        )
        .on_click(
            cx.listener(move |this, _: &ClickEvent, _, cx| this.toggle_pending_reviews(&id, cx)),
        )
        .child(
            Icon::new(IconName::Images)
                .with_size(px(13.))
                .text_color(secondary),
        )
        .child(
            div()
                .text_color(secondary)
                .child(rules::pending_button_title(count)),
        )
        .when(open, |s| s.child(self.render_pending_list(cx)));
        Some(
            h_flex()
                .flex_none()
                .px(px(20.))
                .py(px(9.))
                .border_b_1()
                .border_color(style::hairline(cx))
                .text_size(px(style::size::WORK))
                .line_height(px(style::natural_line(style::size::WORK)))
                .child(button)
                .into_any_element(),
        )
    }

    fn toggle_pending_reviews(&mut self, thread_id: &str, cx: &mut Context<Self>) {
        if reviews(cx)
            .pending
            .as_ref()
            .is_some_and(|p| p.thread_id == thread_id)
        {
            reviews(cx).pending = None;
            cx.notify();
            return;
        }
        reviews(cx).pending = Some(PendingList {
            thread_id: thread_id.to_owned(),
            loading: true,
            reviews: vec![],
            error: None,
        });
        cx.notify();
        let (client, id) = (self.client.clone(), thread_id.to_owned());
        cx.spawn(async move |this, cx| {
            let res = call(client, "reviews.list", json!({ "threadId": id })).await;
            this.update(cx, |_, cx| {
                if let Some(list) = reviews(cx).pending.as_mut().filter(|p| p.thread_id == id) {
                    list.loading = false;
                    match res {
                        Ok(v) => {
                            list.reviews = v["reviews"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(DesignReview::decode)
                                .collect()
                        }
                        Err(e) => list.error = Some(e.message),
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn render_pending_list(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let (bg, border, secondary) = (
            cx.theme().popover,
            cx.theme().border,
            style::secondary_text(cx),
        );
        let hover = style::hover_fill(cx);
        let Some(list) = cx.try_global::<Reviews>().and_then(|r| r.pending.as_ref()) else {
            return div().into_any_element();
        };
        let (thread_id, loading, error, shown) = (
            list.thread_id.clone(),
            list.loading,
            list.error.clone(),
            list.reviews.clone(),
        );
        let mut column = v_flex().gap(px(12.)).text_size(px(style::size::WORK));
        if loading {
            column = column.child(Spinner::new().color(secondary).with_size(px(13.)));
        }
        if let Some(error) = &error {
            column = column.child(div().text_color(secondary).child(error.clone()));
        }
        for (i, review) in shown.iter().enumerate() {
            let (open, id) = (review.clone(), thread_id.clone());
            let count = (!review.options.is_empty()).then(|| rules::options_count(review));
            // Named by its title, for screen readers and the specs, which
            // press the review "Account picker" in the list.
            column = column.child(
                crate::a11y::A11yRole::a11y_role(
                    h_flex()
                        .id(("pending-review", i))
                        .gap(px(18.))
                        .items_center()
                        .rounded(px(5.))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .test_support(),
                    Role::Button,
                )
                .aria_label(review.title.clone())
                .tip("Open this review")
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    reviews(cx).pending = None;
                    this.open_review(&id, open.clone(), window, cx);
                    cx.notify();
                }))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .child(review.title.clone()),
                )
                .children(count.map(|c| div().flex_none().text_color(secondary).child(c))),
            );
        }
        if !loading && shown.is_empty() && error.is_none() {
            column = column.child(div().text_color(secondary).child("No reviews waiting."));
        }
        deferred(
            anchored().child(
                div()
                    .id("pending-reviews-list")
                    .occlude()
                    .mt(px(24.))
                    .min_w(px(300.))
                    .p(px(16.))
                    .rounded(px(12.))
                    .bg(bg)
                    .border_1()
                    .border_color(border)
                    .shadow_lg()
                    .on_mouse_down_out(cx.listener(|_, _: &MouseDownEvent, _, cx| {
                        reviews(cx).pending = None;
                        cx.notify();
                    }))
                    .child(column),
            ),
        )
        .with_priority(2)
        .into_any_element()
    }
}

impl crate::thread::ThreadPane {
    /// The review card's button (`rows/cards.rs`). Deferred so a link followed
    /// from inside an update doesn't re-enter `Threadbear`.
    pub(crate) fn open_review(
        &mut self,
        review: DesignReview,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_review_at(review, None, window, cx);
    }

    /// The same on one option, for its picture on the card.
    pub(crate) fn open_review_at(
        &mut self,
        review: DesignReview,
        option: Option<usize>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(app) = self.composer.read(cx).app.upgrade() else {
            return;
        };
        let id = self.summary.id.clone();
        window.defer(cx, move |window, cx| {
            app.update(cx, |t, cx| {
                t.open_review_where(&id, review, option.map(|o| (o, 0)), window, cx)
            })
        });
    }

    /// A `review:` link in a reply or on an ask: the thread's review with that
    /// id, or fetched via `reviews.get` when paged out or on another runner.
    pub(crate) fn open_review_link(
        &mut self,
        rest: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(id) = rules::link_review_id(rest) else {
            return;
        };
        match rules::find_review(&id, self.feed.model().rows()).cloned() {
            Some(review) => self.open_review(review, window, cx),
            None => {
                if let Some(app) = self.composer.read(cx).app.upgrade() {
                    let thread_id = self.summary.id.clone();
                    window.defer(cx, move |window, cx| {
                        app.update(cx, |t, cx| t.open_review_by_id(&thread_id, &id, window, cx))
                    });
                }
            }
        }
    }
}
