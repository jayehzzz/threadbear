// A PR's Activity and how its words are drawn. Mike picked "People first,
// bots folded" from three mockups (21 Dec 2026): a rail down the left in
// time order, a person's comment as a card in full, a bot's folded to one
// line that opens on a click, and a bot's run of the same kind of entry
// folded to one row. Which rows those are, and the one-line summaries, are
// threadbear_core::pr_activity's; whether an author is a bot is GitHub's.
//
// Words (the description's too) are split into blocks so `<details>` folds
// shut, `<sub>` small print draws small and faint, and a GitHub alert has
// its coloured bar, as github.com draws them.

use super::{PrUi, MERGED};
use crate::highlights::{icon, tipped, tipped_as, Palette, SidePane};
use crate::style::{self, px};
use gpui_kit::base::TextViewStyle;
use gpui_kit::component::{h_flex, v_flex, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::sync::Arc;
use threadbear_core::chrono::Local;
use threadbear_core::inbox::parse_ms;
use threadbear_core::pr_activity::{self as act, activity_key, ActivityRow, AlertKind, BodyBlock};
use threadbear_core::pull_requests::{PrActivity, PrView};

/// The description's key among the views and blocks kept for a PR.
pub(super) const DESCRIPTION: &str = "description";
/// How deep `<details>` inside `<details>` still fold; deeper ones are drawn
/// as their markdown.
const DEEPEST: usize = 3;
/// The rail's width, and a person's picture's size on it.
const RAIL: f32 = 22.;
/// A bot's picture, smaller, and the height of its one line.
const BOT_PICTURE: f32 = 16.;
const LINE: f32 = 24.;

/// What every part of Activity draws against: the folder links open from,
/// the PR, the pane's colours and the time now.
#[derive(Clone, Copy)]
pub(super) struct Place<'a> {
    pub cwd: &'a str,
    pub url: &'a str,
    pub p: Palette,
    pub now: i64,
}

/// The styles PR words draw in: a reply's, with a bar on quotes, and small
/// print's, faint.
#[derive(Clone)]
pub(super) struct TextStyles {
    text: TextViewStyle,
    small: TextViewStyle,
}

fn build_text_styles(cx: &App) -> TextStyles {
    // A reply's quotes have no bar (rows/markdown.rs); a PR's do, as on
    // GitHub, where a quoted line is how one comment answers another.
    let quote = StyleRefinement::default()
        .border_l(px(3.))
        .border_color(style::card_border(cx))
        .pl(px(12.))
        .text_color(style::secondary_label(cx));
    let text = crate::rows::reading_style(cx).with_blockquote_style(quote);
    let faint = style::faint_text(cx);
    let small = text
        .clone()
        .with_foreground(faint)
        .with_muted_foreground(faint);
    TextStyles { text, small }
}

/// One line of a folded bot entry, a run of them, or an entry in a run.
struct Line {
    key: String,
    name: Option<String>,
    count: Option<String>,
    summary: SharedString,
    age: Option<AnyElement>,
    open: bool,
    tip: String,
}

impl SidePane {
    fn pr_text_styles(&mut self, cx: &App) -> TextStyles {
        let key = style::reading_style_key(cx);
        match &self.prs.text_styles {
            Some((k, styles)) if *k == key => styles.clone(),
            _ => {
                let built = build_text_styles(cx);
                self.prs.text_styles = Some((key, built.clone()));
                built
            }
        }
    }

    fn is_flipped(&self, url: &str, key: &str) -> bool {
        self.prs
            .ui
            .get(url)
            .is_some_and(|u| u.flipped.contains(key))
    }

    /// A bot's row is shut until clicked, or open while "Show bots in
    /// full" is on.
    fn is_bot_open(&self, url: &str, key: &str) -> bool {
        is_bot_open(self.prs.ui.get(url), key)
    }

    fn flip_pr_open(&mut self, url: &str, key: &str) {
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        if !ui.flipped.remove(key) {
            ui.flipped.insert(key.to_owned());
        }
    }

