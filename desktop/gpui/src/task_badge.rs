//! The Tasks button's badge and its right-click popover, where Mike ticks
//! what it counts and clicks a swatch to change a rule's tone. The rules and
//! counting are `threadbear_core::task_badge`; the pill is drawn by
//! `rails.rs` with the tone this gives it.

use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::icons;
use crate::style::{self, px};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::task_badge::{self, Rule, Rules, Summary, Tone};

/// A tone's colour: grey as the rail's other counts, amber and red as a
/// task row's due date today and overdue.
pub(crate) fn tone_color(tone: Tone, cx: &App) -> Hsla {
    match tone {
        Tone::Grey => style::secondary_text(cx),
        Tone::Amber => style::needs_you_text(cx),
        Tone::Red => style::failed_text(cx),
    }
}

impl Threadbear {
    pub(crate) fn task_badge_rules(&self) -> Rules {
        self.settings.saved.task_badge.clone().unwrap_or_default()
    }

    pub(crate) fn task_badge_summary(&self, rules: &Rules) -> Summary {
        let tasks = self.tasks.by_project.values().flatten();
        task_badge::summarize(
            tasks.map(|t| (t, self.task_status(t))),
            rules,
            threadbear_core::task_capture::today(),
        )
    }

    /// The Tasks button's count, tone and tip. A ready task's blue dot moves
    /// to the star's corner beside a count rather than hiding it.
    pub(crate) fn dress_tasks_button(&self, button: &mut crate::rails::RailButton) {
        let rules = self.task_badge_rules();
        let badge = self.task_badge_summary(&rules);
        let unread = self.has_unread_tasks();
        button.badge = Some(badge.total);
        button.tone = Some(badge.tone);
        button.dot = unread && badge.total == 0;
        button.star = unread && badge.total > 0;
        button.aria = Some("Tasks".to_owned());
        button.tip = match badge.breakdown(&rules) {
            _ if self.tasks.badge_popover.is_some() => String::new(),
            Some(counts) => format!("Tasks: {counts}. Right-click to choose what counts"),
            None => "Tasks. Right-click to choose what the badge counts".to_owned(),
        };
    }

    fn set_task_badge_rules(&mut self, rules: Rules, cx: &mut Context<Self>) {
        self.settings.saved.task_badge = Some(rules);
        self.save_settings_soon(cx);
        cx.notify();
    }

