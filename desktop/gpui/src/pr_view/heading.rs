// Activity's heading: how many there are, and the Filter and Sort buttons at
// its right, icons that open a menu with a tick as the app's other lists have
// (Mike, 23 Dec 2026, in place of "Show bots in full" and the order in words).

use super::parts::{icon_toggle, words_button, Place};
use crate::highlights::{MenuAction, MenuItem, SidePane};
use crate::style::{self, px};
use gpui_kit::component::{h_flex, v_flex, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::pr_code::ActivityFilter;
use threadbear_core::pr_reply::ActivitySort;
use threadbear_core::pull_requests::PrView;

/// What the heading's menus do.
#[derive(Clone, Copy, Debug)]
pub(crate) enum ListAct {
    Sort(ActivitySort),
    Filter(ActivityFilter),
}

impl SidePane {
    pub(super) fn activity_filter(&self, url: &str) -> ActivityFilter {
        self.prs.ui.get(url).map(|u| u.filter).unwrap_or_default()
    }

    pub(super) fn activity_heading(
        &mut self,
        place: Place<'_>,
        pr: &PrView,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let p = place.p;
        let (filter, sort) = (self.activity_filter(place.url), self.prs.sort());
        let (all, seen) = (pr.activity.len(), self.reply(place.url).seen);
        let filtered = filter != ActivityFilter::Everything;
        let count = if filtered {
            format!("{} of {all}", filter.count(&pr.activity, seen))
        } else {
            all.to_string()
        };
        let show_all = filtered.then(|| {
            let url = place.url.to_owned();
            words_button(
                "pr-activity-all",
                "Show all",
                "Show every comment and review again",
                p,
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.set_activity_filter(&url, ActivityFilter::Everything, cx)
            }))
        });
        let buttons = (all > 1 || filtered).then(|| {
            let (filter_url, sort_url) = (place.url.to_owned(), place.url.to_owned());
            let tip = if filtered {
                format!("Filter: {}", filter.title())
            } else {
                "Filter".to_owned()
            };
            h_flex()
                .flex_none()
                .gap(px(4.))
                .child(
                    icon_toggle(
                        "pr-activity-filter",
                        "line.3.horizontal.decrease",
                        tip,
                        filtered,
                        p,
                        cx,
                    )
                    .on_click(cx.listener(
                        move |this, e: &ClickEvent, window, cx| {
                            let items = this.filter_menu(&filter_url);
                            this.open_pr_menu(&filter_url, items, super::under(e), window, cx);
                        },
                    )),
                )
                .child(
                    icon_toggle(
                        "pr-activity-sort",
                        "arrow.up.arrow.down",
                        format!("Sort: {}", sort.title()),
                        false,
                        p,
                        cx,
                    )
                    .on_click(cx.listener(
                        move |this, e: &ClickEvent, window, cx| {
                            let items = this.sort_menu(&sort_url);
                            this.open_pr_menu(&sort_url, items, super::under(e), window, cx);
                        },
                    )),
                )
        });
        let at = self.reply(place.url).heading.clone();
        h_flex()
            .relative()
            .mt(px(18.))
            .pt(px(14.))
            .mb(px(8.))
            .gap(px(7.))
            .border_t_1()
            .border_color(p.hairline)
            // Where it is, for a new comment to scroll to.
            .child(
                canvas(move |bounds, _, _| at.set(Some(bounds)), |_, _, _, _| {})
                    .absolute()
                    .inset_0(),
            )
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
                    .flex_none()
                    .px(px(6.))
                    .rounded_full()
                    .bg(style::chip_fill(cx))
                    .text_size(px(style::size::SMALL))
                    .line_height(px(16.))
                    .text_color(p.secondary)
                    .child(count),
            )
            .children(show_all)
            .child(div().flex_1())
            .children(buttons)
    }

    /// Each choice with how many it leaves in, greyed with none.
    fn filter_menu(&mut self, url: &str) -> Vec<MenuItem> {
        let (now, seen) = (self.activity_filter(url), self.reply(url).seen);
        let Some(pr) = self.prs.ready(url) else {
            return vec![];
        };
        ActivityFilter::ALL
            .into_iter()
            .map(|f| {
                let n = f.count(&pr.activity, seen);
                MenuItem {
                    title: format!("{} ({n})", f.title()),
                    symbol: None,
                    action: (n > 0 || f == now).then(|| MenuAction::PrList {
                        url: url.to_owned(),
                        act: ListAct::Filter(f),
                    }),
                    checked: f == now,
                    children: vec![],
                    chrome_window: None,
                }
            })
            .collect()
    }

    fn sort_menu(&self, url: &str) -> Vec<MenuItem> {
        let now = self.prs.sort();
        [ActivitySort::Oldest, ActivitySort::Newest]
            .into_iter()
            .map(|s| MenuItem {
                title: s.title().to_owned(),
                symbol: None,
                action: Some(MenuAction::PrList {
                    url: url.to_owned(),
                    act: ListAct::Sort(s),
                }),
                checked: s == now,
                children: vec![],
                chrome_window: None,
            })
            .collect()
    }

    pub(crate) fn run_list_act(&mut self, url: &str, act: ListAct, cx: &mut Context<Self>) {
        match act {
            ListAct::Sort(sort) => self.set_activity_sort(sort, cx),
            ListAct::Filter(filter) => self.set_activity_filter(url, filter, cx),
        }
    }

    /// The order, kept for every PR.
    pub(super) fn set_activity_sort(&mut self, sort: ActivitySort, cx: &mut Context<Self>) {
        if let Some(kept) = self.prs.kept() {
            kept.sort = sort;
        }
        self.keep_replies_soon(cx);
        cx.notify();
    }

    pub(super) fn set_activity_filter(
        &mut self,
        url: &str,
        filter: ActivityFilter,
        cx: &mut Context<Self>,
    ) {
        self.prs.ui.entry(url.to_owned()).or_default().filter = filter;
        cx.notify();
    }

    /// Under the heading: that the filter leaves nothing, and what couldn't
    /// be read of the comments on code.
    pub(super) fn activity_notes(
        &mut self,
        place: Place<'_>,
        pr: &PrView,
        nothing: bool,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let p = place.p;
        let say = |words: String| {
            div()
                .py(px(4.))
                .text_size(px(style::size::DETAIL))
                .text_color(p.secondary)
                .child(words)
        };
        let filter = self.activity_filter(place.url);
        let nothing = (nothing && filter != ActivityFilter::Everything)
            .then(|| say(format!("Nothing here under \"{}\".", filter.title())));
        let unread = pr.lines_error.as_ref().map(|e| {
            let url = place.url.to_owned();
            // Those that were read, now or earlier, still show.
            let what = if pr.activity.iter().any(|a| a.code.is_some()) {
                "all the comments on code"
            } else {
                "the comments on code"
            };
            h_flex()
                .flex_wrap()
                .gap(px(8.))
                .child(say(format!("Couldn't read {what}: {e}")))
                .child(
                    words_button("pr-lines-again", "Try again", "Read the PR again", p).on_click(
                        cx.listener(move |this, _: &ClickEvent, _, cx| this.refresh_pr(&url, cx)),
                    ),
                )
        });
        let cut = pr
            .lines_cut
            .map(|n| say(format!("{n} older comments on code are only on GitHub.")));
        (nothing.is_some() || unread.is_some() || cut.is_some()).then(|| {
            v_flex()
                .children(nothing)
                .children(unread)
                .children(cut)
                .into_any_element()
        })
    }
}
