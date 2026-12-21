// A running council's stage bar, just above the message box (Mike picked it
// on 20 Dec 2026 over a live group chat of the models and over a note per
// stage): four dots on a line with the stage it's at lit, a short line per
// model, the minutes so far, and Finish now and Stop, which send
// `/council finish` and `/council stop` as typing them would. Drawn from the
// thread summary's `council` (threadbear_core::council_bar), never from the
// thread being busy: a council's thread is parked idle while it runs.
use crate::composer::Composer;
use crate::style::{self, px};
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};
use threadbear_core::council_bar::{
    CouncilPress, CouncilProgress, StageMark, FINISH_TIP, STAGES, STOP_TIP,
};

// A press the runner hasn't shown yet: past this, a send that never went
// (the box says why) gives the buttons back.
const PRESS_HOLDS: Duration = Duration::from_secs(20);
// The minutes tick by themselves: the bar redraws this often while it shows.
const TICK: Duration = Duration::from_secs(20);

thread_local! {
    /// Each thread's press, with the council it was for, by thread id.
    static PRESSED: RefCell<HashMap<String, (CouncilPress, String, Instant)>> = RefCell::new(HashMap::new());
    /// The composers with a tick on its way.
    static TICKING: RefCell<HashSet<EntityId>> = RefCell::new(HashSet::new());
}

/// The thread's press still standing, dropping one that took or ran out.
fn standing(thread: &str, bar: &CouncilProgress) -> Option<CouncilPress> {
    PRESSED.with_borrow_mut(|map| {
        let (press, started, at) = map.get(thread)?.clone();
        if started != bar.started_at || bar.press_taken(press) || at.elapsed() > PRESS_HOLDS {
            map.remove(thread);
            return None;
        }
        Some(press)
    })
}

impl Composer {
    /// The bar's words for the automation dump (`composer.councilBar`): its
    /// stage labels, the one it's at, each model's line, the minutes or the
    /// press it waits on, and its buttons. Null with no council running.
    #[cfg(feature = "automation")]
    pub(crate) fn council_bar_dump(&self, cx: &App) -> serde_json::Value {
        let Some(bar) = self.pane().and_then(|p| p.read(cx).summary.council.clone()) else {
            return serde_json::Value::Null;
        };
        let pressed = self.thread_id.as_deref().and_then(|t| standing(t, &bar));
        let marks = bar.marks();
        let mut buttons = Vec::new();
        if bar.finish_button(pressed).is_some() {
            buttons.push("Finish now");
        }
        buttons.push("Stop");
        serde_json::json!({
            "stages": (0..STAGES.len()).map(|i| bar.label(i)).collect::<Vec<_>>(),
            "now": marks.iter().position(|m| *m == StageMark::Now).map(|i| bar.label(i)),
            "models": bar.models.iter().map(|m| m.status.clone()).collect::<Vec<_>>(),
            "when": bar.pending_words(pressed).map(str::to_owned).unwrap_or_else(|| bar.so_far(crate::now_ms())),
            "buttons": buttons,
        })
    }

