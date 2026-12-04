// Comments are kept by thread and file while the app is open. Moving a
// batch into the composer gives it the usual draft and send recovery.
use super::{FileBody, FilePanelMeta, SidePane};
use crate::push_button::PushButton;
use crate::style::{self, px};
use gpui_kit::base::RangeHighlight;
use gpui_kit::component::input::{
    Input, InputContent, InputState, Position, RangeDecoration, RangeDecorationStyle,
};
use gpui_kit::component::{h_flex, v_flex, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::{ops::Range, sync::Arc};

#[derive(Clone)]
struct Passage {
    quote: String,
    source: Arc<str>,
    range: Option<Range<usize>>,
}

struct Comment {
    passage: Passage,
    note: String,
}

#[derive(Default)]
pub(super) struct Review {
    selected: Option<Passage>,
    input: Option<Entity<InputState>>,
    comments: Vec<Comment>,
}

type ReviewKey = (String, String);

fn key(meta: &FilePanelMeta) -> ReviewKey {
    (meta.thread_id.clone(), meta.path.clone())
}

fn review_message(path: &str, comments: &[Comment]) -> String {
    let mut text = format!("Review comments for {path}\n");
    for (i, comment) in comments.iter().enumerate() {
        let passage = &comment.passage;
        let anchor = passage.range.as_ref().map(|range| {
            let line = |offset| {
                passage.source.as_bytes()[..offset]
                    .iter()
                    .filter(|&&b| b == b'\n')
                    .count()
                    + 1
            };
            let first = line(range.start);
            let last = line(range.end.saturating_sub(1));
            if first == last {
                format!(", line {first}")
            } else {
                format!(", lines {first}–{last}")
            }
        });
        text.push_str(&format!(
            "\n**Comment {}{}**\n",
            i + 1,
            anchor.unwrap_or_default()
        ));
        for line in passage.quote.lines() {
            text.push_str("> ");
            text.push_str(line);
            text.push('\n');
        }
        text.push('\n');
        text.push_str(&comment.note);
        text.push('\n');
    }
    text
}

impl SidePane {
    pub(super) fn capture_file_selection(
        &mut self,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(meta) = self.file_panels.get(id) else {
            return;
        };
        if meta.editing || meta.thread_id.is_empty() {
            return;
        }
        let Some(open) = self.files.open.get(id) else {
            return;
        };
        let (quote, source, range) = match &open.body {
            FileBody::Markdown { doc, text }
                if doc.read(cx).focus_handle().contains_focused(window, cx) =>
            {
                let doc = doc.read(cx);
                (
                    doc.selected_text(),
                    text.clone(),
                    doc.selected_source_range(),
                )
            }
            FileBody::Text {
                editor: Some(editor),
                text,
                ..
            } if editor
                .read(cx)
                .focus_handle(cx)
                .contains_focused(window, cx) =>
            {
                let editor = editor.read(cx);
                (
                    editor.selected_text().to_string(),
                    text.clone(),
                    Some(editor.selected_range()),
                )
            }
            _ => return,
        };
        let review = self.files.reviews.entry(key(meta)).or_default();
        if review.input.is_none() {
            review.selected = (!quote.trim().is_empty() && quote.len() <= 2_000).then(|| Passage {
                quote,
                range: range.filter(|range| source.get(range.clone()).is_some()),
                source,
            });
            cx.notify();
        }
    }

    pub(super) fn file_review_bar(
        &self,
        meta: &FilePanelMeta,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let key = key(meta);
        let review = self.files.reviews.get(&key)?;
        if review.selected.is_none() && review.comments.is_empty() {
            return None;
        }
        let palette = super::palette(cx);
        let mut column = v_flex()
            .flex_none()
            .p(px(8.))
            .gap(px(6.))
            .border_t_1()
            .border_color(palette.hairline);
        if !review.comments.is_empty() {
            let mut comments = v_flex()
                .id("file-review-comments")
                .max_h(px(160.))
                .overflow_y_scroll();
            for (index, comment) in review.comments.iter().enumerate() {
                let target = key.clone();
                let remove = PushButton::new(
                    ("file-review-delete", index),
                    "Remove",
                    "Remove this comment from the review",
                )
                .small()
                .render(
                    cx,
                    cx.listener(move |this, _, _, cx| {
                        if let Some(review) = this.files.reviews.get_mut(&target) {
                            if index < review.comments.len() {
                                review.comments.remove(index);
                            }
                        }
                        this.refresh_review_marks(&target, cx);
                        cx.notify();
                    }),
                );
                comments = comments.child(
                    h_flex()
                        .gap(px(6.))
                        .items_start()
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .child(
                                    div()
                                        .truncate()
                                        .text_color(palette.secondary)
                                        .child(comment.passage.quote.clone()),
                                )
                                .child(div().child(comment.note.clone())),
                        )
                        .child(remove),
                );
            }
            column = column.child(comments);
        }
        let mut buttons = h_flex().gap(px(6.)).flex_wrap();
        if let Some(input) = &review.input {
            let target = key.clone();
            let entry = input.clone();
            buttons = buttons.child(
                PushButton::new(
                    "file-review-save",
                    "Save comment",
                    "Keep this comment for the review",
                )
                .small()
                .render(
                    cx,
                    cx.listener(move |this, _, _, cx| {
                        let note = entry.read(cx).value().trim().to_owned();
                        if note.is_empty() || note.len() > 1_000 {
                            return;
                        }
                        if let Some(review) = this.files.reviews.get_mut(&target) {
                            if let Some(passage) = review.selected.take() {
                                review.comments.push(Comment { passage, note });
                            }
                            review.input = None;
                        }
                        this.refresh_review_marks(&target, cx);
                        cx.notify();
                    }),
                ),
            );
            let target = key.clone();
            buttons = buttons.child(
                PushButton::new(
                    "file-review-cancel",
                    "Cancel",
                    "Close this comment without saving",
                )
                .small()
                .render(
                    cx,
                    cx.listener(move |this, _, _, cx| {
                        if let Some(review) = this.files.reviews.get_mut(&target) {
                            review.input = None;
                            review.selected = None;
                        }
                        cx.notify();
                    }),
                ),
            );
            if let Some(passage) = &review.selected {
                column = column.child(
                    div()
                        .truncate()
                        .text_color(palette.secondary)
                        .child(passage.quote.clone()),
                );
            }
            column = column.child(Input::new(input).small());
        } else {
            if review.selected.is_some() && review.comments.len() < 12 {
                let target = key.clone();
                buttons = buttons.child(
                    PushButton::new(
                        "file-review-add",
                        "Add comment",
                        "Write a comment on the selected text",
                    )
                    .small()
                    .render(
                        cx,
                        cx.listener(move |this, _, window, cx| {
                            if let Some(review) = this.files.reviews.get_mut(&target) {
                                let input = cx.new(|cx| {
                                    InputState::new(window, cx)
                                        .placeholder("Comment on this passage")
                                        .validate(|note, _| note.len() <= 1_000)
                                });
                                input.update(cx, |input, cx| input.focus(window, cx));
                                crate::web_panels::keyboard_to_app(window);
                                review.input = Some(input);
                                cx.notify();
                            }
                        }),
                    ),
                );
            }
            if !review.comments.is_empty() {
                let target = key.clone();
                buttons = buttons.child(
                    PushButton::new(
                        "file-review-compose",
                        "Add review to message",
                        "Put all comments in the thread’s message box",
                    )
                    .small()
                    .render(
                        cx,
                        cx.listener(move |this, _, window, cx| {
                            this.compose_file_review(&target, window, cx);
                        }),
                    ),
                );
            }
        }
        Some(
            column
                .child(buttons)
                .text_size(px(style::size::DETAIL))
                .into_any_element(),
        )
    }

    fn compose_file_review(
        &mut self,
        target: &ReviewKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(app) = self.app.upgrade() else {
            return;
        };
        let Some(pane) = app.read(cx).pane_for(&target.0, cx) else {
            return;
        };
        // A file can stay open when the user selects another thread. Send
        // feedback only through the owning thread's visible composer.
        if self.thread(cx).is_none_or(|thread| thread.id != target.0) {
            return;
        }
        let Some(review) = self.files.reviews.remove(target) else {
            return;
        };
        let draft = review_message(&target.1, &review.comments);
        let composer = pane.read(cx).composer.clone();
        let input = composer.read(cx).input.clone();
        input.update(cx, |state, cx| {
            let current = state.content();
            let prefix = current.text().to_string();
            let text = if prefix.is_empty() {
                draft
            } else {
                format!("{prefix}\n\n{draft}")
            };
            let line = text.matches('\n').count() as u32;
            let mut next = InputContent::new(text);
            for span in current.tokens() {
                if let Ok(content) = next.clone().with_token(span.range(), span.token().clone()) {
                    next = content;
                }
            }
            state.set_value(next, window, cx);
            state.set_cursor_position(Position::new(line, 0), window, cx);
        });
        composer.update(cx, |composer, cx| composer.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.refresh_review_marks(target, cx);
        cx.notify();
    }

    pub(crate) fn refresh_file_review_marks(&mut self, panel_id: &str, cx: &mut Context<Self>) {
        if let Some(meta) = self.file_panels.get(panel_id) {
            self.refresh_review_marks(&key(meta), cx);
        }
    }

    fn refresh_review_marks(&mut self, target: &ReviewKey, cx: &mut Context<Self>) {
        let Some((id, _)) = self
            .file_panels
            .iter()
            .find(|(_, meta)| &key(meta) == target)
        else {
            return;
        };
        let Some(open) = self.files.open.get_mut(id) else {
            return;
        };
        let comments = self
            .files
            .reviews
            .get(target)
            .map_or(&[][..], |review| &review.comments);
        let color = crate::file_find::match_colours().1;
        match &open.body {
            FileBody::Markdown { doc, text } if open.find.is_none() => {
                doc.update(cx, |state, cx| {
                    let rendered = state.rendered_text();
                    let marks = comments
                        .iter()
                        .filter_map(|comment| {
                            let passage = &comment.passage;
                            if passage.source != *text {
                                return None;
                            }
                            rendered
                                .range_for_source(passage.range.clone()?)
                                .map(|range| RangeHighlight::new(range, color))
                        })
                        .collect::<Vec<_>>();
                    let _ = state.set_range_highlights(marks, cx);
                });
            }
            FileBody::Text {
                editor: Some(editor),
                text,
                ..
            } => {
                let marks = comments
                    .iter()
                    .filter(|comment| comment.passage.source == *text)
                    .filter_map(|comment| comment.passage.range.clone())
                    .map(|range| {
                        RangeDecoration::new(range)
                            .with_style(RangeDecorationStyle::Fill)
                            .with_color(color)
                    })
                    .collect::<Vec<_>>();
                open.review_marks = (!marks.is_empty()).then(|| {
                    editor.update(cx, |editor, cx| {
                        editor.create_range_decorations_collection(marks, cx)
                    })
                });
            }
            _ => {}
        }
    }
}
