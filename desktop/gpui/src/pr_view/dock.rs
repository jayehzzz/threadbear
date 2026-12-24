// How the PR panel's reply box is drawn (reply.rs has what it does): under
// the panel's scroll, one slim line until it's used, then the whole box, a
// third of the panel at most with the words scrolling inside it.

use super::parts::{small_button, thumbnail, words_button, Place};
use super::reply_state::{Note, UPDATE_GH};
use crate::highlights::{icon, tipped, Palette, SidePane};
use crate::style::{self, px};
use gpui_kit::component::input::{Enter, Escape, IndentInline, MoveDown, MoveUp, Textarea};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::pr_reply::{self as rules, DraftReads, Mark};
use threadbear_core::pull_requests::PrView;

/// The most of the panel the box takes, and what's round its words, in
/// points, so the words get the rest.
const MOST: f32 = 0.35;
const ROUND_WORDS: f32 = 108.;
const LINE: f32 = 20.;
const FEWEST_LINES: usize = 3;

/// The box's key context, so its formatting keys work only in it.
const KEY_CONTEXT: &str = "PrReply";
/// The dock's group, for the drop hint over it.
const DROP_GROUP: &str = "pr-reply-drop";

actions!(pr_reply, [MarkBold, MarkItalic, MarkCode, MarkLink]);

/// ⌘B, ⌘I, ⌘E and ⌘K in the box. Two of them are the app's own elsewhere,
/// so `apply_shortcuts` binds these after its (terminal.rs's `own_keys` says
/// why the order matters).
pub(crate) fn own_keys() -> Vec<KeyBinding> {
    let within = Some("PrReply > Input");
    if cfg!(target_os = "macos") {
        vec![
            KeyBinding::new("cmd-b", MarkBold, within),
            KeyBinding::new("cmd-i", MarkItalic, within),
            KeyBinding::new("cmd-e", MarkCode, within),
            KeyBinding::new("cmd-k", MarkLink, within),
        ]
    } else {
        vec![
            KeyBinding::new("ctrl-b", MarkBold, within),
            KeyBinding::new("ctrl-i", MarkItalic, within),
            KeyBinding::new("ctrl-e", MarkCode, within),
            KeyBinding::new("ctrl-k", MarkLink, within),
        ]
    }
}

/// "⌘B", or "Ctrl+B" off a Mac.
fn key(letter: &str) -> String {
    if cfg!(target_os = "macos") {
        format!("⌘{letter}")
    } else {
        format!("Ctrl+{letter}")
    }
}

impl SidePane {
    /// The reply box under the panel's scroll.
    pub(super) fn reply_dock(
        &mut self,
        place: Place<'_>,
        pr: &PrView,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (url, p) = (place.url, place.p);
        let input = self.reply_input(url, window, cx);
        let open = self.reply(url).open;
        let mut col = v_flex()
            .flex_none()
            .group(DROP_GROUP)
            .relative()
            .px(px(14.))
            .py(px(10.))
            .gap(px(8.))
            .border_t_1()
            .border_color(p.hairline)
            .children(self.held_strip(url, p, cx))
            .children(self.reply_notes(url, p, cx));
        col = if open {
            col.child(self.open_box(place, pr, input, cx))
        } else {
            col.child(self.shut_box(url, p, cx))
        };
        let dropped = cx.weak_entity();
        let dragged = dropped.clone();
        let (drop_url, drag_url) = (url.to_owned(), url.to_owned());
        col.on_drop(move |paths: &ExternalPaths, _, cx| {
            let paths = paths.paths().to_vec();
            dropped
                .update(cx, |this, cx| this.drop_in_reply(&drop_url, paths, cx))
                .ok();
        })
        // A picture dragged from inside the app (file_drag.rs).
        .on_drop(move |file: &crate::file_drag::DraggedFile, _, cx| {
            if let Some(real) = file.still_grabbed() {
                dragged
                    .update(cx, |this, cx| this.add_pictures(&drag_url, vec![real], cx))
                    .ok();
            }
        })
        .child(drop_hint(pr.attach, cx))
        .into_any_element()
    }

