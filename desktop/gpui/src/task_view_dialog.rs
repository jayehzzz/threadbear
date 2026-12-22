//! The dialog a saved view's sentence is said in
//! (docs/protocol/task-workspace.md, "Saved views (desktop)"), for a new view
//! and, from Edit, for changing the open one. Mike found the one-line box
//! New view used to turn into confusing (20 Dec 2026: "it's designed to be
//! natural language, right? So I need a box that kind of explains that") and
//! picked a dialog in the middle (review 5b21f422, sketch C) over the box
//! growing in the left bar or filling the main pane. Edit opens it too
//! (review 749d7319: "a modal comes up instead ... use natural language to
//! change"), saying what the view shows now since it covers the chips.
//!
//! The state is the app's (`ViewEdit` in task_views.rs): the dialog is up in
//! `Typing` and `Parsing` and nowhere else. This draws it from that state and
//! hands every press back to the app's methods there. A sentence used closes
//! it from the app (`close_view_dialog_layer`); Escape, a press outside and
//! Cancel close it from here and tell the app (`close_view_dialog`).
use crate::app::Threadbear;
use crate::highlights::{tipped, tipped_as};
use crate::style::{self, px, size};
use gpui_kit::component::dialog::{Dialog, DialogEntrance};
use gpui_kit::component::input::{Textarea, TextareaState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;

/// Sentences to start from, each one the runner's model reads well
/// (checked on Mike's live runner, 20 Dec 2026).
const EXAMPLES: [&str; 3] = [
    "high priority with no due date",
    "overdue or due this week, not in the backlog",
    "things agents added that I haven't touched in a month",
];

/// Changes to say to a view (contract, task #167).
const CHANGE_EXAMPLES: [&str; 3] = [
    "also anything urgent",
    "not in the backlog",
    "only ones with no due date",
];

impl Threadbear {
    /// Puts the dialog up over the window, its box focused. The state is
    /// already `Typing`.
    pub(crate) fn open_view_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(input) = self
            .tasks
            .page
            .edit
            .find_dialog_sentence()
            .map(|s| s.input.clone())
        else {
            return;
        };
        let app = cx.entity();
        let sheet = cx.new(|cx| ViewDialog {
            app: app.downgrade(),
            input: input.clone(),
            _changes: [
                cx.observe(&app, |_, _, cx| cx.notify()),
                cx.observe(&input, |_, _, cx| cx.notify()),
            ],
        });
        let close_app = app.downgrade();
        let ok_input = input.clone();
        window.open_dialog(cx, move |dialog, _, cx| {
            let close_app = close_app.clone();
            let ok_app = close_app.clone();
            let ok_input = ok_input.clone();
            dialog
                .w(px(560.))
                .centered()
                .entrance(DialogEntrance::FadeSlide)
                .p(px(22.))
                .bg(cx.theme().popover)
                .border_1()
                .border_color(style::card_border(cx))
                .rounded(px(14.))
                .close_button(false)
                .child(sheet.clone())
                // Return never closes it by itself: in the box the box's own
                // PressEnter sends (task_views.rs); anywhere else in the
                // dialog it sends here, and the dialog stays up till it's read.
                .on_ok(move |_, window, cx| {
                    let in_box = ok_input
                        .read(cx)
                        .focus_handle(cx)
                        .within_focused(window, cx);
                    if !in_box {
                        if let Some(app) = ok_app.upgrade() {
                            app.update(cx, |app, cx| app.send_view_sentence(window, cx));
                        }
                    }
                    false
                })
                // Escape or a press outside.
                .on_close(move |_, _, cx| {
                    if let Some(app) = close_app.upgrade() {
                        app.update(cx, |app, cx| app.close_view_dialog(cx));
                    }
                })
        });
        let layer = Dialog::active_priority(window, cx);
        if let Some(sentence) = self.tasks.page.edit.find_dialog_sentence_mut() {
            sentence.dialog = layer;
        }
        // open_dialog focuses its host synchronously, before the box.
        window.defer(cx, move |window, cx| {
            input.update(cx, |s, cx| s.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
        });
    }

    /// Takes the dialog down from the app's side, when it's still the one
    /// on top: on_close doesn't run for this, so the state's already moved.
    pub(crate) fn close_view_dialog_layer(
        &mut self,
        layer: Option<usize>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if layer.is_some() && Dialog::active_priority(window, cx) == layer {
            window.close_dialog(cx);
        }
    }
}

/// The dialog's content, drawn from the app's `ViewEdit`.
struct ViewDialog {
    app: WeakEntity<Threadbear>,
    input: Entity<TextareaState>,
    _changes: [Subscription; 2],
}

impl ViewDialog {
    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(app) = self.app.upgrade() {
            app.update(cx, |app, cx| app.send_view_sentence(window, cx));
        }
    }

    fn cancel(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        window.close_dialog(cx);
        if let Some(app) = self.app.upgrade() {
            app.update(cx, |app, cx| app.close_view_dialog(cx));
        }
    }

    fn by_hand(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(app) = self.app.upgrade() {
            app.update(cx, |app, cx| app.make_view_by_hand(window, cx));
        }
    }
}

