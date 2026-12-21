//! The invitation doesn't focus anything. Opening it or replaying a release
//! freezes the deck so a new runner status can't change pages under the reader.
use crate::a11y::A11yRole as _;
use crate::activity_panels::{icon_button, push_button, text_button, text_line};
use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::style::{self, px};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::updates::{release_day, ReleaseTour};

#[derive(Default)]
pub(crate) struct TourState {
    reading: Option<Reading>,
    pub(crate) media: crate::tour_media::TourMedia,
}

struct Reading {
    deck: ReleaseTour,
    page: usize,
    focus: FocusHandle,
    before: Option<FocusHandle>,
}

impl TourState {
    pub(crate) fn is_open(&self) -> bool {
        self.reading.is_some()
    }
}

#[derive(Clone, Copy)]
enum Action {
    Open,
    Dismiss,
    Go(usize),
    Close,
}

fn wave() -> impl IntoElement {
    let image = crate::hello::bear(threadbear_core::hello::Pose::Wave);
    img(ImageSource::Image(image))
        .size(px(48.))
        .object_fit(ObjectFit::Contain)
}

fn invitation(deck: &ReleaseTour) -> String {
    let n = deck.highlights.len();
    let word = if n == 1 { "highlight" } else { "highlights" };
    format!("{n} {word} from {}", release_day(&deck.tag, None))
}

impl Threadbear {
    fn release_deck(&self) -> Option<&ReleaseTour> {
        self.updates_panel.runner.as_ref()?.tour.as_ref()
    }

    fn invited_release(&self) -> Option<&ReleaseTour> {
        self.release_deck().filter(|deck| {
            !self.updates_panel.tour.is_open()
                && self.hello.at.is_none()
                && !self.tour.tour.is_on()
                && self.anything.is_none()
                && self.share_popover.is_none()
                && deck.should_offer(self.settings.saved.last_release_tour.as_deref())
        })
    }

    fn move_tour(&mut self, action: Action, window: &mut Window, cx: &mut Context<Self>) {
        match action {
            Action::Open | Action::Dismiss => {
                let Some(deck) = self.release_deck().cloned() else {
                    return;
                };
                if deck.should_offer(self.settings.saved.last_release_tour.as_deref()) {
                    self.settings.saved.last_release_tour = Some(deck.tag.clone());
                    self.settings.save();
                }
                if matches!(action, Action::Open) {
                    let before = window.focused(cx);
                    let focus = cx.focus_handle();
                    window.focus(&focus, cx);
                    crate::web_panels::keyboard_to_app(window);
                    self.updates_panel.tour.reading = Some(Reading {
                        deck,
                        page: 0,
                        focus,
                        before,
                    });
                }
            }
            Action::Go(index) => {
                let Some(reading) = self.updates_panel.tour.reading.as_mut() else {
                    return;
                };
                if index >= reading.deck.highlights.len() || index == reading.page {
                    return;
                }
                reading.page = index;
                self.updates_panel.tour.media = Default::default();
            }
            Action::Close => {
                if let Some(reading) = self.updates_panel.tour.reading.take() {
                    self.updates_panel.tour.media = Default::default();
                    if let Some(before) = reading.before {
                        window.focus(&before, cx);
                        crate::web_panels::keyboard_to_app(window);
                    }
                }
            }
        }
        cx.notify();
    }

    pub(crate) fn release_replay(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let date = release_day(&self.release_deck()?.tag, None);
        Some(text_button(
            "release-replay",
            format!("What’s new · {date}"),
            "Replay the highlights of this release",
            13.,
            true,
            false,
            cx,
            |app, window, cx| app.move_tour(Action::Open, window, cx),
        ))
    }

    pub(crate) fn release_tour_lines(&self) -> Vec<String> {
        let mut lines = Vec::new();
        if let Some(r) = &self.updates_panel.tour.reading {
            lines.push(format!(
                "{} of {} · {}",
                r.page + 1,
                r.deck.highlights.len(),
                r.deck.highlights[r.page].title
            ));
        } else if let Some(d) = self.invited_release() {
            lines.push(invitation(d));
        }
        if let Some(d) = self.release_deck() {
            lines.push(format!("What’s new · {}", release_day(&d.tag, None)));
        }
        lines
    }

