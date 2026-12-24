// Comments left on lines of code, in Activity: the lines they're about, what's
// been said under them, and Reply and Resolve. Mike picked them from a sketch
// (23 Dec 2026): among the other comments in time order, rather than the open
// ones on top, which he'd passed over. The rules are threadbear_core::pr_code.
// A reply is written in the box at the foot of the panel (reply.rs), which
// says which line it's going on.

use super::entry::entry_group;
use super::parts::{avatar, words_button, Place};
use crate::highlights::{tipped_as, SidePane};
use crate::push_button::PushButton;
use crate::style::{self, px};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use threadbear_core::pr_activity::activity_key;
use threadbear_core::pr_code as rules;
use threadbear_core::pr_reply::ReplyTo;
use threadbear_core::pull_requests::{PrActivity, PrCode};

/// A reply's writer's picture.
const REPLY_PICTURE: f32 = 16.;

impl SidePane {
    /// The lines of code a comment's about, under the file they're in.
    pub(super) fn code_box(&self, place: Place<'_>, code: &PrCode, cx: &App) -> AnyElement {
        let p = place.p;
        let (name, folder) = rules::split_path(&code.path);
        let head = tipped_as(
            h_flex()
                .id(SharedString::from(format!("pr-code-{}", code.thread)))
                .px(px(10.))
                .py(px(4.))
                .gap(px(8.))
                .items_center()
                .text_size(px(style::size::DETAIL))
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .font_family(cx.theme().mono_font_family.clone())
                        .text_color(p.fg)
                        .child(name.to_owned()),
                )
                // The folder gives way first in a narrow pane.
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_color(p.faint)
                        .child(folder.to_owned()),
                )
                .child(
                    div()
                        .flex_none()
                        .text_color(p.secondary)
                        .child(rules::describe_lines(code)),
                )
                .when(code.outdated, |s| {
                    s.child(div().flex_none().text_color(p.faint).child("Outdated"))
                }),
            if code.outdated {
                format!("{}. The code has changed since", code.path)
            } else {
                code.path.clone()
            },
            Role::GenericContainer,
        );
        let lines = code.edit_diff().map(|diff| {
            div()
                .border_t_1()
                .border_color(p.card_border)
                .py(px(3.))
                .child(crate::rows::diff::diff_with_note(
                    SharedString::from(format!("pr-lines-{}", code.thread)),
                    std::slice::from_ref(&diff),
                    usize::MAX,
                    8.,
                    None,
                    crate::rows::diff::DiffNote::None,
                    cx,
                ))
        });
        v_flex()
            .mt(px(8.))
            .rounded(px(7.))
            .border_1()
            .border_color(p.card_border)
            .overflow_hidden()
            .child(head)
            .children(lines)
            .into_any_element()
    }

    /// What's under a comment on code: the replies, any on its way, and Reply
    /// and Resolve.
    pub(super) fn thread_foot(
        &mut self,
        place: Place<'_>,
        a: &PrActivity,
        code: &PrCode,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = place.p;
        let mut col = v_flex();
        for r in &a.replies {
            col = col.child(self.code_reply(place, r, cx));
        }
        if let (Some(more), Some(link)) = (code.more, a.url.clone()) {
            col = col.child(
                h_flex().mt(px(8.)).child(
                    words_button("pr-code-more", "More replies on GitHub", "Open it there", p)
                        .child(format!("({more})"))
                        .on_click(move |_, _, cx| crate::files::open_web(&link, cx)),
                ),
            );
        }
        let sent = self.list_sent(place.url, Some(&code.thread));
        if !sent.is_empty() {
            let who = self.signed_in(place.url);
            for (i, (held, words)) in sent.iter().enumerate() {
                let key = format!("reply-sent-{}-{i}", code.thread);
                let head = h_flex()
                    .gap(px(6.))
                    .items_center()
                    .child(avatar(&who, REPLY_PICTURE, true))
                    .child(
                        div()
                            .font_semibold()
                            .text_color(p.fg)
                            .child(who.author.clone()),
                    )
                    .child(div().text_color(p.secondary).child(*words));
                let body = self.pr_body(place, &key, &held.text, 0, cx);
                col = col.child(
                    under_line(p.card_border)
                        .child(head)
                        .child(div().mt(px(4.)).child(body)),
                );
            }
        }
        col.children(self.thread_buttons(place, a, code, cx))
            .into_any_element()
    }

    /// One reply: its writer, their words, and a comment's buttons.
    fn code_reply(
        &mut self,
        place: Place<'_>,
        r: &PrActivity,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let key = activity_key(r);
        let head = h_flex()
            .gap(px(6.))
            .items_center()
            .child(avatar(r, REPLY_PICTURE, !r.bot))
            .child(self.entry_head(place, r, cx));
        let words = self.pr_body(place, &key, &r.body, 0, cx);
        let words = self.selectable(place.url, Some(&key), words, cx);
        let reactions = self.reaction_chips(place, r, cx);
        let tools = self.entry_tools(place, r, cx);
        under_line(place.p.card_border)
            .relative()
            .group(entry_group(&key))
            .child(head)
            .child(words.mt(px(4.)))
            .children(reactions)
            .child(div().absolute().top(px(6.)).right(px(-6.)).child(tools))
            .into_any_element()
    }

    fn thread_buttons(
        &mut self,
        place: Place<'_>,
        a: &PrActivity,
        code: &PrCode,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !code.can_reply && !code.can_resolve {
            return None;
        }
        let at = rules::short_place(code);
        let resolving = self
            .prs
            .ui
            .get(place.url)
            .is_some_and(|u| u.resolving.contains(&code.thread));
        let reply = code.can_reply.then(|| {
            let (side, url, thread) = (cx.weak_entity(), place.url.to_owned(), code.thread.clone());
            PushButton::new(
                SharedString::from(format!("pr-code-reply-{}", code.thread)),
                "Reply",
                format!("Reply to {} on {at}, in the box below", a.author),
            )
            .small()
            .render(cx, move |_, _, cx| {
                side.update(cx, |this, cx| this.reply_on_line(&url, &thread, cx))
                    .ok();
            })
        });
        let resolve = code.can_resolve.then(|| {
            let (side, url, thread) = (cx.weak_entity(), place.url.to_owned(), code.thread.clone());
            let on = !code.resolved;
            let (words, tip) = if on {
                ("Resolve", format!("Mark this resolved on GitHub ({at})"))
            } else {
                ("Unresolve", format!("Open this again on GitHub ({at})"))
            };
            PushButton::new(
                SharedString::from(format!("pr-code-resolve-{}", code.thread)),
                words,
                tip,
            )
            .small()
            .busy(resolving)
            .render(cx, move |_, _, cx| {
                side.update(cx, |this, cx| this.resolve_line(&url, &thread, on, cx))
                    .ok();
            })
        });
        Some(
            h_flex()
                .mt(px(10.))
                .gap(px(8.))
                .children(reply)
                .children(resolve)
                .into_any_element(),
        )
    }

    /// Reply on a thread: the box, going on that line. Pressing it says where
    /// what's typed goes, so words there already move with it.
    pub(super) fn reply_on_line(&mut self, url: &str, thread: &str, cx: &mut Context<Self>) {
        let to = self
            .prs
            .ready(url)
            .and_then(|pr| ReplyTo::thread(&pr.activity, thread));
        let ui = self.reply(url);
        if ui.editing.is_some() {
            ui.say("Save or stop your edit first, then reply.");
        } else if to.is_some() {
            ui.to = to;
        }
        self.open_reply(url, cx);
        self.keep_replies_soon(cx);
    }

    /// Resolve, or Unresolve: the button spins until GitHub's answered, and
    /// then it folds to a line, or opens out.
    pub(super) fn resolve_line(
        &mut self,
        url: &str,
        thread: &str,
        on: bool,
        cx: &mut Context<Self>,
    ) {
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        if !ui.resolving.insert(thread.to_owned()) {
            return;
        }
        ui.error = None;
        let params = json!({ "url": url, "action": "resolve", "thread": thread, "on": on });
        let going = crate::call_action(self.client.clone(), "github.prAct", params);
        let (key, thread) = (url.to_owned(), thread.to_owned());
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                let ui = this.prs.ui.entry(key.clone()).or_default();
                ui.resolving.remove(&thread);
                match res {
                    Ok(_) => {
                        this.prs.mark_resolved(&key, &thread, on);
                        // Highlights counts the open ones.
                        this.prs.status.remove(&key);
                        this.load_pr(&key, cx);
                    }
                    Err(e) => this.reply_error(&key, e.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }
}

/// What's said under a comment on code, a hairline above it.
fn under_line(line: Hsla) -> Div {
    v_flex()
        .mt(px(10.))
        .pt(px(9.))
        .border_t_1()
        .border_color(line)
        .text_size(px(style::size::LABEL))
}
