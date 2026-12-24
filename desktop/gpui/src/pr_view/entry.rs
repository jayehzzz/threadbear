// What every comment on a PR has, in Activity or under a line of code: who
// wrote it and when, the buttons that come up over it (Quote, react, and a
// menu) and its reactions. Also a comment of yours on its way, and the line
// above what's new since you last looked.

use super::parts::{avatar, held_pictures, rail_row, Place, RAIL};
use super::reply_state::Held;
use crate::highlights::{icon, tipped, tipped_as, MenuAction, MenuItem, SidePane};
use crate::style::{self, px};
use gpui_kit::component::{h_flex, v_flex, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::chrono::Local;
use threadbear_core::inbox::parse_ms;
use threadbear_core::pr_activity::{self as act, activity_key};
use threadbear_core::pr_code::{is_new, list_said};
use threadbear_core::pr_reply::{self as rules, ActivitySort, REACTIONS};
use threadbear_core::pull_requests::PrActivity;

/// What a comment's menus do to it.
#[derive(Clone, Debug)]
pub(crate) enum EntryAct {
    React { content: &'static str, on: bool },
    Edit,
    StartThread,
}

/// The hover group of an entry, which its buttons show with.
pub(super) fn entry_group(key: &str) -> SharedString {
    format!("pr-entry-{key}").into()
}

impl SidePane {
    /// Who wrote an entry, what they did and when.
    pub(super) fn entry_head(
        &mut self,
        place: Place<'_>,
        a: &PrActivity,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = place.p;
        let verdict_colour = match a.review.as_deref() {
            Some("approved") => style::added_text(cx),
            Some("changes") => style::failed_text(cx),
            _ => p.secondary,
        };
        // Only a reply says so: anything else new has a line above it.
        let new = a.kind == "line" && a.code.is_none() && is_new(a, self.reply(place.url).seen);
        h_flex()
            .min_w_0()
            .gap(px(6.))
            .items_center()
            .text_size(px(style::size::LABEL))
            .child(
                div()
                    .font_semibold()
                    .text_color(p.fg)
                    .child(a.author.clone()),
            )
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_color(verdict_colour)
                    .child(act::verdict_words(a)),
            )
            .children(age(place, &activity_key(a), &a.at, &a.at).map(|t| {
                h_flex()
                    .flex_none()
                    .gap(px(6.))
                    .child(div().text_color(p.faint).child("·"))
                    .child(t)
            }))
            .when(new, |s| {
                s.child(
                    div()
                        .flex_none()
                        .text_size(px(style::size::DETAIL))
                        .font_medium()
                        .text_color(style::link_text(cx))
                        .child("New"),
                )
            })
            .into_any_element()
    }

    /// Quote, react and the menu, over an entry while the pointer's on it.
    pub(super) fn entry_tools(
        &mut self,
        place: Place<'_>,
        a: &PrActivity,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (p, key) = (place.p, activity_key(a));
        let hover = p.hover;
        let button = |what: &str| {
            h_flex()
                .id(SharedString::from(format!("pr-{what}-{key}")))
                .flex_none()
                .h(px(20.))
                .px(px(5.))
                .gap(px(4.))
                .items_center()
                .rounded(px(5.))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .text_size(px(style::size::DETAIL))
                .text_color(p.secondary)
        };
        let quote = (!a.body.trim().is_empty()).then(|| {
            let (url, key) = (place.url.to_owned(), key.clone());
            tipped(
                button("quote")
                    .child(icon("text.quote", 11., p.secondary))
                    .child("Quote"),
                format!("Quote {} in your comment", a.author),
            )
            .on_click(
                cx.listener(move |this, _: &ClickEvent, _, cx| this.quote_entry(&url, &key, cx)),
            )
        });
        let react = a.id.is_some().then(|| {
            let (url, key) = (place.url.to_owned(), key.clone());
            tipped(
                button("react").child(icon("face.smiling", 13., p.secondary)),
                format!("React to {}", a.author),
            )
            .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                let items = this.reaction_menu(&url, &key);
                this.open_pr_menu(&url, items, super::under(e), window, cx);
            }))
        });
        let more = {
            let (url, key) = (place.url.to_owned(), key.clone());
            tipped(
                button("more").child(icon("ellipsis", 13., p.secondary)),
                format!("More for {}", a.author),
            )
            .on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
                let items = this.entry_menu(&url, &key);
                this.open_pr_menu(&url, items, super::under(e), window, cx);
            }))
        };
        h_flex()
            .flex_none()
            .gap(px(2.))
            // They're over the entry's words, so they cover what's under them.
            .rounded(px(6.))
            .bg(style::over_background(p.card, cx))
            .invisible()
            .group_hover(entry_group(&key), |s| s.visible())
            .children(quote)
            .children(react)
            .child(more)
            .into_any_element()
    }

    /// GitHub's eight, with a tick on yours.
    fn reaction_menu(&self, url: &str, key: &str) -> Vec<MenuItem> {
        let shown = self.entry_reactions(url, key);
        REACTIONS
            .iter()
            .map(|(content, emoji, name)| {
                let mine = shown.iter().any(|r| r.content == *content && r.mine);
                MenuItem {
                    title: format!("{emoji}  {name}"),
                    symbol: None,
                    action: Some(MenuAction::PrEntry {
                        url: url.to_owned(),
                        key: key.to_owned(),
                        act: EntryAct::React { content, on: !mine },
                    }),
                    checked: mine,
                    children: vec![],
                    chrome_window: None,
                }
            })
            .collect()
    }

    fn entry_reactions(
        &self,
        url: &str,
        key: &str,
    ) -> Vec<threadbear_core::pull_requests::PrReaction> {
        match (self.prs.entry(url, key), self.prs.ui.get(url)) {
            (Some(a), Some(ui)) => rules::shown_reactions(a, &ui.reply.reacting),
            _ => Vec::new(),
        }
    }

    /// An entry's own menu, without what an older runner can't do.
    pub(super) fn entry_menu(&self, url: &str, key: &str) -> Vec<MenuItem> {
        let Some(a) = self.prs.entry(url, key) else {
            return vec![];
        };
        let act = |act: EntryAct| MenuAction::PrEntry {
            url: url.to_owned(),
            key: key.to_owned(),
            act,
        };
        let mut items = Vec::new();
        if a.mine && a.id.is_some() {
            items.push(MenuItem::action("Edit", "pencil", act(EntryAct::Edit)));
            items.push(MenuItem::separator());
        }
        if let Some(link) = &a.url {
            items.push(MenuItem::action(
                "Copy link",
                "link",
                MenuAction::Copy { text: link.clone() },
            ));
        }
        if !a.body.trim().is_empty() {
            items.push(MenuItem::action(
                "Copy as Markdown",
                "doc.on.doc",
                MenuAction::Copy {
                    text: a.body.clone(),
                },
            ));
        }
        items.push(MenuItem::action(
            "Start a thread about this",
            "bear.plus",
            act(EntryAct::StartThread),
        ));
        if let Some(link) = &a.url {
            items.push(MenuItem::action(
                "Open on GitHub",
                "arrow.up.right",
                MenuAction::OpenUrl { url: link.clone() },
            ));
        }
        items
    }

    /// One of a comment's menu items chosen.
    pub(crate) fn run_entry_act(
        &mut self,
        url: &str,
        key: &str,
        act: EntryAct,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match act {
            EntryAct::React { content, on } => {
                if let Some(id) = self.prs.entry(url, key).and_then(|a| a.id.clone()) {
                    self.react(url, &id, content, on, cx);
                }
            }
            EntryAct::Edit => self.start_edit(url, key, cx),
            EntryAct::StartThread => {
                let Some(text) = self
                    .prs
                    .ready(url)
                    .zip(self.prs.entry(url, key))
                    .map(|(pr, a)| rules::thread_prompt(pr, a))
                else {
                    return;
                };
                let cwd = self
                    .prs
                    .cwds
                    .get(url)
                    .cloned()
                    .or_else(|| self.thread(cx).map(|t| t.cwd))
                    .unwrap_or_default();
                self.start_pr_thread(url, text, &cwd, window, cx);
            }
        }
    }

    /// A comment's reactions under it; a click puts yours on or takes it off.
    pub(super) fn reaction_chips(
        &mut self,
        place: Place<'_>,
        a: &PrActivity,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let shown = rules::shown_reactions(a, &self.reply(place.url).reacting);
        if shown.is_empty() {
            return None;
        }
        let (p, key) = (place.p, activity_key(a));
        let accent = style::link_text(cx);
        let mut row = h_flex().flex_wrap().gap(px(6.)).mt(px(8.));
        for r in shown {
            // One GitHub adds later has no picture here.
            let Some((emoji, name)) = rules::reaction_look(&r.content) else {
                continue;
            };
            let (url, id, content, on) = (
                place.url.to_owned(),
                a.id.clone(),
                r.content.clone(),
                !r.mine,
            );
            let tip = if r.mine {
                format!("Take your {} off", name.to_lowercase())
            } else {
                format!("Add your {}", name.to_lowercase())
            };
            row = row.child(
                tipped(
                    h_flex()
                        .id(SharedString::from(format!("pr-chip-{key}-{}", r.content)))
                        .h(px(22.))
                        .px(px(7.))
                        .gap(px(5.))
                        .items_center()
                        .rounded_full()
                        .border_1()
                        .border_color(if r.mine { accent } else { p.card_border })
                        .when(r.mine, |s| s.bg(accent.opacity(0.12)))
                        .cursor_pointer()
                        .text_size(px(style::size::DETAIL))
                        .text_color(if r.mine { accent } else { p.secondary })
                        .child(emoji)
                        .child(r.count.to_string()),
                    tip,
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if let Some(id) = &id {
                        this.react(&url, id, &content, on, cx);
                    }
                })),
            );
        }
        Some(row.into_any_element())
    }

    /// Comments pressed and not in what GitHub last gave back.
    pub(super) fn has_sent(&self, url: &str) -> bool {
        self.prs
            .ui
            .get(url)
            .is_some_and(|ui| ui.reply.held.is_some() || !ui.reply.posted.is_empty())
    }

    /// Comments of yours pressed and not read back yet, the oldest first, and
    /// where each has got to: those going under a line of code, or on the PR.
    pub(super) fn list_sent(
        &mut self,
        url: &str,
        thread: Option<&str>,
    ) -> Vec<(Held, &'static str)> {
        let ui = self.reply(url);
        let held = ui.held.iter().map(|h| {
            let words = if h.sending {
                "posting…"
            } else {
                "posting in a moment"
            };
            (h, words)
        });
        ui.posted
            .iter()
            .map(|h| (h, "commented · now"))
            .chain(held)
            .filter(|(h, _)| h.thread() == thread)
            .map(|(h, words)| (h.clone(), words))
            .collect()
    }

    /// You, as the PR's comments have you.
    pub(super) fn signed_in(&self, url: &str) -> PrActivity {
        let me = self
            .prs
            .ready(url)
            .and_then(|pr| list_said(&pr.activity).rev().find(|a| a.mine));
        PrActivity {
            kind: "comment".into(),
            author: me.map_or_else(|| "You".into(), |a| a.author.clone()),
            avatar: me.and_then(|a| a.avatar.clone()),
            mine: true,
            ..Default::default()
        }
    }

    /// Those on the PR itself, as they'll look, in the order Activity runs.
    pub(super) fn sent_entries(
        &mut self,
        place: Place<'_>,
        alone: bool,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let newest = self.prs.sort() == ActivitySort::Newest;
        let mut sent = self.list_sent(place.url, None);
        if newest {
            sent.reverse();
        }
        let who = self.signed_in(place.url);
        let n = sent.len();
        sent.into_iter()
            .enumerate()
            .map(|(i, (held, words))| {
                // The rail runs on into the rows there are.
                let first = i == 0 && (newest || alone);
                let last = i + 1 == n && (!newest || alone);
                self.sent_entry(place, &who, &held, (i, words), (first, last), cx)
            })
            .collect()
    }

    fn sent_entry(
        &mut self,
        place: Place<'_>,
        who: &PrActivity,
        held: &Held,
        (nth, words): (usize, &'static str),
        ends: (bool, bool),
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = place.p;
        let body = (!held.text.is_empty()).then(|| {
            let key = format!("reply-sent-{nth}");
            div()
                .mt(px(6.))
                .child(self.pr_body(place, &key, &held.text, 0, cx))
        });
        let card = v_flex()
            .rounded(px(10.))
            .border_1()
            .border_color(p.card_border)
            .bg(p.card)
            .px(px(14.))
            .pt(px(9.))
            .pb(px(12.))
            .child(
                h_flex()
                    .gap(px(6.))
                    .items_center()
                    .text_size(px(style::size::LABEL))
                    .child(
                        div()
                            .font_semibold()
                            .text_color(p.fg)
                            .child(who.author.clone()),
                    )
                    .child(div().text_color(p.secondary).child(words)),
            )
            .children(body)
            .children(held_pictures(&held.images, p));
        rail_row(avatar(who, RAIL, true), 9., ends, card, 10., cx)
    }
}

/// How long ago, from `first` to `last` for a run, with the full time on
/// hover.
pub(super) fn age(place: Place<'_>, key: &str, first: &str, last: &str) -> Option<AnyElement> {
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

/// "New since you last looked", across the pane.
pub(super) fn new_line(sort: ActivitySort, cx: &App) -> AnyElement {
    let blue = style::link_text(cx);
    let rule = || div().flex_1().h(px(1.)).bg(blue.opacity(0.45));
    h_flex()
        .w_full()
        .my(px(10.))
        .gap(px(10.))
        .items_center()
        .child(rule())
        .child(
            div()
                .flex_none()
                .text_size(px(style::size::DETAIL))
                .font_medium()
                .text_color(blue)
                .child(rules::new_line_words(sort)),
        )
        .child(rule())
        .into_any_element()
}
