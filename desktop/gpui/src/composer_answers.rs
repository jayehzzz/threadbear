// The picks when the open card (asks or Done follow-ups) is scrolled out of
// view: while the card sits below the viewport behind the sticky jump bar, the
// answers or follow-ups picked on it would go with the next message with no
// sign of them, so each shows as a chip over the box with × to take it back.
use crate::composer::Composer;
use crate::style::{self, size};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, Icon, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use crate::tips::Tip as _;
use threadbear_core::composer::{picked_answer_label, OWN_ANSWER};

/// What the × on an answer chip says, and is called.
const TAKE_BACK: &str = "Take this answer back";
/// What the × on a follow-up chip says, and is called.
const REMOVE_FOLLOW_UP: &str = "Remove this follow-up";
/// What the × on a "what does this mean" chip says, and is called.
const REMOVE_EXPLAIN: &str = "Don't ask about this follow-up";

enum PickChip {
    Ask {
        index: usize,
        label: String,
        pick: i64,
        action: String,
        numbered: bool,
    },
    FollowUp {
        index: usize,
        label: String,
    },
    Explain {
        index: usize,
        label: String,
    },
}

impl Composer {
    /// Each picked answer or follow-up as a chip over the box; None when the
    /// card is visible in the transcript (its controls show the picks), or a
    /// message is being edited.
    fn pick_chips(&self, cx: &App) -> Option<Vec<PickChip>> {
        if self.editing.is_some() || !self.card.offscreen {
            return None;
        }
        let card = self.open_card(cx)?;
        if card.is_done() {
            if self.card.next_picks.is_empty() && self.card.explain.is_empty() {
                return None;
            }
            let mut chips = Vec::new();
            for &i in &self.card.next_picks {
                if let Ok(index) = usize::try_from(i) {
                    if let Some(label) = card.next.get(index) {
                        chips.push(PickChip::FollowUp {
                            index,
                            label: threadbear_core::chips::link_words(label),
                        });
                    }
                }
            }
            for &i in &self.card.explain {
                if let Ok(index) = usize::try_from(i) {
                    if let Some(label) = card.next.get(index) {
                        chips.push(PickChip::Explain {
                            index,
                            label: threadbear_core::chips::link_words(label),
                        });
                    }
                }
            }
            return (!chips.is_empty()).then_some(chips);
        }
        if self.card.picks.is_empty() {
            return None;
        }
        let numbered = card.asks.len() > 1;
        let chips: Vec<PickChip> = self
            .card
            .picks
            .iter()
            .filter_map(|(&ask, &pick)| {
                let index = usize::try_from(ask).ok()?;
                if !card.can_answer(index) {
                    return None;
                }
                let the_ask = card.asks.get(index)?;
                let label = picked_answer_label(the_ask, pick, self.card.notes.get(&ask))?;
                Some(PickChip::Ask {
                    index,
                    label,
                    pick,
                    action: threadbear_core::sidebar::preview_plain(the_ask.preview_words()),
                    numbered,
                })
            })
            .collect();
        (!chips.is_empty()).then_some(chips)
    }