    pub(crate) fn render_release_tour(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let fg = style::label_text(cx);
        let muted = style::secondary_text(cx);
        let bg = cx.theme().popover;
        let edge = style::card_border(cx);
        if let Some(deck) = self.invited_release() {
            let bubble = h_flex()
                .absolute()
                .left(px(16.))
                .bottom(px(16.))
                .occlude()
                .gap(px(10.))
                .p(px(10.))
                .rounded(px(14.))
                .bg(bg)
                .border_1()
                .border_color(edge)
                .shadow_lg()
                .child(wave())
                .child(
                    v_flex()
                        .gap(px(3.))
                        .child(text_line("What’s new", 14., fg).font_weight(FontWeight::BOLD))
                        .child(text_line(invitation(deck), 12., muted)),
                )
                .child(push_button(
                    "release-view",
                    "View",
                    "View the highlights of this release",
                    false,
                    false,
                    cx,
                    |app, window, cx| app.move_tour(Action::Open, window, cx),
                ))
                .child(icon_button(
                    "release-dismiss",
                    "xmark",
                    "Dismiss this invitation. Replay it in Updates.",
                    false,
                    cx,
                    |app, window, cx| app.move_tour(Action::Dismiss, window, cx),
                ));
            return Some(bubble.into_any_element());
        }

        let reading = self.updates_panel.tour.reading.as_ref()?;
        let focus = reading.focus.clone();
        let page = reading.page;
        let n = reading.deck.highlights.len();
        let highlight = reading.deck.highlights[page].clone();
        let date = release_day(&reading.deck.tag, None);
        let link = reading.deck.link.clone();
        let thread = reading
            .deck
            .thread_id
            .clone()
            .filter(|id| self.threads.contains_key(id));
        let last = page + 1 == n;
        let next = if last {
            Action::Close
        } else {
            Action::Go(page + 1)
        };
        let header = h_flex()
            .gap(px(12.))
            .child(wave())
            .child(
                v_flex()
                    .gap(px(4.))
                    .flex_1()
                    .child(text_line("What’s new", 22., fg).font_weight(FontWeight::BOLD))
                    .child(text_line(format!("From Mike’s {date} release"), 13., muted)),
            )
            .child(text_line(format!("{} of {n}", page + 1), 13., muted));

        let poster = match self.release_picture(&highlight.picture, cx) {
            Some(image) => img(ImageSource::Image(image))
                .size_full()
                .object_fit(ObjectFit::Contain)
                .into_any_element(),
            None => div()
                .size_full()
                .flex()
                .justify_center()
                .items_center()
                .child(wave())
                .into_any_element(),
        };
        let media = match highlight.video.as_deref() {
            Some(video) => self
                .updates_panel
                .tour
                .media
                .render(video, poster, window, cx),
            None => poster,
        };
        let green = style::tick_green(cx);
        let steps = h_flex().gap(px(5.)).children((0..n).map(|i| {
            tipped(
                div()
                    .id(("release-page", i))
                    .flex_1()
                    .py(px(5.))
                    .cursor_pointer()
                    .child(div().w_full().h(px(5.)).rounded_full().bg(if i <= page {
                        green
                    } else {
                        muted.opacity(0.38)
                    })),
                format!("Go to highlight {}", i + 1),
            )
            .on_click(
                cx.listener(move |app, _, window, cx| app.move_tour(Action::Go(i), window, cx)),
            )
        }));
        let footer = release_controls(page, next, link, thread, cx);
        let card = v_flex()
            .w_full()
            .max_w(px(580.))
            .my_auto()
            .p(px(20.))
            .gap(px(12.))
            .rounded(px(18.))
            .bg(bg)
            .border_1()
            .border_color(edge)
            .shadow_lg()
            .child(header)
            .child(
                div()
                    .relative()
                    .w_full()
                    .h(px(250.))
                    .flex_none()
                    .bg(hsla(0., 0., 0., 0.18))
                    .rounded(px(10.))
                    .overflow_hidden()
                    .child(media),
            )
            .child(steps)
            .child(text_line(highlight.title, 20., fg).font_weight(FontWeight::BOLD))
            .child(text_line(highlight.text, 14., fg).line_height(px(20.)))
            .child(footer);
        let layer = div()
            .id(("release-tour", page))
            .absolute()
            .inset_0()
            .occlude()
            .bg(hsla(0., 0., 0., 0.68))
            .overflow_y_scroll()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(v_flex().min_h_full().items_center().p(px(16.)).child(card))
            .track_focus(&focus)
            .key_context("ReleaseTour")
            .on_key_down(cx.listener(move |app, ev: &KeyDownEvent, window, cx| {
                let action = match ev.keystroke.key.as_str() {
                    "escape" => Action::Close,
                    "enter" => next,
                    "right" if !last => next,
                    "left" if page > 0 => Action::Go(page - 1),
                    _ => return,
                };
                cx.stop_propagation();
                app.move_tour(action, window, cx);
            }));
        // The window draws this after the shell and before media_view's
        // sweeper. Deferring it would retire the clip before it was placed.
        Some(layer.into_any_element())
    }
}

fn release_controls(
    page: usize,
    next: Action,
    link: String,
    thread: Option<String>,
    cx: &mut Context<Threadbear>,
) -> AnyElement {
    let last = matches!(next, Action::Close);
    let advance_tip = if last {
        "Finish the tour"
    } else {
        "Next highlight"
    };
    h_flex()
        .gap(px(12.))
        .flex_wrap()
        .child(text_button(
            "release-notes",
            "Full notes ↗",
            "Open the full release notes",
            13.,
            true,
            false,
            cx,
            move |_, _, cx| crate::files::open_web(&link, cx),
        ))
        .when_some(thread, |row, id| {
            row.child(text_button(
                "release-merge",
                "How it merged",
                "Open the thread that brought in this release",
                13.,
                true,
                false,
                cx,
                move |app, window, cx| {
                    app.move_tour(Action::Close, window, cx);
                    app.open_thread_link(&id, window, cx);
                },
            ))
        })
        .child(div().flex_1())
        .when(!last, |row| {
            row.child(text_button(
                "release-skip",
                "Skip",
                "Skip the rest of the tour",
                13.,
                true,
                false,
                cx,
                |app, window, cx| app.move_tour(Action::Close, window, cx),
            ))
        })
        .when(page > 0, |row| {
            row.child(push_button(
                "release-back",
                "Back",
                "Previous highlight",
                false,
                false,
                cx,
                move |app, window, cx| app.move_tour(Action::Go(page - 1), window, cx),
            ))
        })
        .child(
            crate::tour::prominent_button(
                "release-next",
                if last { "Done" } else { "Next →" },
                advance_tip,
                true,
                cx,
            )
            .h(px(36.))
            .rounded(px(8.))
            .test_support()
            .a11y_role(Role::Button)
            .aria_label(advance_tip)
            .on_click(cx.listener(move |app, _, window, cx| app.move_tour(next, window, cx))),
        )
        .into_any_element()
}