    /// Whether a draft can be asked for now, and its button.
    fn draft_button(
        &mut self,
        url: &str,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let ui = self.reply(url);
        if ui.editing.is_some() {
            return None;
        }
        let (busy, again) = (ui.drafting.is_some(), ui.before_draft.is_some());
        let (words, tip) = match (busy, again) {
            (true, _) => ("Drafting…", "Stop writing the draft"),
            (_, true) => ("Redraft", "Write it again from your own words"),
            _ => (
                "Draft reply",
                "Writes a reply for you to edit, from what you've typed so far. It never posts one",
            ),
        };
        let mark: AnyElement = if busy {
            crate::spinner::TurningArc::new(11., p.secondary).into_any_element()
        } else {
            icon("sparkles", 12., p.secondary).into_any_element()
        };
        let (hover, url) = (p.hover, url.to_owned());
        Some(
            tipped(
                h_flex()
                    .id("pr-reply-draft")
                    .flex_none()
                    .h(px(24.))
                    .px(px(8.))
                    .gap(px(5.))
                    .items_center()
                    .rounded(px(6.))
                    .border_1()
                    .border_color(p.card_border)
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .text_size(px(style::size::DETAIL))
                    .text_color(p.fg)
                    .child(mark)
                    .child(words),
                tip,
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                cx.stop_propagation();
                this.draft_reply(&url, cx);
            }))
            .into_any_element(),
        )
    }

    /// One line: what's typed so far, or where to type.
    fn shut_box(&mut self, url: &str, p: Palette, cx: &mut Context<Self>) -> AnyElement {
        let draft = self.draft_button(url, p, cx);
        let ui = self.reply(url);
        let mut words = rules::first_words(&ui.text);
        let n = ui.pictures.len();
        if n > 0 {
            let pictures = format!("{n} picture{}", if n == 1 { "" } else { "s" });
            words = if words.is_empty() {
                pictures
            } else {
                format!("{words} · {pictures}")
            };
        }
        let empty = words.is_empty();
        let edge = style::primary_opacity(cx, 0.2);
        let url = url.to_owned();
        let line = tipped(
            h_flex()
                .id("pr-reply-open")
                .flex_1()
                .min_w_0()
                .h_full()
                .pl(px(12.))
                .cursor_text()
                .items_center()
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_color(if empty { p.faint } else { p.fg })
                        .child(if empty {
                            "Comment on GitHub".to_owned()
                        } else {
                            words
                        }),
                ),
            if empty {
                "Write a comment on this pull request"
            } else {
                "Go on with your unsent comment"
            },
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.open_reply(&url, cx)));
        h_flex()
            .h(px(38.))
            .pr(px(7.))
            .gap(px(8.))
            .items_center()
            .rounded(px(9.))
            .border_1()
            .border_color(p.card_border)
            .hover(move |s| s.border_color(edge))
            .bg(style::composer_fill(cx))
            .text_size(px(style::size::LABEL))
            .child(line)
            .children(draft)
            .into_any_element()
    }

    /// The whole box.
    fn open_box(
        &mut self,
        place: Place<'_>,
        pr: &PrView,
        input: Entity<gpui_kit::component::input::TextareaState>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (url, p) = (place.url, place.p);
        let lines = self.most_lines(url);
        let ui = self.reply(url);
        let preview = ui.preview;
        if ui.most_lines != lines {
            ui.most_lines = lines;
            input.update(cx, |s, cx| s.set_auto_grow(FEWEST_LINES, lines, cx));
        }
        let words = if preview {
            self.reply_preview(place, lines, cx)
        } else {
            self.reply_words(url, &input, cx)
        };
        let whom = self.reply_whom(url, p, cx);
        let head = self.reply_head(url, pr, p, cx);
        let pictures = self.reply_pictures(url, p, cx);
        let foot = self.reply_foot(url, p, cx);
        let names = self.names_list(url, &input, p, cx);
        let on_key = |url: &str| url.to_owned();
        let (enter, up, down, tab, escape, paste) = (
            on_key(url),
            on_key(url),
            on_key(url),
            on_key(url),
            on_key(url),
            on_key(url),
        );
        let mark = |mark: Mark| (url.to_owned(), mark);
        let (bold, italic, code, link) = (
            mark(Mark::Bold),
            mark(Mark::Italic),
            mark(Mark::Code),
            mark(Mark::Link),
        );
        v_flex()
            .key_context(KEY_CONTEXT)
            .rounded(px(9.))
            .border_1()
            .border_color(p.card_border)
            .bg(style::composer_fill(cx))
            .px(px(10.))
            .py(px(8.))
            .gap(px(6.))
            .text_size(px(style::size::LABEL))
            .capture_action(cx.listener(move |this, action: &Enter, window, cx| {
                if action.secondary {
                    this.press_comment(&enter, cx);
                    cx.stop_propagation();
                } else if !action.shift && this.take_name(&enter, window, cx) {
                    cx.stop_propagation();
                }
            }))
            .capture_action(cx.listener(move |this, _: &MoveUp, _, cx| {
                if this.move_name(&up, false, cx) {
                    cx.stop_propagation();
                }
            }))
            .capture_action(cx.listener(move |this, _: &MoveDown, _, cx| {
                if this.move_name(&down, true, cx) {
                    cx.stop_propagation();
                }
            }))
            .capture_action(cx.listener(move |this, _: &IndentInline, window, cx| {
                if this.take_name(&tab, window, cx) {
                    cx.stop_propagation();
                }
            }))
            // The names first, then an edit, then the box itself.
            .capture_action(cx.listener(move |this, _: &Escape, _, cx| {
                cx.stop_propagation();
                if this.offer_names(&escape, cx).is_some() {
                    this.reply(&escape).names_shut = true;
                    cx.notify();
                } else if this.reply(&escape).editing.is_some() {
                    this.stop_edit(&escape, cx);
                } else {
                    this.fold_reply(&escape, cx);
                }
            }))
            .capture_action(
                cx.listener(move |this, _: &gpui_kit::base::input::Paste, _, cx| {
                    if this.paste_native(&paste, cx) {
                        cx.stop_propagation();
                    }
                }),
            )
            .on_action(cx.listener(move |this, _: &MarkBold, window, cx| {
                this.press_mark(&bold.0, bold.1, window, cx)
            }))
            .on_action(cx.listener(move |this, _: &MarkItalic, window, cx| {
                this.press_mark(&italic.0, italic.1, window, cx)
            }))
            .on_action(cx.listener(move |this, _: &MarkCode, window, cx| {
                this.press_mark(&code.0, code.1, window, cx)
            }))
            .on_action(cx.listener(move |this, _: &MarkLink, window, cx| {
                this.press_mark(&link.0, link.1, window, cx)
            }))
            .children(whom)
            .child(head)
            .child(words)
            .children(pictures)
            .child(foot)
            .children(names)
            .into_any_element()
    }

    /// How many lines the box may grow to: what fits in its share of the
    /// panel, and never under three.
    fn most_lines(&mut self, url: &str) -> usize {
        let ui = self.reply(url);
        let height = ui.height.get() / style::zoom_scale();
        if height <= 0. {
            return 8;
        }
        let mut round = ROUND_WORDS;
        if ui.to.is_some() || ui.editing.is_some() {
            round += 24.;
        }
        if !ui.pictures.is_empty() {
            round += 58.;
        }
        let fits = ((height * MOST - round) / LINE).floor();
        (fits.max(0.) as usize).clamp(FEWEST_LINES, 30)
    }

    /// "Replying to X" or "Editing your comment", with an × to stop.
    fn reply_whom(&mut self, url: &str, p: Palette, cx: &mut Context<Self>) -> Option<AnyElement> {
        let ui = self.reply(url);
        let (editing, on_line) = (ui.editing.is_some(), ui.is_on_line());
        let (who, on) = match (&ui.editing, &ui.to) {
            (Some(_), _) => (None, None),
            (None, Some(to)) => (Some(to.author.clone()), to.place.clone()),
            (None, None) => return None,
        };
        let url = url.to_owned();
        Some(
            h_flex()
                .gap(px(5.))
                .items_center()
                .text_color(p.secondary)
                .child(if editing {
                    "Editing your comment"
                } else {
                    "Replying to"
                })
                .children(who.map(|who| {
                    div()
                        .min_w_0()
                        .truncate()
                        .font_semibold()
                        .text_color(p.fg)
                        .child(who)
                }))
                .children(on.map(|on| {
                    h_flex()
                        .min_w_0()
                        .gap(px(5.))
                        .child("on")
                        .child(div().min_w_0().truncate().text_color(p.fg).child(on))
                }))
                .child(
                    small_button(
                        "pr-reply-whom",
                        "xmark",
                        if editing {
                            "Stop editing and leave the comment as it was"
                        } else if on_line {
                            "Post it on the PR instead of on this line. The words stay"
                        } else {
                            "Don't reply to them in particular. The words stay"
                        },
                        p,
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| {
                            if this.reply(&url).editing.is_some() {
                                this.stop_edit(&url, cx);
                            } else {
                                this.stop_replying(&url, cx);
                            }
                        },
                    )),
                )
                .into_any_element(),
        )
    }

    /// Write and Preview, the formatting buttons, and the fold.
    fn reply_head(
        &mut self,
        url: &str,
        pr: &PrView,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let ui = self.reply(url);
        let (preview, editing, on_line) = (ui.preview, ui.editing.is_some(), ui.is_on_line());
        let mut views = h_flex()
            .flex_none()
            .p(px(2.))
            .rounded(px(7.))
            .bg(style::chip_fill(cx));
        for (id, title, tip, to) in [
            ("pr-reply-write", "Write", "Write the comment", false),
            (
                "pr-reply-preview",
                "Preview",
                "See it as GitHub will show it",
                true,
            ),
        ] {
            let on = preview == to;
            let (hover, key) = (p.hover, url.to_owned());
            views =
                views.child(
                    tipped(
                        div()
                            .id(id)
                            .px(px(8.))
                            .h(px(20.))
                            .flex()
                            .items_center()
                            .rounded(px(5.))
                            .text_size(px(style::size::DETAIL))
                            .cursor_pointer()
                            .when(on, |d| d.bg(style::chip_hover_fill(cx)).text_color(p.fg))
                            .when(!on, |d| {
                                d.text_color(p.secondary).hover(move |s| s.bg(hover))
                            })
                            .child(title),
                        tip,
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| this.preview_reply(&key, to, cx),
                    )),
                );
        }
        let mut row = h_flex()
            .flex_wrap()
            .gap(px(4.))
            .items_center()
            .child(views)
            .child(div().w(px(4.)));
        if !preview {
            for (id, symbol, tip, mark) in [
                (
                    "pr-mark-bold",
                    "bold",
                    format!("Bold ({})", key("B")),
                    Mark::Bold,
                ),
                (
                    "pr-mark-italic",
                    "italic",
                    format!("Italic ({})", key("I")),
                    Mark::Italic,
                ),
                (
                    "pr-mark-code",
                    "chevron.left.forwardslash.chevron.right",
                    format!("Code ({})", key("E")),
                    Mark::Code,
                ),
                (
                    "pr-mark-link",
                    "link",
                    format!("Link ({})", key("K")),
                    Mark::Link,
                ),
                (
                    "pr-mark-quote",
                    "text.quote",
                    "Quote".to_owned(),
                    Mark::Quote,
                ),
                ("pr-mark-list", "list.bullet", "List".to_owned(), Mark::List),
            ] {
                let url = url.to_owned();
                row = row.child(small_button(id, symbol, tip, p).on_click(cx.listener(
                    move |this, _: &ClickEvent, window, cx| this.press_mark(&url, mark, window, cx),
                )));
            }
            // A runner that can't say whether gh takes pictures can't send
            // them either.
            if pr.attach.is_some() && !editing && !on_line {
                let url = url.to_owned();
                row = row.child(
                    small_button(
                        "pr-reply-picture",
                        "photo",
                        "Add a picture. You can drop or paste one too",
                        p,
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, window, cx| {
                            this.pick_pictures(&url, window, cx)
                        },
                    )),
                );
            }
        }
        let url = url.to_owned();
        row.child(div().flex_1())
            .child(
                small_button(
                    "pr-reply-fold",
                    "chevron.down",
                    "Fold the box to one line. What you've typed stays",
                    p,
                )
                .on_click(
                    cx.listener(move |this, _: &ClickEvent, _, cx| this.fold_reply(&url, cx)),
                ),
            )
            .into_any_element()
    }

    fn reply_words(
        &mut self,
        url: &str,
        input: &Entity<gpui_kit::component::input::TextareaState>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let saving = self.reply(url).editing.as_ref().is_some_and(|e| e.saving);
        let (side, url) = (cx.weak_entity(), url.to_owned());
        div()
            .child(
                crate::composer::bare_textarea(Textarea::new(input))
                    .role(Role::MultilineTextInput)
                    .aria_label("Comment on GitHub")
                    .disabled(saving)
                    .text_size(px(style::size::LABEL))
                    .line_height(px(LINE))
                    .on_paste(move |item, _, cx| {
                        side.update(cx, |this, cx| this.paste_in_reply(&url, item, cx))
                            .unwrap_or(false)
                    }),
            )
            .into_any_element()
    }

    /// The comment as it will read, drawn as the others are.
    fn reply_preview(
        &mut self,
        place: Place<'_>,
        lines: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let text = self.reply(place.url).text.clone();
        let body = if text.trim().is_empty() {
            div()
                .text_color(place.p.faint)
                .child("Nothing to preview yet.")
                .into_any_element()
        } else {
            self.pr_body(place, "reply-preview", &text, 0, cx)
        };
        div()
            .id("pr-reply-previewed")
            .min_h(px(LINE * FEWEST_LINES as f32))
            .max_h(px(LINE * lines as f32))
            .overflow_y_scroll()
            .child(body)
            .into_any_element()
    }

    fn reply_pictures(
        &mut self,
        url: &str,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let pictures = self.reply(url).pictures.clone();
        if pictures.is_empty() {
            return None;
        }
        let mut row = h_flex().flex_wrap().gap(px(8.)).pt(px(4.));
        for picture in pictures {
            let (id, url) = (picture.id, url.to_owned());
            row = row.child(
                div().relative().child(thumbnail(&picture, p)).child(
                    div().absolute().top(px(-5.)).right(px(-5.)).child(
                        crate::composer::remove_badge(SharedString::from(format!(
                            "pr-picture-off-{id}"
                        )))
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, _, cx| this.remove_picture(&url, id, cx),
                        )),
                    ),
                ),
            );
        }
        Some(row.into_any_element())
    }

    /// Draft reply and what goes with it, the gaps left, and Comment.
    fn reply_foot(&mut self, url: &str, p: Palette, cx: &mut Context<Self>) -> AnyElement {
        let has_thread = self.thread(cx).is_some();
        let reads = self.prs.reads();
        let draft = self.draft_button(url, p, cx);
        let ui = self.reply(url);
        let editing = ui.editing.is_some();
        let drafted = ui.before_draft.is_some() && !editing;
        let gaps = rules::describe_gaps(ui.gaps());
        let undo = drafted.then(|| {
            let url = url.to_owned();
            words_button(
                "pr-reply-undo-draft",
                "Undo draft",
                "Put your own words back",
                p,
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.undo_draft(&url, cx)))
        });
        let reads = (has_thread && !editing).then(|| {
            let (words, tip) = match reads {
                DraftReads::Thread => (
                    "Reads: PR + this thread",
                    "A draft reads the pull request and this thread, which is private. Click to have it read the pull request only",
                ),
                DraftReads::Pr => (
                    "Reads: PR only",
                    "A draft reads the pull request only. Click to have it read this thread too",
                ),
            };
            words_button("pr-reply-reads", words, tip, p)
                .child(icon("arrow.up.arrow.down", 10., p.faint))
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.switch_reads(cx)))
        });
        h_flex()
            .flex_wrap()
            .gap(px(8.))
            .items_center()
            .text_size(px(style::size::DETAIL))
            .children(draft)
            .children(undo)
            .children(reads)
            .children(gaps.map(|words| {
                div()
                    .flex_none()
                    .text_color(style::status_warning(cx))
                    .child(words)
            }))
            // Together at the right, on a line of their own when the pane's
            // narrow.
            .child(
                h_flex()
                    .flex_none()
                    .ml_auto()
                    .gap(px(8.))
                    .items_center()
                    .child(
                        div()
                            .text_color(p.faint)
                            .child(if cfg!(target_os = "macos") {
                                "⌘↩"
                            } else {
                                "Ctrl+Enter"
                            }),
                    )
                    .child(self.comment_button(url, cx)),
            )
            .into_any_element()
    }

    /// Comment, or Save on an edit: green, asking once about a gap.
    fn comment_button(&mut self, url: &str, cx: &mut Context<Self>) -> AnyElement {
        let ui = self.reply(url);
        let saving = ui.editing.as_ref().is_some_and(|e| e.saving);
        let ready = !ui.is_empty() && !saving && ui.held.is_none();
        let (words, tip) = if ui.editing.is_some() {
            if saving {
                ("Saving…", "Saving it on GitHub")
            } else {
                ("Save", "Change the comment on GitHub")
            }
        } else if ui.confirm_gap {
            (
                "Post with the gap?",
                "There's a [gap] you haven't filled in. Press again to post it as it is",
            )
        } else if ui.is_on_line() {
            (
                "Reply",
                "Posts it under this line on GitHub, as your gh account. You get five seconds to undo it",
            )
        } else {
            (
                "Comment",
                "Posts it on the PR on GitHub, as your gh account. You get five seconds to undo it",
            )
        };
        let text = gpui::white();
        let url = url.to_owned();
        tipped(
            h_flex()
                .id("pr-comment")
                .flex_none()
                .h(px(24.))
                .px(px(10.))
                .gap(px(5.))
                .items_center()
                .rounded(px(6.))
                .bg(hsla(0.36, 0.45, 0.33, 1.))
                .text_size(px(style::size::LABEL))
                .text_color(text)
                .font_medium()
                .when(saving, |s| {
                    s.child(crate::spinner::TurningArc::new(11., text))
                })
                .child(words)
                .when(ready, |s| s.cursor_pointer())
                .when(!ready, |s| s.opacity(0.55)),
            tip,
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.press_comment(&url, cx)))
        .into_any_element()
    }

    /// The comment on its way, with Undo while it waits.
    fn held_strip(&mut self, url: &str, p: Palette, cx: &mut Context<Self>) -> Option<AnyElement> {
        let sending = self.reply(url).held.as_ref()?.sending;
        let url = url.to_owned();
        Some(
            h_flex()
                .h(px(28.))
                .px(px(10.))
                .gap(px(7.))
                .items_center()
                .rounded(px(7.))
                .bg(style::chip_fill(cx))
                .text_size(px(style::size::DETAIL))
                .text_color(p.fg)
                .child(crate::spinner::TurningArc::new(11., p.secondary))
                .child(if sending {
                    "Posting…"
                } else {
                    "Posting in a moment"
                })
                .child(div().flex_1())
                .when(!sending, |s| {
                    s.child(
                        words_button(
                            "pr-comment-undo",
                            "Undo",
                            "Don't post it. It goes back in the box",
                            p,
                        )
                        .text_color(style::link_text(cx))
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, _, cx| this.undo_comment(&url, cx),
                        )),
                    )
                })
                .into_any_element(),
        )
    }

    /// What went wrong, what it's worth knowing, and a draft waiting.
    fn reply_notes(&mut self, url: &str, p: Palette, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let mut out = Vec::new();
        let pr_ui = self.prs.ui.entry(url.to_owned()).or_default();
        let error = pr_ui.error.clone().filter(|_| pr_ui.error_at_box);
        let (note, spare) = (pr_ui.reply.note.clone(), pr_ui.reply.spare_draft.is_some());
        let aside: Vec<String> = pr_ui
            .reply
            .aside
            .iter()
            .map(|a| a.describe_aside())
            .collect();
        if let Some(error) = error {
            let url = url.to_owned();
            out.push(
                h_flex()
                    .px(px(10.))
                    .py(px(6.))
                    .gap(px(8.))
                    .items_center()
                    .rounded(px(7.))
                    .bg(style::error_background(cx))
                    .text_size(px(style::size::DETAIL))
                    .text_color(style::failed_text(cx))
                    .child(div().flex_1().min_w_0().child(error))
                    .child(
                        small_button("pr-reply-error-off", "xmark", "Hide this", p).on_click(
                            cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.prs.ui.entry(url.clone()).or_default().error = None;
                                cx.notify();
                            }),
                        ),
                    )
                    .into_any_element(),
            );
        }
        if let Some(note) = note {
            let url = url.to_owned();
            out.push(
                h_flex()
                    .px(px(10.))
                    .py(px(5.))
                    .gap(px(6.))
                    .items_center()
                    .rounded(px(7.))
                    .bg(style::chip_fill(cx))
                    .text_size(px(style::size::DETAIL))
                    .text_color(p.fg)
                    .child(div().min_w_0().child(note.words().to_owned()))
                    .when(matches!(note, Note::OldGh), |s| {
                        s.child(
                            words_button("pr-update-gh", UPDATE_GH, "Copy this command", p)
                                .font_family(cx.theme().mono_font_family.clone())
                                .child(icon("doc.on.doc", 10., p.secondary))
                                .on_click(|_, _, cx| {
                                    cx.write_to_clipboard(ClipboardItem::new_string(
                                        UPDATE_GH.to_owned(),
                                    ))
                                }),
                        )
                    })
                    .child(div().flex_1())
                    .child(
                        small_button("pr-reply-note-off", "xmark", "Hide this", p).on_click(
                            cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.reply(&url).note = None;
                                cx.notify();
                            }),
                        ),
                    )
                    .into_any_element(),
            );
        }
        for (at, words) in aside.into_iter().enumerate() {
            let (use_url, drop_url) = (url.to_owned(), url.to_owned());
            out.push(
                h_flex()
                    .px(px(10.))
                    .py(px(5.))
                    .gap(px(8.))
                    .items_center()
                    .rounded(px(7.))
                    .bg(style::chip_fill(cx))
                    .text_size(px(style::size::DETAIL))
                    .text_color(p.fg)
                    .child(div().flex_1().min_w_0().child(words))
                    .child(
                        words_button(
                            ("pr-reply-use-aside", at),
                            "Put it in the box",
                            "Swap it with what's in the box, which is kept here",
                            p,
                        )
                        .text_color(style::link_text(cx))
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, _, cx| this.use_aside(&use_url, at, cx),
                        )),
                    )
                    .child(
                        small_button(
                            ("pr-reply-drop-aside", at),
                            "xmark",
                            "Throw this comment away",
                            p,
                        )
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, _, cx| this.drop_aside(&drop_url, at, cx),
                        )),
                    )
                    .into_any_element(),
            );
        }
        if spare {
            let (use_url, drop_url) = (url.to_owned(), url.to_owned());
            out.push(
                h_flex()
                    .px(px(10.))
                    .h(px(28.))
                    .gap(px(8.))
                    .items_center()
                    .rounded(px(7.))
                    .bg(style::chip_fill(cx))
                    .text_size(px(style::size::DETAIL))
                    .text_color(p.fg)
                    .child(icon("sparkles", 11., p.secondary))
                    .child("The draft is kept here, so your words stay as they are")
                    .child(div().flex_1())
                    .child(
                        words_button(
                            "pr-reply-use-draft",
                            "Use it",
                            "Put the draft in the box. Undo draft brings your words back",
                            p,
                        )
                        .text_color(style::link_text(cx))
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, _, cx| this.use_spare_draft(&use_url, cx),
                        )),
                    )
                    .child(
                        small_button("pr-reply-drop-draft", "xmark", "Throw the draft away", p)
                            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.drop_spare_draft(&drop_url, cx)
                            })),
                    )
                    .into_any_element(),
            );
        }
        out
    }

    // ------------------------------------------------------------ @ names

    /// The people an `@` being typed could be, over it.
    fn names_list(
        &mut self,
        url: &str,
        input: &Entity<gpui_kit::component::input::TextareaState>,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let (range, names) = self.offer_names(url, cx)?;
        let at = input.read(cx).range_to_bounds(&range)?;
        let picked = self.reply(url).picked_name.min(names.len() - 1);
        let mut list = v_flex()
            .occlude()
            .p(px(4.))
            .rounded(px(8.))
            .bg(cx.theme().popover)
            .border_1()
            .border_color(p.card_border)
            .shadow_lg()
            .text_size(px(style::size::LABEL));
        for (i, name) in names.into_iter().enumerate() {
            let (hover, url, who) = (p.hover, url.to_owned(), name.clone());
            list = list.child(
                tipped(
                    div()
                        .id(("pr-name", i))
                        .px(px(8.))
                        .py(px(3.))
                        .rounded(px(5.))
                        .cursor_pointer()
                        .when(i == picked, |s| s.bg(hover))
                        .hover(move |s| s.bg(hover))
                        .child(format!("@{name}")),
                    format!("Mention {name}"),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.pick_name(&url, &who, window, cx)
                })),
            );
        }
        Some(
            deferred(
                anchored()
                    .anchor(Anchor::BottomLeft)
                    .position(point(at.left(), at.top() - px(4.)))
                    .snap_to_window_with_margin(px(8.))
                    .child(list),
            )
            .with_priority(2)
            .into_any_element(),
        )
    }

    fn move_name(&mut self, url: &str, down: bool, cx: &mut Context<Self>) -> bool {
        let Some((_, names)) = self.offer_names(url, cx) else {
            return false;
        };
        let ui = self.reply(url);
        let (n, at) = (names.len(), ui.picked_name.min(names.len() - 1));
        ui.picked_name = if down { (at + 1) % n } else { (at + n - 1) % n };
        cx.notify();
        true
    }

    fn take_name(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some((_, names)) = self.offer_names(url, cx) else {
            return false;
        };
        let at = self.reply(url).picked_name.min(names.len() - 1);
        self.pick_name(url, &names[at], window, cx);
        true
    }
}

/// Over the box while files are dragged onto it.
fn drop_hint(attach: Option<bool>, cx: &App) -> impl IntoElement {
    let accent = style::link_text(cx);
    let words = match attach {
        Some(true) => "Drop to add to your comment",
        Some(false) => "Pictures need a newer gh. Drop to see how to update it",
        None => "This runner can't send pictures yet",
    };
    let hint = div()
        .absolute()
        .inset_0()
        .invisible()
        .flex()
        .items_center()
        .justify_center()
        .border_1()
        .border_color(accent)
        .bg(cx.theme().background.opacity(0.92))
        .text_size(px(style::size::LABEL))
        .text_color(style::label_text(cx))
        .child(words);
    hint.group_drag_over::<ExternalPaths>(DROP_GROUP, |s| s.visible())
        .group_drag_over::<crate::file_drag::DraggedFile>(DROP_GROUP, |s| s.visible())
}
