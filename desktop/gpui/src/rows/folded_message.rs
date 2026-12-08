// A message from a schedule or another thread's agent, folded to one line:
// the clock and the schedule's name, or the sending thread's chip, then the
// gist (what a check found, or the first sentence) and a chevron. A click
// opens the whole card (rows.rs `message_card`), whose top line folds it
// again. Mike asked on 3 Dec 2026, as email doorbell checks and threads
// briefing each other each ran a card tall; he picked this over showing only
// a check's output and over folding whole quiet turns. `UserMessage::folds`
// says which messages fold; the one a thread opens with doesn't.
use super::metrics::{TITLE_INDENT, WORK_HEIGHT};
use super::parts::icon;
use super::row_wrap;
use crate::style::{self, size};
use crate::thread::ThreadPane;
use gpui_kit::component::h_flex;
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use crate::tips::Tip as _;
use threadbear_core::reducer::{Row, UserMessage};

impl ThreadPane {
    /// The message folds here: a schedule's or another thread's, and not the
    /// one the thread opened with.
    pub(super) fn message_folds(&self, row: &Row, message: &UserMessage) -> bool {
        message.folds() && self.feed.model().opening_message() != Some(row.id.as_str())
    }

    pub(super) fn folded_message_row(
        &mut self,
        ix: usize,
        row: &Row,
        message: &UserMessage,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (faint_icon, quiet, secondary) = (
            style::faint_icon(cx),
            style::quiet_text(cx),
            style::secondary_label(cx),
        );
        let hover = style::hover_fill(cx);
        let (symbol, sender) = match (message.scheduled_header(), message.agent_header()) {
            (Some(h), _) => {
                let name = if h.title.is_empty() {
                    "Untitled".to_owned()
                } else {
                    h.title
                };
                (
                    "clock",
                    div()
                        .flex_none()
                        .max_w(relative(0.4))
                        .truncate()
                        .text_color(quiet)
                        .child(name)
                        .into_any_element(),
                )
            }
            (None, Some(h)) => (
                "arrow.turn.down.right",
                div()
                    .flex_none()
                    .max_w(relative(0.4))
                    .flex()
                    .child(self.sender_chip(&format!("agent-{ix}"), &h, 16., cx))
                    .into_any_element(),
            ),
            (None, None) => ("clock", div().into_any_element()),
        };
        let gist = message.gist();
        let line = h_flex()
            .id(("folded-message", ix))
            .role(Role::Button)
            .aria_label("Show the whole message")
            .h(px(WORK_HEIGHT - 4.))
            .my(px(2.))
            .ml(px(-6.))
            .pl(px(6.))
            .pr(px(6.))
            .max_w_full()
            .rounded(px(6.))
            .items_center()
            .text_size(px(size::WORK))
            .line_height(px(size::WORK_LINE))
            .cursor_pointer()
            .hover(move |s| s.bg(hover))
            .child(
                div()
                    .flex_none()
                    .w(px(TITLE_INDENT))
                    .h_full()
                    .flex()
                    .items_center()
                    .child(
                        crate::icons::symbol(symbol)
                            .size(px(13.))
                            .text_color(faint_icon),
                    ),
            )
            .child(sender)
            .when(!gist.is_empty(), |l| {
                l.child(
                    div()
                        .min_w_0()
                        .ml(px(6.))
                        .truncate()
                        .text_color(secondary)
                        .child(gist),
                )
            })
            .child(
                div()
                    .flex_none()
                    .ml(px(3.))
                    .child(icon("chevron.right", 11., faint_icon)),
            )
            .on_click(self.toggle_listener(row, cx))
            .tip("Show the whole message");
        row_wrap(row, line)
    }
}