impl ViewDialog {
    /// Three sentences to start from, each sent when pressed.
    fn render_examples(
        &self,
        examples_said: [&'static str; 3],
        changing: bool,
        parsing: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let hover = style::hover_fill(cx);
        let hairline = style::hairline(cx);
        let mut examples = v_flex().gap(px(6.)).child(
            div()
                .text_size(px(size::DETAIL))
                .text_color(style::secondary_text(cx))
                .child("Try one of these"),
        );
        for (at, example) in examples_said.iter().enumerate() {
            let text = (*example).to_owned();
            let chip = tipped(
                div()
                    .id(("task-view-example", at))
                    .px(px(10.))
                    .py(px(5.))
                    .rounded(px(8.))
                    .border_1()
                    .border_color(hairline)
                    .bg(style::chip_fill(cx))
                    .text_size(px(size::DETAIL))
                    .when(parsing, |el| el.opacity(0.5))
                    .when(!parsing, |el| {
                        el.cursor_pointer().hover(move |s| s.bg(hover))
                    }),
                if changing {
                    format!("Change the view with \u{201c}{example}\u{201d}")
                } else {
                    format!("Make a view from \u{201c}{example}\u{201d}")
                },
            )
            .child(format!("\u{201c}{example}\u{201d}"))
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                if this
                    .app
                    .upgrade()
                    .is_some_and(|a| a.read(cx).tasks.page.edit.is_parsing())
                {
                    return;
                }
                let text = text.clone();
                this.input.update(cx, |s, cx| s.set_value(text, window, cx));
                this.send(window, cx);
            }));
            examples = examples.child(h_flex().child(chip));
        }
        examples
    }
}

impl Render for ViewDialog {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(app) = self.app.upgrade() else {
            return div().into_any_element();
        };
        let (changing, note, parsing) = {
            let app = app.read(cx);
            let edit = &app.tasks.page.edit;
            let Some(sentence) = edit.find_dialog_sentence() else {
                return div().into_any_element();
            };
            let changing = sentence
                .target
                .as_deref()
                .and_then(|id| app.find_task_view(id))
                .map(|v| (v.name.clone(), app.describe_view(v)));
            (changing, sentence.note.clone(), edit.is_parsing())
        };
        let (title, lead, examples_said, verb) = match &changing {
            Some((name, _)) => (
                format!("Change \u{201c}{name}\u{201d}"),
                "Say what to change in your own words.",
                CHANGE_EXAMPLES,
                "Change view",
            ),
            None => (
                "New view".to_owned(),
                "What should this view show? Say it in your own words, like you'd ask a person.",
                EXAMPLES,
                "Make view",
            ),
        };
        let empty = self.input.read(cx).value().trim().is_empty();
        let hover = style::hover_fill(cx);