    /// `text` split into blocks, kept under `key` until it changes.
    fn body_blocks(&mut self, url: &str, key: &str, text: &str) -> Arc<Vec<BodyBlock>> {
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        if let Some((was, blocks)) = ui.blocks.get(key) {
            if was == text {
                return blocks.clone();
            }
        }
        let blocks = Arc::new(act::split_body_blocks(text));
        ui.blocks
            .insert(key.to_owned(), (text.to_owned(), blocks.clone()));
        blocks
    }

    /// A bot's entry in one line, kept until its words change.
    fn bot_summary(&mut self, url: &str, a: &PrActivity) -> SharedString {
        let key = activity_key(a);
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        if let Some((was, summary)) = ui.summaries.get(&key) {
            if *was == a.body {
                return summary.clone();
            }
        }
        let summary = SharedString::from(act::summarise_activity_body(a));
        ui.summaries.insert(key, (a.body.clone(), summary.clone()));
        summary
    }

    /// PR words as blocks: markdown, `<details>` folded shut, small print
    /// and alerts. `key` names what they are (the description, an entry,
    /// a details block inside one) for the views kept for them.
    pub(super) fn pr_body(
        &mut self,
        place: Place<'_>,
        key: &str,
        text: &str,
        depth: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let blocks = self.body_blocks(place.url, key, text);
        let styles = self.pr_text_styles(cx);
        let mut col = v_flex()
            .gap(px(8.))
            .text_size(px(style::size::LABEL))
            .line_height(px(20.));
        for (n, block) in blocks.iter().enumerate() {
            let k = format!("{key}#{n}");
            let el = match block {
                BodyBlock::Markdown(m) => {
                    let doc = self.pr_markdown(place.url, &k, m, cx);
                    self.pr_text(&doc, place.cwd, styles.text.clone(), cx)
                        .into_any_element()
                }
                BodyBlock::SmallPrint(m) => {
                    let doc = self.pr_markdown(place.url, &k, m, cx);
                    div()
                        .text_size(px(style::size::SMALL))
                        .line_height(px(16.))
                        .child(self.pr_text(&doc, place.cwd, styles.small.clone(), cx))
                        .into_any_element()
                }
                BodyBlock::Alert { kind, body } => {
                    let colour = alert_colour(*kind, cx);
                    let words = (!body.trim().is_empty()).then(|| {
                        let doc = self.pr_markdown(place.url, &k, body, cx);
                        self.pr_text(&doc, place.cwd, styles.text.clone(), cx)
                    });
                    h_flex()
                        .items_stretch()
                        .gap(px(10.))
                        .child(div().flex_none().w(px(3.)).rounded(px(1.5)).bg(colour))
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .gap(px(2.))
                                .child(div().font_semibold().text_color(colour).child(kind.title()))
                                .children(words),
                        )
                        .into_any_element()
                }
                BodyBlock::Details { summary, body } => {
                    self.pr_details(place, &k, summary, body, depth, cx)
                }
            };
            col = col.child(el);
        }
        col.into_any_element()
    }

    /// A `<details>` block: its summary with a chevron, shut until clicked.
    fn pr_details(
        &mut self,
        place: Place<'_>,
        key: &str,
        summary: &str,
        body: &str,
        depth: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = place.p;
        let open = self.is_flipped(place.url, key);
        let (url, k) = (place.url.to_owned(), key.to_owned());
        let head = tipped(
            h_flex()
                .id(SharedString::from(format!("pr-fold-{}-{key}", place.url)))
                .gap(px(6.))
                .py(px(1.))
                .items_center()
                .cursor_pointer()
                .text_color(p.secondary)
                .hover(move |s| s.text_color(p.fg))
                .child(icon(
                    if open {
                        "chevron.down"
                    } else {
                        "chevron.right"
                    },
                    10.,
                    p.faint,
                ))
                .child(div().min_w_0().child(summary.to_owned())),
            format!("{} {summary}", if open { "Fold" } else { "Show" }),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.flip_pr_open(&url, &k);
            cx.notify();
        }));
        let mut col = v_flex().child(head);
        if open && !body.trim().is_empty() {
            let inner = if depth < DEEPEST {
                self.pr_body(place, key, body, depth + 1, cx)
            } else {
                let styles = self.pr_text_styles(cx);
                let doc = self.pr_markdown(place.url, &format!("{key}#all"), body, cx);
                self.pr_text(&doc, place.cwd, styles.text, cx)
                    .into_any_element()
            };
            col = col.child(div().pl(px(16.)).pt(px(6.)).child(inner));
        }
        col.into_any_element()
    }

    /// Activity: its heading, then each person's entry in full and each
    /// bot's folded, down a rail in time order.
    pub(super) fn pr_activity(
        &mut self,
        place: Place<'_>,
        pr: &Arc<PrView>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let rows = act::list_activity_rows(&pr.activity);
        let mut col = v_flex().child(self.activity_heading(place, pr, cx));
        let n = rows.len();
        for (r, row) in rows.iter().enumerate() {
            let ends = (r == 0, r + 1 == n);
            let el = match row {
                ActivityRow::Person(i) => match pr.activity.get(*i) {
                    Some(a) => self.person_entry(place, a, ends, cx),
                    None => continue,
                },
                ActivityRow::Bot(run) => {
                    let entries: Vec<PrActivity> = run
                        .iter()
                        .filter_map(|i| pr.activity.get(*i).cloned())
                        .collect();
                    self.bot_entry(place, row.key(&pr.activity), &entries, ends, cx)
                }
            };
            col = col.child(el);
        }
        col.into_any_element()
    }

    fn activity_heading(
        &mut self,
        place: Place<'_>,
        pr: &PrView,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let p = place.p;
        let full = self.prs.ui.get(place.url).is_some_and(|u| u.bots_full);
        let url = place.url.to_owned();
        let toggle = act::has_bots(&pr.activity).then(|| {
            tipped(
                div()
                    .id("pr-bots-full")
                    .flex_none()
                    .cursor_pointer()
                    .text_size(px(style::size::DETAIL))
                    .text_color(p.secondary)
                    .hover(move |s| s.text_color(p.fg))
                    .child(if full {
                        "Fold bots"
                    } else {
                        "Show bots in full"
                    }),
                if full {
                    "Fold every bot's comments and reviews to a line"
                } else {
                    "Open every bot's comments and reviews"
                },
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                let ui = this.prs.ui.entry(url.clone()).or_default();
                ui.bots_full = !ui.bots_full;
                // Rows clicked open or shut go with it; details stay as
                // they were.
                ui.flipped.retain(|k| k.contains('#'));
                cx.notify();
            }))
        });
        h_flex()
            .mt(px(18.))
            .mb(px(8.))
            .gap(px(7.))
            .items_center()
            .child(
                div()
                    .text_size(px(style::size::LABEL))
                    .font_semibold()
                    .text_color(p.fg)
                    .child("Activity"),
            )
            .child(
                div()
                    .px(px(6.))
                    .rounded_full()
                    .bg(style::chip_fill(cx))
                    .text_size(px(style::size::SMALL))
                    .line_height(px(16.))
                    .text_color(p.secondary)
                    .child(pr.activity.len().to_string()),
            )
            .child(div().flex_1())
            .children(toggle)
    }

    /// A person's entry: a card with who, what they did and when, and all
    /// they said.
    fn person_entry(
        &mut self,
        place: Place<'_>,
        a: &PrActivity,
        ends: (bool, bool),
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = place.p;
        let key = activity_key(a);
        let verdict = act::verdict_words(a);
        let verdict_colour = match a.review.as_deref() {
            Some("approved") => style::added_text(cx),
            Some("changes") => style::failed_text(cx),
            _ => p.secondary,
        };
        let header = h_flex()
            .gap(px(6.))
            .items_center()
            .text_size(px(style::size::LABEL))
            .child(
                div()
                    .font_semibold()
                    .text_color(p.fg)
                    .child(a.author.clone()),
            )
            .child(div().text_color(verdict_colour).child(verdict))
            .children(age(place, &key, &a.at, &a.at).map(|t| {
                h_flex()
                    .gap(px(6.))
                    .child(div().text_color(p.faint).child("·"))
                    .child(t)
            }));
        let body = (!a.body.trim().is_empty()).then(|| {
            div()
                .mt(px(6.))
                .child(self.pr_body(place, &key, &a.body, 0, cx))
        });
        let card = v_flex()
            .rounded(px(10.))
            .border_1()
            .border_color(p.card_border)
            .bg(p.card)
            .px(px(14.))
            .pt(px(9.))
            .pb(px(12.))
            .child(header)
            .children(body);
        rail_row(avatar(a, RAIL, true), 9., ends, card, 10., cx)
    }

    /// A bot's entry, or its run of entries, folded to a line; open, the
    /// entry in full, or the run's entries a line each.
    fn bot_entry(
        &mut self,
        place: Place<'_>,
        key: String,
        entries: &[PrActivity],
        ends: (bool, bool),
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (Some(head), Some(latest)) = (entries.first(), entries.last()) else {
            return div().into_any_element();
        };
        let noun = if head.kind == "review" {
            "review"
        } else {
            "comment"
        };
        let open = self.is_bot_open(place.url, &key);
        let summary = self.bot_summary(place.url, latest);
        let shown = if open { "Fold" } else { "Show" };
        let line = if entries.len() == 1 {
            Line {
                tip: format!("{shown} {}'s {noun}", head.author),
                name: Some(head.author.clone()),
                count: None,
                summary,
                age: age(place, &key, &head.at, &head.at),
                open,
                key,
            }
        } else {
            Line {
                tip: format!("{shown} {}'s {} {noun}s", head.author, entries.len()),
                name: Some(head.author.clone()),
                count: Some(act::describe_run(head, entries.len())),
                summary,
                age: age(place, &key, &head.at, &latest.at),
                open,
                key,
            }
        };
        let mut content = v_flex().child(self.bot_line(place, line, cx));
        if open && entries.len() == 1 {
            content = content.child(self.bot_body(place, head, false, cx));
        } else if open {
            let mut list = v_flex()
                .mt(px(4.))
                .mb(px(6.))
                .px(px(8.))
                .py(px(4.))
                .rounded(px(9.))
                .border_1()
                .border_color(place.p.card_border);
            for e in entries {
                let k = activity_key(e);
                let open = self.is_bot_open(place.url, &k);
                let line = Line {
                    tip: format!("{} this {noun}", if open { "Fold" } else { "Show" }),
                    name: None,
                    count: None,
                    summary: self.bot_summary(place.url, e),
                    age: age(place, &k, &e.at, &e.at),
                    open,
                    key: k,
                };
                list = list.child(self.bot_line(place, line, cx));
                if open {
                    list = list.child(self.bot_body(place, e, true, cx));
                }
            }
            content = content.child(list);
        }
        rail_row(
            avatar(head, BOT_PICTURE, false),
            (LINE - RAIL) / 2.,
            ends,
            content,
            2.,
            cx,
        )
    }

    /// A bot's entry opened: all it said, in a box under its line; in a
    /// run's box, under its line without one of its own, so a narrow pane
    /// keeps its width.
    fn bot_body(
        &mut self,
        place: Place<'_>,
        a: &PrActivity,
        in_run: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let body = if a.body.trim().is_empty() {
            div()
                .text_size(px(style::size::LABEL))
                .text_color(place.p.secondary)
                .child(act::summarise_activity_body(a))
                .into_any_element()
        } else {
            self.pr_body(place, &activity_key(a), &a.body, 0, cx)
        };
        if in_run {
            // Under its summary's words, past the chevron.
            return div()
                .pl(px(20.))
                .pr(px(4.))
                .pt(px(2.))
                .pb(px(8.))
                .child(body);
        }
        div()
            .mt(px(4.))
            .mb(px(6.))
            .px(px(12.))
            .py(px(10.))
            .rounded(px(9.))
            .border_1()
            .border_color(place.p.card_border)
            .child(body)
    }

    /// The line a bot's entry folds to; the whole line opens and shuts it.
    fn bot_line(&mut self, place: Place<'_>, line: Line, cx: &mut Context<Self>) -> AnyElement {
        let p = place.p;
        let (url, key) = (place.url.to_owned(), line.key.clone());
        let row = h_flex()
            .id(SharedString::from(format!(
                "pr-act-{}-{}",
                place.url, line.key
            )))
            .h(px(LINE))
            .px(px(4.))
            .gap(px(6.))
            .items_center()
            .rounded(px(5.))
            .cursor_pointer()
            .hover(move |s| s.bg(p.hover))
            .text_size(px(style::size::LABEL))
            .child(icon(
                if line.open {
                    "chevron.down"
                } else {
                    "chevron.right"
                },
                10.,
                p.faint,
            ))
            .children(line.name.map(|name| {
                div()
                    .flex_none()
                    .font_semibold()
                    .text_color(p.fg)
                    .child(name)
            }))
            // A run's size and its summary as one, so a narrow pane cuts
            // them short together rather than leaving a stray "·".
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_color(p.secondary)
                    .child(match line.count {
                        Some(count) => SharedString::from(format!("{count} · {}", line.summary)),
                        None => line.summary,
                    }),
            )
            .children(line.age);
        tipped(row, line.tip)
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.flip_pr_open(&url, &key);
                cx.notify();
            }))
            .into_any_element()
    }
}

