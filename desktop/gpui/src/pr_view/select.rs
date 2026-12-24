// The little bar over words selected in a PR's description or comments:
// Quote, into the reply box, and Copy. It looks and goes where a message's
// does (selection_bar.rs, whose drawing it shares), without Explain, which
// is about a message in a thread.

use crate::highlights::SidePane;
use crate::selection_bar::{
    bar_divider, bar_frame, bar_item, bar_spot, float_bar, painted_ends, plain_for_copy,
    put_on_clipboard,
};
use crate::style;
use gpui_kit::base::{SelectionFormat, TextSelection, TextViewState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::selection_copy::selection_html;

/// A press in a PR's words: whose (none for the description), and where.
pub(super) struct Press {
    url: String,
    entry: Option<String>,
    at: Point<Pixels>,
}

/// The bar while it's up.
pub(super) struct Bar {
    url: String,
    entry: Option<String>,
    /// The Markdown they came from, as the reply box takes Markdown.
    source: String,
    words: String,
    html: String,
    first: Point<Pixels>,
    last: Point<Pixels>,
    drawn: Option<Bounds<Pixels>>,
    placed: Option<(Point<Pixels>, Point<Pixels>)>,
}

impl SidePane {
    /// Marks an entry's words (or the description's) as ones a selection can
    /// start in. It doesn't take the press.
    pub(super) fn selectable(
        &self,
        url: &str,
        entry: Option<&str>,
        words: impl IntoElement,
        cx: &mut Context<Self>,
    ) -> Div {
        let (url, entry) = (url.to_owned(), entry.map(str::to_owned));
        div()
            .capture_any_mouse_down(cx.listener(move |this, e: &MouseDownEvent, _, _| {
                this.prs.press = (e.button == MouseButton::Left).then(|| Press {
                    url: url.clone(),
                    entry: entry.clone(),
                    at: e.position,
                });
            }))
            .child(words)
    }

    /// The bar over this PR's selection, if it's up.
    pub(super) fn selection_bar(
        &mut self,
        url: &str,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let bar = self.prs.bar.as_mut().filter(|b| b.url == url)?;
        bar.placed = painted_ends(window, cx);
        let (first, last) = bar.placed.unwrap_or((bar.first, bar.last));
        let side = cx.weak_entity();
        let drawn = bar_frame("pr-selection-bar", cx)
            .child(
                bar_item(
                    "pr-selection-quote",
                    "Quote",
                    "text.quote",
                    "Quote this in your comment",
                    cx,
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    if let Some(bar) = this.prs.bar.take() {
                        this.quote_in_reply(&bar.url, bar.entry.as_deref(), &bar.source, cx);
                    }
                    cx.notify();
                })),
            )
            .child(bar_divider(cx))
            .child(
                bar_item("pr-selection-copy", "Copy", "doc.on.doc", "Copy", cx).on_click(
                    cx.listener(|this, _: &ClickEvent, _, cx| {
                        if let Some(bar) = this.prs.bar.take() {
                            put_on_clipboard(&bar.words, &bar.html, cx);
                        }
                        cx.notify();
                    }),
                ),
            )
            // Where it ends up, so a press on it isn't one away from it; and
            // whether the words have moved from under it since.
            .child(
                canvas(
                    |_, _, _| {},
                    move |bounds, _, window, cx| {
                        let now = painted_ends(window, cx);
                        cx.defer(move |cx| {
                            side.update(cx, |this, cx| {
                                if let Some(bar) = &mut this.prs.bar {
                                    bar.drawn = Some(bounds);
                                    if now.is_some() && now != bar.placed {
                                        cx.notify();
                                    }
                                }
                            })
                            .ok();
                        });
                    },
                )
                .absolute()
                .inset_0(),
            );
        Some(float_bar(bar_spot(first, last), drawn))
    }
}

/// Watches the window's presses, releases and scrolls for the bar: a release
/// after a press in this PR's words shows it, a press away from it or a
/// scroll puts it away.
pub(super) fn watch(side: WeakEntity<SidePane>, url: String) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |_, _, window, _| {
            let released = side.clone();
            window.on_mouse_event(move |event: &MouseUpEvent, phase, window, cx| {
                if phase.capture() && event.button == MouseButton::Left {
                    // Once the kit has settled what's selected.
                    let (side, url, at) = (released.clone(), url.clone(), event.position);
                    window.defer(cx, move |window, cx| {
                        selection_ended(&side, &url, at, window, cx)
                    });
                }
            });
            let pressed = side.clone();
            window.on_mouse_event(move |event: &MouseDownEvent, phase, _, cx| {
                if phase.capture() {
                    hide(&pressed, Some(event.position), cx);
                }
            });
            window.on_mouse_event(move |_: &ScrollEvent, phase, _, cx| {
                if phase.capture() {
                    hide(&side, None, cx);
                }
            });
        },
    )
    .absolute()
    .inset_0()
}

fn hide(side: &WeakEntity<SidePane>, press: Option<Point<Pixels>>, cx: &mut App) {
    side.update(cx, |this, cx| {
        let on_it = this
            .prs
            .bar
            .as_ref()
            .and_then(|b| b.drawn)
            .zip(press)
            .is_some_and(|(drawn, at)| drawn.contains(&at));
        if !on_it && this.prs.bar.take().is_some() {
            cx.notify();
        }
    })
    .ok();
}

fn selection_ended(
    side: &WeakEntity<SidePane>,
    url: &str,
    release: Point<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    let Some(side) = side.upgrade() else { return };
    let press = side.update(cx, |this, _| this.prs.press.take_if(|p| p.url == url));
    let Some(press) = press.filter(|_| TextSelection::has_selection(window, cx)) else {
        return;
    };
    let raw = TextSelection::selected_text(window, cx).trim().to_owned();
    if raw.is_empty() {
        return;
    }
    // As the Markdown it came from, for the one read (selection_bar.rs,
    // `selection_now`).
    let docs: Vec<Entity<TextViewState>> = side
        .read(cx)
        .prs
        .ui
        .get(url)
        .map(|ui| ui.notes.values().map(|(_, doc)| doc.clone()).collect())
        .unwrap_or_default();
    let ask = |format: SelectionFormat, cx: &mut App| {
        for doc in &docs {
            doc.update(cx, |d, cx| d.set_selection_format(format, cx));
        }
    };
    ask(SelectionFormat::Source, cx);
    let source = TextSelection::selected_text(window, cx).trim().to_owned();
    ask(SelectionFormat::Plain, cx);
    let half = gpui_kit::px(style::zoomed(style::size::BODY_LINE) / 2.);
    let same_line = (press.at.y - release.y).abs() < half;
    let press_first = if same_line {
        press.at.x <= release.x
    } else {
        press.at.y < release.y
    };
    let (first, last) = if press_first {
        (press.at, release)
    } else {
        (release, press.at)
    };
    side.update(cx, |this, cx| {
        this.prs.bar = Some(Bar {
            url: press.url,
            entry: press.entry,
            words: plain_for_copy(&raw, &source),
            html: selection_html(&source),
            source: if source.is_empty() { raw } else { source },
            first,
            last,
            drawn: None,
            placed: None,
        });
        cx.notify();
    });
}