    /// The Tasks button with its right-click popover beside it.
    pub(crate) fn with_task_badge_popover(
        &mut self,
        button: AnyElement,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let popover = self
            .tasks
            .badge_popover
            .clone()
            .map(|focus| self.render_task_badge_popover(focus, cx));
        div()
            .id("rail-tasks-wrap")
            .relative()
            .flex_none()
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(|this, _: &MouseDownEvent, window, cx| {
                    // Its own menu, not the dock panel's under it.
                    cx.stop_propagation();
                    if this.tasks.badge_popover.take().is_none() {
                        let focus = cx.focus_handle();
                        window.focus(&focus, cx);
                        crate::web_panels::keyboard_to_app(window);
                        this.tasks.badge_popover = Some(focus);
                    }
                    cx.notify();
                }),
            )
            .child(button)
            .children(popover)
            .into_any_element()
    }

    fn render_task_badge_popover(&self, focus: FocusHandle, cx: &mut Context<Self>) -> AnyElement {
        let rules = self.task_badge_rules();
        let summary = self.task_badge_summary(&rules);
        let secondary = style::secondary_text(cx);
        let mut list = v_flex().gap(px(1.));
        for rule in Rule::ALL {
            list = list.child(self.render_badge_rule(rule, &rules, summary.count(rule), cx));
        }
        let show = tipped(
            h_flex()
                .id("task-badge-show")
                .px(px(8.))
                .py(px(5.))
                .rounded(px(6.))
                .text_size(px(12.))
                .text_color(style::control_accent(cx))
                .cursor_pointer()
                .hover(|s| s.bg(style::hover_fill(cx)))
                .child("Show these tasks"),
            "Show the tasks the badge counts",
        )
        .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
            this.tasks.badge_popover = None;
            this.tasks.page.filter = this.pressing_filter();
            this.show_activity_page(crate::shell::SidebarMode::Tasks, window, cx);
        }));
        let (bg, border) = (cx.theme().popover, cx.theme().border);
        let body = v_flex()
            .id("task-badge-popover")
            .occlude()
            .w(px(250.))
            .p(px(6.))
            .gap(px(4.))
            .rounded(px(10.))
            .bg(bg)
            .border_1()
            .border_color(border)
            .shadow_lg()
            .track_focus(&focus)
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                if ev.keystroke.key == "escape" {
                    this.tasks.badge_popover = None;
                    cx.notify();
                }
            }))
            .on_mouse_down_out(cx.listener(|this, _: &MouseDownEvent, _, cx| {
                this.tasks.badge_popover = None;
                cx.notify();
            }))
            .child(
                div()
                    .px(px(8.))
                    .pt(px(4.))
                    .text_size(px(11.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(secondary)
                    .child("Badge counts"),
            )
            .child(list)
            .child(div().h(px(1.)).mx(px(8.)).bg(style::hairline(cx)))
            .child(show)
            .child(self.left_bar_popover_foot(threadbear_core::left_bar::Button::Tasks, cx));
        // Beside the button, its top level with the button's, kept in the
        // window.
        div()
            .absolute()
            .left_full()
            .ml(px(8.))
            .top_0()
            .child(
                deferred(
                    anchored()
                        .anchor(Anchor::TopLeft)
                        .snap_to_window_with_margin(px(8.))
                        .child(body),
                )
                .with_priority(2),
            )
            .into_any_element()
    }

    /// One rule: a tick, its name and count, and its tone's swatch, which a
    /// click moves on to the next tone (ticking the rule if it wasn't).
    fn render_badge_rule(
        &self,
        rule: Rule,
        rules: &Rules,
        count: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let on = rules.on(rule);
        let tone = rules.tone(rule);
        let secondary = style::secondary_text(cx);
        let swatch_color = tone_color(tone, cx);
        let swatch = tipped(
            div()
                .id(SharedString::from(format!("task-badge-tone-{rule:?}")))
                .size(px(18.))
                .flex()
                .items_center()
                .justify_center()
                .rounded_full()
                .cursor_pointer()
                .hover(|s| s.bg(style::hover_fill(cx))),
            format!(
                "{} in {}. Click for {}",
                rule.label(),
                tone.label().to_lowercase(),
                tone.next().label().to_lowercase()
            ),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            cx.stop_propagation();
            let mut rules = this.task_badge_rules();
            rules.cycle_tone(rule);
            this.set_task_badge_rules(rules, cx);
        }))
        .child(
            div()
                .size(px(10.))
                .rounded_full()
                .bg(swatch_color)
                .when(!on, |s| s.opacity(0.35)),
        );
        let tick = div().w(px(14.)).flex_none().when(on, |s| {
            s.child(
                icons::symbol("checkmark")
                    .with_size(px(12.))
                    .text_color(style::control_accent(cx)),
            )
        });
        tipped(
            h_flex()
                .id(SharedString::from(format!("task-badge-rule-{rule:?}")))
                .gap(px(6.))
                .px(px(8.))
                .py(px(3.))
                .rounded(px(6.))
                .text_size(px(12.))
                .cursor_pointer()
                .hover(|s| s.bg(style::hover_fill(cx)))
                .child(tick)
                .child(div().flex_1().min_w_0().truncate().child(rule.label()))
                .child(
                    div()
                        .text_size(px(11.))
                        .text_color(secondary)
                        .child(count.to_string()),
                )
                .child(swatch),
            if on {
                format!("Stop counting {} tasks", rule.label().to_lowercase())
            } else {
                format!("Count {} tasks in the badge", rule.label().to_lowercase())
            },
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            let mut rules = this.task_badge_rules();
            rules.toggle(rule);
            this.set_task_badge_rules(rules, cx);
        }))
        .into_any_element()
    }
}