fn is_bot_open(ui: Option<&PrUi>, key: &str) -> bool {
    let full = ui.is_some_and(|u| u.bots_full);
    full != ui.is_some_and(|u| u.flipped.contains(key))
}

/// A row on the rail: its picture as the node on a hairline running from
/// the row above to the one below, and what it says beside it.
fn rail_row(
    node: AnyElement,
    above: f32,
    (first, last): (bool, bool),
    content: impl IntoElement,
    below: f32,
    cx: &App,
) -> AnyElement {
    let hairline = style::hairline(cx);
    let rail = v_flex()
        .flex_none()
        .w(px(RAIL))
        .items_center()
        .child(
            div()
                .flex_none()
                .w(px(1.))
                .h(px(above))
                .when(!first, |d| d.bg(hairline)),
        )
        .child(
            div()
                .flex_none()
                .size(px(RAIL))
                .flex()
                .items_center()
                .justify_center()
                .child(node),
        )
        .when(!last, |s| s.child(div().flex_1().w(px(1.)).bg(hairline)));
    h_flex()
        .items_stretch()
        .gap(px(10.))
        .w_full()
        .child(rail)
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .when(!last, |s| s.pb(px(below)))
                .child(content),
        )
        .into_any_element()
}

/// How long ago, from `first` to `last` for a run, with the full time on
/// hover.
fn age(place: Place<'_>, key: &str, first: &str, last: &str) -> Option<AnyElement> {
    let words = act::describe_age_range(first, last, place.now);
    if words.is_empty() {
        return None;
    }
    let full = |at: &str| parse_ms(at).map(|ms| threadbear_core::schedules::full_time(ms, &Local));
    let tip = match (full(first), full(last)) {
        (Some(a), Some(b)) if a != b => format!("{a} – {b}"),
        (Some(a), _) | (None, Some(a)) => a,
        (None, None) => words.clone(),
    };
    Some(
        tipped_as(
            div()
                .id(SharedString::from(format!(
                    "pr-act-time-{}-{key}",
                    place.url
                )))
                .flex_none()
                .text_size(px(style::size::DETAIL))
                .text_color(place.p.faint)
                .child(words),
            tip,
            Role::GenericContainer,
        )
        .into_any_element(),
    )
}

