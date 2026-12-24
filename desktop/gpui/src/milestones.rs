// The Swift milestone toast's behavior and capsule, with Mike's chosen paw.
// It stays still, as he picked in the motion review.
use crate::a11y::A11yRole as _;
use crate::app::Threadbear;
use crate::style::{self, px};
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::time::{Duration, Instant};
use threadbear_core::milestones::{self as rules, Decision};

#[derive(Default)]
pub(crate) struct Milestones {
    pub(crate) note: Option<usize>,
    pub(crate) active: bool,
    enabled: bool,
    pending: bool,
    last_count: Option<usize>,
    #[cfg(feature = "automation")]
    pub(crate) count: Option<usize>,
}

impl Milestones {
    /// Whether milestones show by themselves: the installed app on real data.
    pub(crate) fn is_enabled(&self) -> bool {
        self.enabled
    }

    pub(crate) fn new(active: bool) -> Self {
        Self {
            active,
            enabled: crate::installed::launch().installed && crate::installed::on_real_data(),
            ..Default::default()
        }
    }
}

impl Threadbear {
    pub(crate) fn consider_milestone(&mut self, cx: &mut Context<Self>) {
        self.tell_quilt_count(cx);
        #[cfg(feature = "automation")]
        let scripted = self.milestone.count.is_some();
        #[cfg(not(feature = "automation"))]
        let scripted = false;
        if !scripted && !self.milestone.enabled {
            return;
        }
        if !self.sidebar.loaded
            || !self.remote.heard
            || self.milestone.pending
            || self.milestone.note.is_some()
            // Whether the quilt celebrates it instead isn't known yet.
            || !self.quilt.loaded
        {
            return;
        }
        if self.milestone.last_count == Some(self.threads.len()) {
            return;
        }
        self.milestone.last_count = Some(self.threads.len());
        match rules::decide(
            self.milestone_count(),
            self.settings.saved.thread_milestone_shown,
        ) {
            Decision::Nothing => {}
            Decision::Remember(tier) => {
                self.settings.saved.thread_milestone_shown = Some(tier);
                self.settings.save();
            }
            // The quilt sews a square on for this one (quilt.rs).
            Decision::Show(tier)
                if self.quilt_on() && threadbear_core::quilt::has_square_for(tier) =>
            {
                self.settings.saved.thread_milestone_shown = Some(tier);
                self.settings.save();
            }
            Decision::Show(_) => {
                self.milestone.pending = true;
                cx.spawn(async move |this, cx| {
                    cx.background_executor()
                        .timer(Duration::from_millis(400))
                        .await;
                    let mut visible = None::<Instant>;
                    loop {
                        let keep = this
                            .update(cx, |this, cx| {
                                let idle = this.milestone_idle_seconds();
                                let here = this.milestone.active && idle < 60.;
                                if let Some(since) = visible {
                                    if this.milestone.note.is_none() {
                                        this.milestone.pending = false;
                                        return false;
                                    }
                                    if since.elapsed() >= Duration::from_secs(5)
                                        && here
                                        && idle <= 5.
                                        && !this.toast_hovered
                                    {
                                        this.milestone.note = None;
                                        this.milestone.pending = false;
                                        cx.notify();
                                        return false;
                                    }
                                    return true;
                                }
                                if !here
                                    || this.archived_note.is_some()
                                    || this.inbox_end_note.is_some()
                                    || this.import_note.is_some()
                                    || this.quilt.note.is_some()
                                    || this.quilt.is_open()
                                {
                                    return true;
                                }
                                let Decision::Show(tier) = rules::decide(
                                    this.milestone_count(),
                                    this.settings.saved.thread_milestone_shown,
                                ) else {
                                    this.milestone.pending = false;
                                    return false;
                                };
                                this.settings.saved.thread_milestone_shown = Some(tier);
                                this.settings.save();
                                this.milestone.note = Some(tier);
                                // A rare win: confetti from the note's paw (confetti.rs).
                                this.throw_confetti(
                                    "milestone",
                                    threadbear_core::confetti::MILESTONE_BURST,
                                    cx,
                                );
                                visible = Some(Instant::now());
                                cx.notify();
                                true
                            })
                            .unwrap_or(false);
                        if !keep {
                            break;
                        }
                        cx.background_executor()
                            .timer(Duration::from_millis(300))
                            .await;
                    }
                })
                .detach();
            }
        }
    }

    pub(crate) fn milestone_count(&self) -> usize {
        #[cfg(feature = "automation")]
        if let Some(count) = self.milestone.count {
            return count;
        }
        self.threads
            .values()
            .map(|t| &**t)
            .filter(|t| t.sample != Some(true))
            .count()
    }

    pub(crate) fn milestone_idle_seconds(&self) -> f64 {
        #[cfg(feature = "automation")]
        if self.milestone.count.is_some() || self.quilt.is_scripted() {
            return 0.;
        }
        crate::app_update::idle_seconds()
    }

    pub(crate) fn render_milestone_toast(&self, tier: usize, cx: &mut Context<Self>) -> AnyElement {
        self.toast_capsule("milestone-toast", cx)
            .gap(px(7.))
            .test_support()
            .role(Role::Button)
            .aria_label("Dismiss milestone")
            .tip("Dismiss milestone")
            .cursor_pointer()
            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                this.milestone.note = None;
                this.toast_hovered = false;
                cx.notify();
            }))
            .child(milestone_mark(cx))
            .child(
                div()
                    .id("milestone-title")
                    .test_support()
                    .a11y_role(Role::GenericContainer)
                    .aria_label(rules::title(tier))
                    .child(rules::title(tier)),
            )
            .child(
                div()
                    .text_color(style::secondary_text(cx))
                    .child(rules::line(tier)),
            )
            .into_any_element()
    }
}

/// The static 17pt mark, kept separate from the capsule's content.
pub(crate) fn milestone_mark(cx: &App) -> AnyElement {
    let ink = style::secondary_text(cx);
    // Paint the small mark directly, so the toast doesn't wait for an SVG
    // asset to load in a covered window.
    let dot = |x, y, w, h| {
        div()
            .absolute()
            .left(px(x))
            .top(px(y))
            .w(px(w))
            .h(px(h))
            .rounded_full()
            .bg(ink)
    };
    div()
        .relative()
        .flex_none()
        .size(px(17.))
        .child(dot(0., 4., 4., 5.))
        .child(dot(4., 0., 4., 5.))
        .child(dot(9., 0., 4., 5.))
        .child(dot(13., 4., 4., 5.))
        .child(dot(3., 8., 11., 8.))
        // Where the milestone's confetti pops from (confetti.rs).
        .child(crate::confetti::anchor("milestone"))
        .into_any_element()
}

#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &serde_json::Value,
    cx: &mut App,
) -> serde_json::Value {
    app.update(cx, |this, cx| {
        this.milestone.count = cmd["count"].as_u64().map(|n| n as usize);
        this.milestone.active = cmd["active"].as_bool().unwrap_or(true);
        this.milestone.last_count = None;
        if let Some(shown) = cmd["shown"].as_u64() {
            this.settings.saved.thread_milestone_shown = Some(shown as usize);
        }
        this.consider_milestone(cx);
    });
    serde_json::json!("ok milestone")
}
