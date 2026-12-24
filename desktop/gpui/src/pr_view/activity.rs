// A PR's Activity and how its words are drawn. Mike picked "People first,
// bots folded" from three mockups (21 Dec 2026): a rail down the left in
// time order, a person's comment as a card in full, a bot's folded to one
// line that opens on a click, and a bot's run of the same kind of entry
// folded to one row. A comment on a line of code folds too, once it's resolved
// (code.rs). Which rows those are, and the one-line summaries, are
// threadbear_core::pr_activity's; whether an author is a bot is GitHub's.
// How their words are drawn is body.rs.

use super::entry::{age, entry_group, new_line};
use super::parts::{avatar, rail_row, Place, RAIL};
use super::reply::drawn_rows;
use super::PrUi;
use crate::highlights::{icon, tipped, SidePane};
use crate::style::{self, px};
use gpui_kit::component::{h_flex, v_flex, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::sync::Arc;
use threadbear_core::pr_activity::{self as act, activity_key, ActivityRow};
use threadbear_core::pr_code::{count_new_replies, short_place};
use threadbear_core::pr_reply::ActivitySort;
use threadbear_core::pull_requests::{PrActivity, PrView};

/// A bot's picture, smaller, and the height of its one line.
const BOT_PICTURE: f32 = 16.;
const LINE: f32 = 24.;

/// One line of a folded bot entry, a run of them, or an entry in a run.
struct Line {
    key: String,
    name: Option<String>,
    count: Option<String>,
    summary: SharedString,
    /// How it stands, at the end: "Unresolved", say.
    tag: Option<(SharedString, Hsla)>,
    age: Option<AnyElement>,
    open: bool,
    tip: String,
}

impl SidePane {
    /// A folded row is shut until clicked.
    fn is_bot_open(&self, url: &str, key: &str) -> bool {
        is_bot_open(self.prs.ui.get(url), key)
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
        let summary = SharedString::from(folded_words(a));
        ui.summaries.insert(key, (a.body.clone(), summary.clone()));
        summary
    }

    /// Activity: its heading, then each person's entry in full and each
    /// bot's folded, down a rail in time order.
    pub(super) fn pr_activity(
        &mut self,
        place: Place<'_>,
        pr: &Arc<PrView>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let sort = self.prs.sort();
        let filter = self.activity_filter(place.url);
        let seen = self.reply(place.url).seen;
        let (rows, line) = drawn_rows(pr, sort, filter, seen);
        let mut col = v_flex()
            .child(self.activity_heading(place, pr, cx))
            .children(self.activity_notes(place, pr, rows.is_empty(), cx));
        // Comments GitHub hasn't given back yet show where they'll be.
        let sent = self.sent_entries(place, rows.is_empty(), cx);
        let newest = sort == ActivitySort::Newest;
        let (above, below) = if newest {
            (sent, Vec::new())
        } else {
            (Vec::new(), sent)
        };
        let (n, more_above, more_below) = (rows.len(), !above.is_empty(), !below.is_empty());
        col = col.children(above);
        for (r, row) in rows.iter().enumerate() {
            if line == Some(r) {
                col = col.child(new_line(sort, cx));
            }
            let ends = (r == 0 && !more_above, r + 1 == n && !more_below);
            let el = match row {
                ActivityRow::Full(i) => match pr.activity.get(*i) {
                    Some(a) => self.person_entry(place, a, ends, cx),
                    None => continue,
                },
                ActivityRow::Folded(run) => {
                    let entries: Vec<PrActivity> = run
                        .iter()
                        .filter_map(|i| pr.activity.get(*i).cloned())
                        .collect();
                    self.folded_entry(place, row.key(&pr.activity), &entries, ends, cx)
                }
            };
            col = col.child(el);
        }
        col.children(below).into_any_element()
    }

    /// An entry in full: a card with who, what they did and when, the lines
    /// of code it's on, all they said, and what's been said under it.
    fn person_entry(
        &mut self,
        place: Place<'_>,
        a: &PrActivity,
        ends: (bool, bool),
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = place.p;
        let key = activity_key(a);
        let header = self.entry_head(place, a, cx);
        // Its buttons over the heading's end as they come on hover, so they
        // take no room from the words.
        let tools = div()
            .absolute()
            .top(px(-1.))
            .right(px(-6.))
            .child(self.entry_tools(place, a, cx));
        let code = a.code.as_ref().map(|c| self.code_box(place, c, cx));
        let body = (!a.body.trim().is_empty()).then(|| {
            let words = self.pr_body(place, &key, &a.body, 0, cx);
            self.selectable(place.url, Some(&key), words, cx)
                .mt(px(if a.code.is_some() { 9. } else { 6. }))
        });
        let reactions = self.reaction_chips(place, a, cx);
        let foot = a.code.as_ref().map(|c| self.thread_foot(place, a, c, cx));
        // The one being answered, or changed, is outlined.
        let reply = self.reply(place.url);
        let picked = match &reply.editing {
            Some(e) => e.comment.key == key,
            None => reply.to.as_ref().is_some_and(|to| match &a.code {
                Some(code) => to.thread.as_ref() == Some(&code.thread),
                None => to.key == key,
            }),
        };
        let card = v_flex()
            .rounded(px(10.))
            .border_1()
            .border_color(if picked {
                style::link_text(cx)
            } else {
                p.card_border
            })
            .bg(p.card)
            .px(px(14.))
            .pt(px(9.))
            .pb(px(12.))
            // What's under it has buttons of its own.
            .child(
                v_flex()
                    .relative()
                    .group(entry_group(&key))
                    .child(header)
                    .children(code)
                    .children(body)
                    .children(reactions)
                    .child(tools),
            )
            .children(foot);
        rail_row(avatar(a, RAIL, !a.bot), 9., ends, card, 10., cx)
    }

    /// How a comment on code stands, at the end of its line.
    fn code_tag(
        &mut self,
        url: &str,
        entries: &[PrActivity],
        cx: &App,
    ) -> Option<(SharedString, Hsla)> {
        let seen = self.reply(url).seen;
        let code = entries.first()?.code.as_ref()?;
        let new: usize = entries.iter().map(|a| count_new_replies(a, seen)).sum();
        Some(match new {
            0 if code.resolved => ("Resolved".into(), style::faint_text(cx)),
            0 => ("Unresolved".into(), style::status_warning(cx)),
            1 => ("1 new reply".into(), style::link_text(cx)),
            n => (format!("{n} new replies").into(), style::link_text(cx)),
        })
    }

    /// An entry, or a bot's run of them, folded to a line; open, the
    /// entry in full, or the run's entries a line each.
    fn folded_entry(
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
        let noun = act::entry_noun(head, 1);
        let open = self.is_bot_open(place.url, &key);
        let summary = self.bot_summary(place.url, latest);
        let tag = self.code_tag(place.url, entries, cx);
        let shown = if open { "Fold" } else { "Show" };
        let line = if entries.len() == 1 {
            Line {
                tip: format!("{shown} {}'s {noun}", head.author),
                name: Some(head.author.clone()),
                count: None,
                summary,
                tag,
                age: age(place, &key, &head.at, &head.at),
                open,
                key,
            }
        } else {
            Line {
                tip: format!(
                    "{shown} {}'s {}",
                    head.author,
                    act::describe_run(head, entries.len())
                ),
                name: Some(head.author.clone()),
                count: Some(act::describe_run(head, entries.len())),
                summary,
                tag,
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
            let newest = self.prs.sort() == ActivitySort::Newest;
            let order: Vec<&PrActivity> = if newest {
                entries.iter().rev().collect()
            } else {
                entries.iter().collect()
            };
            for e in order {
                let k = activity_key(e);
                let open = self.is_bot_open(place.url, &k);
                let line = Line {
                    tip: format!("{} this {noun}", if open { "Fold" } else { "Show" }),
                    name: None,
                    count: None,
                    summary: self.bot_summary(place.url, e),
                    tag: self.code_tag(place.url, std::slice::from_ref(e), cx),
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
            avatar(head, BOT_PICTURE, !head.bot),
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
        let code = a.code.as_ref().map(|c| self.code_box(place, c, cx));
        let foot = a.code.as_ref().map(|c| self.thread_foot(place, a, c, cx));
        let body = if a.body.trim().is_empty() {
            div()
                .text_size(px(style::size::LABEL))
                .text_color(place.p.secondary)
                .child(act::summarise_activity_body(a))
                .into_any_element()
        } else {
            let key = activity_key(a);
            let words = self.pr_body(place, &key, &a.body, 0, cx);
            self.selectable(place.url, Some(&key), words, cx)
                .into_any_element()
        };
        // Its buttons over the words' top right, as they come on hover.
        let tools = self.entry_tools(place, a, cx);
        let reactions = self.reaction_chips(place, a, cx);
        let group = entry_group(&activity_key(a));
        let on_code = code.is_some();
        let body = v_flex()
            .relative()
            .group(group)
            .when(on_code, |s| s.pt(px(9.)))
            .child(body)
            .children(reactions)
            .child(div().absolute().top(px(-4.)).right(px(-4.)).child(tools));
        let body = v_flex()
            // The box's own padding is above the code already.
            .when(on_code, |s| s.mt(px(-6.)))
            .children(code)
            .child(body)
            .children(foot);
        if in_run {
            // Under its summary's words, past the chevron.
            return div()
                .pl(px(20.))
                .pr(px(4.))
                .pt(px(if on_code { 8. } else { 2. }))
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
            .children(line.tag.map(|(words, colour)| {
                div()
                    .flex_none()
                    .text_size(px(style::size::DETAIL))
                    .text_color(colour)
                    .child(words)
            }))
            .children(line.age);
        tipped(row, line.tip)
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.flip_pr_open(&url, &key);
                cx.notify();
            }))
            .into_any_element()
    }
}

pub(super) fn is_bot_open(ui: Option<&PrUi>, key: &str) -> bool {
    ui.is_some_and(|u| u.flipped.contains(key))
}

/// A folded entry's words: where on the code it is first, if it's on any.
pub(super) fn folded_words(a: &PrActivity) -> String {
    let words = act::summarise_activity_body(a);
    match &a.code {
        Some(code) => format!("{} · {words}", short_place(code)),
        None => words,
    }
}

/// For the specs: each `<details>` block showing (the description's, and
/// those of the entries drawn in full), with its summary and whether it's
/// open.
#[cfg(feature = "automation")]
pub(super) fn describe_folds(pr: &PrView, ui: Option<&PrUi>) -> serde_json::Value {
    use super::body::DESCRIPTION;
    use serde_json::json;
    use threadbear_core::pr_activity::BodyBlock;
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
    let filter = ui.map(|u| u.filter).unwrap_or_default();
    let seen = ui.and_then(|u| u.reply.seen);
    for row in act::list_activity_rows(&pr.activity, filter, seen) {
        match &row {
            ActivityRow::Full(i) => {
                if let Some(a) = pr.activity.get(*i) {
                    add(&activity_key(a), &a.body);
                }
            }
            ActivityRow::Folded(run) => {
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
