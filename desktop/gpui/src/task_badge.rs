//! The Tasks button's badges: up to three saved views (red, amber, blue)
//! each give it a count of the open tasks they show, stacked down the
//! icon's corner (`rails.rs` draws them). Right-click the button, or a view
//! in the Tasks left bar, to choose which view holds which colour. The
//! views and the counting are `threadbear_core::task_views`.

use crate::app::Threadbear;
use crate::sidebar::MenuRow;
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::task_views::{self as views, BadgeColor, BadgeCount, Clock};

impl Threadbear {
    /// Every colour a view holds, with its count (0 too), in the rail's
    /// order.
    pub(crate) fn task_badges(&self) -> Vec<BadgeCount> {
        let tasks = self.tasks.by_project.values().flatten();
        views::count_badges(
            self.list_task_views(),
            tasks.map(|t| (t, self.task_standing(t))),
            &Clock::local(crate::now_ms()),
        )
    }

    /// Whether any badge has something to count.
    pub(crate) fn tasks_badge_showing(&self) -> bool {
        self.task_badges().iter().any(|b| b.count > 0)
    }

    /// The Tasks button's counts and tip. A ready task's blue dot becomes
    /// the star beside a count rather than hiding under one.
    pub(crate) fn dress_tasks_button(&self, button: &mut crate::rails::RailButton) {
        let badges = self.task_badges();
        let shown: Vec<(BadgeColor, usize)> = badges
            .iter()
            .filter(|b| b.count > 0)
            .map(|b| (b.color, b.count))
            .collect();
        let unread = self.has_unread_tasks();
        button.dot = unread && shown.is_empty();
        button.star = unread && !shown.is_empty();
        button.stack = shown;
        button.aria = Some("Tasks".to_owned());
        button.tip = match views::badges_tip(&badges) {
            Some(counts) => format!("Tasks: {counts}. Right-click to change the badges"),
            None => "Tasks. Right-click to choose views for its badges".to_owned(),
        };
    }

    /// The Tasks button with its right-click menu: a colour each, a
    /// submenu of the views to give it, then the left bar's own lines.
    pub(crate) fn with_tasks_menu(
        &mut self,
        button: AnyElement,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        div()
            .id("rail-tasks-wrap")
            .flex_none()
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(|this, e: &MouseDownEvent, window, cx| {
                    // Its own menu, not the dock panel's under it.
                    cx.stop_propagation();
                    this.left_bar.menu_at = Some(e.position);
                    let mut rows = this.tasks_button_badge_rows(cx);
                    rows.push(MenuRow::separator());
                    rows.extend(this.left_bar_menu_rows(threadbear_core::left_bar::Button::Tasks));
                    this.open_menu(None, rows, e.position, false, window, cx);
                }),
            )
            .child(button)
            .into_any_element()
    }
}