/// An author's picture: GitHub's, where it may be fetched
/// (`pr_pictures::picture_url`), round for a person and a rounded square
/// for a bot, as GitHub draws them. Their first letter on a colour of their
/// own while it loads, if it can't be, and from an older runner that sends
/// none.
fn avatar(a: &PrActivity, size: f32, round: bool) -> AnyElement {
    let letter: SharedString = a
        .author
        .chars()
        .next()
        .map(|c| c.to_uppercase().collect::<String>())
        .unwrap_or_default()
        .into();
    let fill = initial_colour(&a.author);
    let radius = if round { size / 2. } else { size * 0.25 };
    let tile = move || {
        div()
            .size(px(size))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(radius))
            .bg(fill)
            .text_size(px(size * 0.55))
            .line_height(px(size))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(style::text_on_fill(fill))
            .child(letter.clone())
            .into_any_element()
    };
    match a
        .avatar
        .as_deref()
        .and_then(threadbear_core::pr_pictures::picture_url)
    {
        Some(url) => img(crate::fit_picture::web_source(url))
            .size(px(size))
            .flex_none()
            .rounded(px(radius))
            .with_loading(tile.clone())
            .with_fallback(tile)
            .into_any_element(),
        None => tile(),
    }
}

/// A colour of the author's own for their letter, the same each time.
fn initial_colour(login: &str) -> Hsla {
    let hash = login.bytes().fold(2_166_136_261_u32, |h, b| {
        (h ^ u32::from(b)).wrapping_mul(16_777_619)
    });
    hsla((hash % 360) as f32 / 360., 0.42, 0.44, 1.)
}