    pub(crate) fn render_council_bar(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let thread = self.thread_id.clone()?;
        let pane = self.pane()?;
        let Some(bar) = pane.read(cx).summary.council.clone() else {
            PRESSED.with_borrow_mut(|map| map.remove(&thread));
            return None;
        };
        self.tick_council_bar(cx);
        let pressed = standing(&thread, &bar);
        let marks = bar.marks();
        let (green, amber, red) = (
            style::tick_green(cx),
            style::status_warning(cx),
            style::status_failed(cx),
        );
        let (label, secondary, tertiary, hairline) = (
            style::label_text(cx),
            style::secondary_text(cx),
            style::tertiary_label(cx),
            style::hairline(cx),
        );

        let mut steps = h_flex().w_full().items_center();
        for (i, mark) in marks.iter().enumerate() {
            if i > 0 {
                let lit = *mark != StageMark::Ahead;
                steps = steps.child(
                    div()
                        .flex_1()
                        .min_w(px(6.))
                        .h(px(2.))
                        .mx(px(6.))
                        .bg(if lit { green } else { hairline }),
                );
            }
            let (fill, edge, text) = match mark {
                StageMark::Done => (Some(green), green, secondary),
                StageMark::Now => (Some(amber), amber, label),
                StageMark::Ahead => (None, tertiary, tertiary),
            };
            let dot = div()
                .flex_none()
                .size(px(10.))
                .rounded_full()
                .border_2()
                .border_color(edge)
                .when_some(fill, |d, f| d.bg(f));
            steps = steps.child(
                // A narrow window shortens the labels rather than run off the edge.
                h_flex()
                    .min_w_0()
                    .gap(px(6.))
                    .items_center()
                    .text_color(text)
                    .when(*mark == StageMark::Now, |s| {
                        s.font_weight(FontWeight::SEMIBOLD)
                    })
                    .child(dot)
                    .child(div().min_w_0().truncate().child(bar.label(i))),
            );
        }

        // The model lines wrap onto more lines, never under the buttons.
        let models = h_flex()
            .w_full()
            .flex_wrap()
            .gap_x(px(14.))
            .gap_y(px(4.))
            .children(bar.models.iter().map(|m| {
                let color = if m.active {
                    amber
                } else if m.out {
                    red
                } else {
                    green
                };
                h_flex()
                    .flex_none()
                    .gap(px(6.))
                    .items_center()
                    .child(div().flex_none().size(px(8.)).rounded_full().bg(color))
                    .child(div().text_color(secondary).child(m.status.clone()))
            }));

        let when = bar
            .pending_words(pressed)
            .map(str::to_owned)
            .unwrap_or_else(|| bar.so_far(crate::now_ms()));
        let finish = bar.finish_button(pressed).map(|live| {
            self.council_button(
                "council-finish",
                "Finish now",
                FINISH_TIP,
                CouncilPress::Finish,
                live,
                &thread,
                &bar,
                cx,
            )
        });
        let stop = self.council_button(
            "council-stop",
            "Stop",
            STOP_TIP,
            CouncilPress::Stop,
            pressed.is_none(),
            &thread,
            &bar,
            cx,
        );

        Some(
            v_flex()
                .id("council-bar")
                .flex_none()
                .w_full()
                .mb(px(8.))
                .p(px(12.))
                .gap(px(10.))
                .rounded(px(12.))
                .bg(style::card_background(cx))
                .border_1()
                .border_color(hairline)
                .text_size(px(style::size::LABEL))
                .test_support()
                .role(Role::Group)
                .aria_label("Council progress")
                .child(steps)
                .child(models)
                // The minutes on the left and the buttons on the right, a row of their own.
                .child(
                    h_flex()
                        .w_full()
                        .gap(px(8.))
                        .items_center()
                        .child(div().flex_1().min_w_0().text_color(tertiary).child(when))
                        .children(finish)
                        .child(stop),
                )
                .into_any_element(),
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "one button's look, words and what it sends"
    )]
    fn council_button(
        &self,
        id: &'static str,
        title: &'static str,
        tip: &'static str,
        press: CouncilPress,
        live: bool,
        thread: &str,
        bar: &CouncilProgress,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let thread = thread.to_owned();
        let started = bar.started_at.clone();
        div()
            .id(id)
            .flex_none()
            .px(px(10.))
            .py(px(4.))
            .rounded(px(6.))
            .bg(style::primary_opacity(cx, 0.1))
            .test_support()
            .role(Role::Button)
            .aria_label(tip)
            .tip(tip)
            .child(title)
            .when(!live, |s| s.opacity(0.5))
            .when(live, |s| {
                s.cursor_pointer()
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        cx.stop_propagation();
                        PRESSED.with_borrow_mut(|map| {
                            map.insert(thread.clone(), (press, started.clone(), Instant::now()))
                        });
                        if let Some(pane) = this.pane() {
                            pane.update(cx, |pane, cx| {
                                pane.send(press.command().to_owned(), None, cx)
                            });
                        }
                        cx.notify();
                    }))
            })
            .into_any_element()
    }

    /// Redraws the bar in a while, for its minutes and a press running out.
    fn tick_council_bar(&self, cx: &mut Context<Self>) {
        let me = cx.entity_id();
        if !TICKING.with_borrow_mut(|set| set.insert(me)) {
            return;
        }
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(TICK).await;
            TICKING.with_borrow_mut(|set| set.remove(&me));
            this.update(cx, |_, cx| cx.notify()).ok();
        })
        .detach();
    }
}