        let input_box = tipped_as(
            div().id("task-view-sentence").w_full(),
            if changing.is_some() {
                "Say or type what to change. Return changes it, Shift-Return adds a line"
            } else {
                "Say or type what the view shows. Return makes it, Shift-Return adds a line"
            },
            Role::GenericContainer,
        )
        .child(Textarea::new(&self.input).disabled(parsing));

        let by_hand = changing.is_none().then(|| {
            tipped(
                div()
                    .id("task-view-by-hand")
                    .flex_none()
                    .rounded(px(6.))
                    .px(px(8.))
                    .py(px(3.))
                    .text_size(px(size::DETAIL))
                    .text_color(style::link_text(cx))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover)),
                "Make the view by picking its filters yourself",
            )
            .child("Pick filters by hand")
            .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
                this.by_hand(window, cx);
            }))
        });
        let note_row = note.map(|note| {
            h_flex()
                .w_full()
                .items_center()
                .gap(px(8.))
                .child(
                    tipped_as(
                        div()
                            .id("task-view-note")
                            .flex_1()
                            .min_w_0()
                            .text_size(px(size::DETAIL))
                            .text_color(style::needs_you_text(cx)),
                        note.clone(),
                        Role::GenericContainer,
                    )
                    .child(note),
                )
                .children(by_hand)
        });

        let examples = self.render_examples(examples_said, changing.is_some(), parsing, cx);

        let (primary, primary_hover, primary_text) = (
            cx.theme().primary,
            cx.theme().primary_hover,
            cx.theme().primary_foreground,
        );
        let can_make = !empty && !parsing;
        let make = tipped(
            h_flex()
                .id("task-view-make")
                .flex_none()
                .gap(px(6.))
                .items_center()
                .rounded(px(6.))
                .px(px(12.))
                .py(px(5.))
                .bg(primary)
                .text_color(primary_text)
                .text_size(px(size::LABEL))
                .when(can_make, |el| {
                    el.cursor_pointer().hover(move |s| s.bg(primary_hover))
                })
                .when(!can_make && !parsing, |el| el.opacity(0.45))
                .when(parsing, |el| {
                    el.child(
                        crate::spinner::Spinner::new()
                            .with_size(px(12.))
                            .color(primary_text),
                    )
                })
                .child(if parsing { "Reading…" } else { verb }),
            match (parsing, empty, changing.is_some()) {
                (true, _, _) => "Reading what you said",
                (_, true, true) => "Say what to change first",
                (_, true, false) => "Say what to show first",
                (_, false, true) => "Change this view",
                (_, false, false) => "Make this view",
            },
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            if can_make {
                this.send(window, cx);
            }
        }));
        let cancel = tipped(
            div()
                .id("task-view-dialog-cancel")
                .flex_none()
                .rounded(px(6.))
                .px(px(10.))
                .py(px(5.))
                .text_size(px(size::LABEL))
                .text_color(style::secondary_text(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover)),
            if changing.is_some() {
                "Leave the view as it is"
            } else {
                "Don't make this view"
            },
        )
        .child("Cancel")
        .on_click(cx.listener(|this, _: &ClickEvent, window, cx| this.cancel(window, cx)));

        v_flex()
            .id("task-view-dialog")
            .w_full()
            .gap(px(14.))
            .child(
                div()
                    .text_size(px(20.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(title),
            )
            .child(div().text_color(style::secondary_text(cx)).child(lead))
            .children(changing.map(|(_, now)| {
                tipped_as(
                    div()
                        .id("task-view-now")
                        .text_size(px(size::DETAIL))
                        .text_color(style::faint_text(cx)),
                    format!("Now: {now}"),
                    Role::GenericContainer,
                )
                .child(format!("Now: {now}"))
            }))
            .child(input_box)
            .children(note_row)
            .child(examples)
            .child(
                h_flex()
                    .w_full()
                    .justify_end()
                    .gap(px(8.))
                    .child(cancel)
                    .child(make),
            )
            .into_any_element()
    }
}