/// An alert's colour, as github.com's: blue, green, purple, yellow, red.
fn alert_colour(kind: AlertKind, cx: &App) -> Hsla {
    match kind {
        AlertKind::Note => style::link_text(cx),
        AlertKind::Tip => style::tick_green(cx),
        AlertKind::Important => rgb(MERGED).into(),
        AlertKind::Warning => style::status_warning(cx),
        AlertKind::Caution => style::failed_text(cx),
    }
}

/// For the specs: each Activity row as drawn, who, folded or open, and a
/// bot's one-line summary.
#[cfg(feature = "automation")]
pub(super) fn describe_rows(pr: &PrView, ui: Option<&PrUi>) -> serde_json::Value {
    use serde_json::json;
    let rows = act::list_activity_rows(&pr.activity);
    let list: Vec<serde_json::Value> = rows
        .iter()
        .filter_map(|row| match row {
            ActivityRow::Person(i) => {
                let a = pr.activity.get(*i)?;
                Some(json!({ "author": a.author, "bot": false, "full": true, "did": act::verdict_words(a) }))
            }
            ActivityRow::Bot(run) => {
                let entries: Vec<&PrActivity> =
                    run.iter().filter_map(|i| pr.activity.get(*i)).collect();
                let (head, latest) = (entries.first()?, entries.last()?);
                let open = is_bot_open(ui, &row.key(&pr.activity));
                let inner: Vec<serde_json::Value> = if open && entries.len() > 1 {
                    entries
                        .iter()
                        .map(|e| json!({ "summary": act::summarise_activity_body(e), "open": is_bot_open(ui, &activity_key(e)) }))
                        .collect()
                } else {
                    Vec::new()
                };
                Some(json!({ "author": head.author, "bot": true, "full": false, "count": entries.len(), "summary": act::summarise_activity_body(latest), "open": open, "entries": inner }))
            }
        })
        .collect();
    json!(list)
}