    /// The chips' row over the box, scrolling sideways when they don't fit.
    pub(crate) fn render_answer_chips(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let chips = self.pick_chips(cx)?;
        let accent = style::accent(cx);
        let secondary = style::secondary_label(cx);
        let mut row = h_flex()
            .id("answer-chips")
            .w_full()
            .gap(px(6.))
            .overflow_x_scroll();
        for chip in chips {
            let item = match chip {
                PickChip::Ask {
                    index,
                    label,
                    pick,
                    action,
                    numbered,
                } => {
                    let take_back = cx.listener(move |this, _: &ClickEvent, window, cx| {
                        this.pick_answer(index, pick, window, cx)
                    });
                    h_flex()
                        .id(("answer-chip", index))
                        .flex_none()
                        .gap(px(6.))
                        .px(px(9.))
                        .py(px(4.))
                        .rounded_full()
                        .bg(accent.opacity(0.14))
                        .border(gpui_kit::px(0.5))
                        .border_color(accent.opacity(0.45))
                        .text_size(px(size::CHIP))
                        .line_height(px(style::natural_line(size::CHIP)))
                        .tip(action)
                        .when(numbered, |s| {
                            s.child(div().text_color(secondary).child((index + 1).to_string()))
                        })
                        .when(pick == OWN_ANSWER, |s| {
                            s.child(
                                crate::icons::symbol("pencil")
                                    .with_size(px(10.))
                                    .text_color(secondary),
                            )
                        })
                        .child(
                            div()
                                .max_w(px(260.))
                                .truncate()
                                .text_color(style::label_text(cx))
                                .child(label),
                        )
                        .child(
                            div()
                                .id(("answer-chip-remove", index))
                                .test_support()
                                .role(Role::Button)
                                .aria_label(TAKE_BACK)
                                .cursor_pointer()
                                .child(
                                    Icon::from(gpui_kit::assets::IconName::X)
                                        .with_size(px(10.))
                                        .text_color(secondary),
                                )
                                .tip(TAKE_BACK)
                                .on_click(take_back),
                        )
                }
                PickChip::FollowUp { index, label } => {
                    let remove = cx.listener(move |this, _: &ClickEvent, window, cx| {
                        this.toggle_follow_up(index, window, cx)
                    });
                    h_flex()
                        .id(("follow-up-chip", index))
                        .flex_none()
                        .items_center()
                        .gap(px(5.))
                        .px(px(9.))
                        .py(px(4.))
                        .rounded_full()
                        .bg(accent.opacity(0.14))
                        .border(gpui_kit::px(0.5))
                        .border_color(accent.opacity(0.45))
                        .text_size(px(size::CHIP))
                        .line_height(px(style::natural_line(size::CHIP)))
                        .tip(label.clone())
                        .child(
                            crate::icons::tall_checkmark()
                                .with_size(px(11.))
                                .text_color(accent),
                        )
                        .child(
                            div()
                                .max_w(px(260.))
                                .truncate()
                                .text_color(style::label_text(cx))
                                .child(label),
                        )
                        .child(
                            div()
                                .id(("follow-up-chip-remove", index))
                                .test_support()
                                .role(Role::Button)
                                .aria_label(REMOVE_FOLLOW_UP)
                                .cursor_pointer()
                                .child(
                                    Icon::from(gpui_kit::assets::IconName::X)
                                        .with_size(px(10.))
                                        .text_color(secondary),
                                )
                                .tip(REMOVE_FOLLOW_UP)
                                .on_click(remove),
                        )
                }
                PickChip::Explain { index, label } => {
                    let remove = cx.listener(move |this, _: &ClickEvent, window, cx| {
                        this.toggle_explain(index, window, cx)
                    });
                    h_flex()
                        .id(("explain-chip", index))
                        .flex_none()
                        .items_center()
                        .gap(px(5.))
                        .px(px(9.))
                        .py(px(4.))
                        .rounded_full()
                        .bg(accent.opacity(0.14))
                        .border(gpui_kit::px(0.5))
                        .border_color(accent.opacity(0.45))
                        .text_size(px(size::CHIP))
                        .line_height(px(style::natural_line(size::CHIP)))
                        .tip(format!("Ask what this means: {label}"))
                        .child(
                            Icon::from(gpui_kit::assets::IconName::CircleQuestionMark)
                                .with_size(px(11.))
                                .text_color(accent),
                        )
                        .child(
                            div()
                                .max_w(px(260.))
                                .truncate()
                                .text_color(style::label_text(cx))
                                .child(label),
                        )
                        .child(
                            div()
                                .id(("explain-chip-remove", index))
                                .test_support()
                                .role(Role::Button)
                                .aria_label(REMOVE_EXPLAIN)
                                .cursor_pointer()
                                .child(
                                    Icon::from(gpui_kit::assets::IconName::X)
                                        .with_size(px(10.))
                                        .text_color(secondary),
                                )
                                .tip(REMOVE_EXPLAIN)
                                .on_click(remove),
                        )
                }
            };
            row = row.child(item);
        }
        Some(row.into_any_element())
    }

    /// The chips as the dump's `composer.answers` (both apps): "1: done",
    /// "2: Just the internal testers", or "✓ <follow-up>" / "? <follow-up>".
    #[cfg(feature = "automation")]
    pub(crate) fn answer_chip_lines(&self, cx: &App) -> Option<Vec<String>> {
        let chips = self.pick_chips(cx)?;
        Some(
            chips
                .into_iter()
                .map(|chip| match chip {
                    PickChip::Ask { index, label, .. } => format!("{}: {label}", index + 1),
                    PickChip::FollowUp { label, .. } => format!("✓ {label}"),
                    PickChip::Explain { label, .. } => format!("? {label}"),
                })
                .collect(),
        )
    }
}

/// How many beeps a scripted run has heard (the automation's `beeps`).
#[cfg(feature = "automation")]
static BEEPS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(feature = "automation")]
pub(crate) fn beeps() -> usize {
    BEEPS.load(std::sync::atomic::Ordering::Relaxed)
}

/// The system's beep when Return can't go on: the ask still open is the
/// one in front already (TranscriptController.showUnanswered's NSSound.beep).
/// On the Mac the alert sound Mike chose; Windows and Linux have none here
/// yet, and stay quiet.
pub(crate) fn beep() {
    #[cfg(feature = "automation")]
    BEEPS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    #[cfg(target_os = "macos")]
    {
        // AppKit's own, which GPUI links: no feature of objc2-app-kit's
        // needed for one function.
        extern "C" {
            fn NSBeep();
        }
        // SAFETY: NSBeep takes nothing and is called on the main thread,
        // where the app's events are handled.
        unsafe { NSBeep() }
    }
}