/// For the specs: each `<details>` block showing (the description's, and
/// those of the entries drawn in full), with its summary and whether it's
/// open.
#[cfg(feature = "automation")]
pub(super) fn describe_folds(pr: &PrView, ui: Option<&PrUi>) -> serde_json::Value {
    use serde_json::json;
    let mut out = Vec::new();
    let mut add = |key: &str, text: &str| {
        for (n, block) in act::split_body_blocks(text).iter().enumerate() {
            if let BodyBlock::Details { summary, .. } = block {
                let open = ui.is_some_and(|u| u.flipped.contains(&format!("{key}#{n}")));
                out.push(json!({ "summary": summary, "open": open }));
            }
        }
    };
    add(DESCRIPTION, &pr.body);
    for row in act::list_activity_rows(&pr.activity) {
        match &row {
            ActivityRow::Person(i) => {
                if let Some(a) = pr.activity.get(*i) {
                    add(&activity_key(a), &a.body);
                }
            }
            ActivityRow::Bot(run) => {
                let run_open = is_bot_open(ui, &row.key(&pr.activity));
                for a in run.iter().filter_map(|i| pr.activity.get(*i)) {
                    let open = if run.len() == 1 {
                        run_open
                    } else {
                        run_open && is_bot_open(ui, &activity_key(a))
                    };
                    if open {
                        add(&activity_key(a), &a.body);
                    }
                }
            }
        }
    }
    json!(out)
}
