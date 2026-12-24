// Holding ⌘ shows each button's key beside it, as the Swift app's
// ShortcutHints does (from Tandem), so the keys can be learned at a glance
// rather than printed on the buttons all the time. The keys show the moment
// ⌘ goes down on its own and go the moment it's let go or used: a shortcut,
// a ⌘-click or a ⌘-scroll hides them, and they don't come back until ⌘ is
// pressed again. Control plays ⌘'s part off the Mac, as in the shortcuts.
use crate::app::Threadbear;
use crate::style::{self, px};
use gpui_kit::base::TestTextExt as _;
use gpui_kit::component::{h_flex, ActiveTheme as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::cell::Cell;

/// The amber highlight used for ⌘-hold key badges and lit keycaps.
pub(crate) fn amber() -> Rgba {
    rgb(0xFFB224)
}

/// High-contrast dark ink drawn on top of [`amber`].
pub(crate) fn on_amber() -> Rgba {
    rgb(0x0C0D0F)
}

thread_local! {
    /// The keys are on show.
    static SHOWING: Cell<bool> = const { Cell::new(false) };
    /// ⌘ was used for something since it went down.
    static SPENT: Cell<bool> = const { Cell::new(false) };
}

pub(crate) fn showing() -> bool {
    SHOWING.with(Cell::get)
}

/// Where a key goes against its button (`ShortcutHintPlacement`).
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Placement {
    /// Just right of it, over whatever's there (the activity bar's icons).
    After,
    /// Just left of it (New thread at the sidebar's edge, Done Archive, composer Stop, right rail).
    Before,
    /// Centred above it (hovered row Archive, composer +).
    Above,
    /// Centred below it (sidebar search).
    Below,
    /// Centred below a control in the topmost dialog.
    BelowInDialog(usize),
    /// Below it, aligned to its right edge (Header Back, so Back and Forward don't collide).
    BelowRightAligned,
    /// Below it, aligned to its left edge (Header Forward).
    BelowLeftAligned,
    /// Inside its right edge, vertically centred (composer message box, sidebar headings).
    InsideRight,
}

/// The modifier the shortcuts use here.
fn command_held(modifiers: &Modifiers) -> bool {
    if cfg!(target_os = "macos") {
        modifiers.platform
    } else {
        modifiers.control
    }
}

/// ⌘ on its own, with nothing else held.
fn command_alone(modifiers: &Modifiers) -> bool {
    let mac = cfg!(target_os = "macos");
    command_held(modifiers)
        && !modifiers.shift
        && !modifiers.alt
        && !modifiers.function
        && if mac {
            !modifiers.control
        } else {
            !modifiers.platform
        }
}

/// Watches every key the app takes, before it's acted on: a shortcut is
/// handled by its action and never reaches the window's key listeners, and
/// a key with ⌘ held is ⌘ used for something.
pub(crate) fn install(app: WeakEntity<Threadbear>, cx: &mut App) {
    cx.intercept_keystrokes(move |event, _, cx| {
        let modifiers = event.keystroke.modifiers;
        app.update(cx, |this, cx| this.hints_used(&modifiers, cx))
            .ok();
    })
    .detach();
}

impl Threadbear {
    /// A modifier went down or up (`ShortcutHints.handle`'s flagsChanged).
    pub(crate) fn hints_modifiers_changed(
        &mut self,
        modifiers: &Modifiers,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        if !command_held(modifiers) {
            SPENT.with(|s| s.set(false));
            self.set_hints(false, cx);
        } else if command_alone(modifiers) {
            if !SPENT.with(Cell::get)
                && (window.is_window_active() || crate::thread::input_is_scripted())
            {
                self.set_hints(true, cx);
            }
        } else {
            // ⌘ with Shift or Option: a chord on its way.
            SPENT.with(|s| s.set(true));
            self.set_hints(false, cx);
        }
    }

    /// A key, a click or a scroll: whatever ⌘ is down for, it isn't for
    /// looking at the keys.
    pub(crate) fn hints_used(&mut self, modifiers: &Modifiers, cx: &mut Context<Self>) {
        if command_held(modifiers) {
            SPENT.with(|s| s.set(true));
        }
        self.set_hints(false, cx);
    }

    /// The window went to the back (⌘-Tab lets ⌘ go in the other app).
    pub(crate) fn hints_reset(&mut self, cx: &mut Context<Self>) {
        SPENT.with(|s| s.set(false));
        self.set_hints(false, cx);
    }

    pub(crate) fn set_hints(&mut self, on: bool, cx: &mut Context<Self>) {
        if showing() != on {
            SHOWING.with(|s| s.set(on));
            // The buttons draw them, the sidebar's in a view of its own.
            cx.notify();
        }
    }

    /// The keys on show, as "Threads ⌘1", in the order the buttons are,
    /// for the dump (the Swift dump says the same of its buttons).
    #[cfg(feature = "automation")]
    pub(crate) fn key_hints_dump(&self, cx: &App) -> Vec<String> {
        use threadbear_core::shortcuts::ShortcutCommand as C;
        if !showing() {
            return Vec::new();
        }
        let mut out = Vec::new();
        let add = |out: &mut Vec<String>, title: &str, command: C| {
            if let Some(key) = self.shortcut_display(command) {
                out.push(format!("{title} {key}"));
            }
        };
        add(&mut out, "Threads", C::ShowInbox);
        if self.schedules_supported {
            add(&mut out, "Scheduled", C::ShowScheduled);
        }
        if self.projects_supported {
            add(&mut out, "Projects", C::ShowProjects);
            add(&mut out, "Librarian", C::ShowLibrarian);
        }
        add(&mut out, "Recipes", C::ShowRecipes);
        if self.live_pages.on {
            add(&mut out, "Live pages", C::ShowLivePages);
        }
        if self.plugins_page.on {
            add(&mut out, "Plugins", C::ShowPlugins);
        }
        add(&mut out, "Settings", C::Settings);
        // Search and New thread in the Inbox's list.
        if self.mode == crate::shell::SidebarMode::Inbox && self.threads_showing(cx) {
            if let Some(key) = self
                .shortcut_display(C::OpenAnything)
                .or_else(|| self.shortcut_display(C::OpenAnythingAlso))
            {
                out.push(format!("Search {key}"));
            }
            add(&mut out, "New thread", C::NewThread);
            add(&mut out, "Hibernating", C::ShowHibernating);
            add(&mut out, "Archived", C::ShowArchived);
        }
        // Header navigation buttons.
        add(&mut out, "Back", C::Back);
        add(&mut out, "Forward", C::Forward);
        // Right rail Highlights toggle while a thread is open.
        if self.pane_thread().is_some() && self.projects.open.is_none() {
            add(&mut out, "Highlights", C::TogglePanels);
        }
        // Floating Archived Undo toast (⌘Z archive undo is macOS-only).
        if self.archived_note.is_some() && cfg!(target_os = "macos") {
            out.push("Undo ⌘Z".to_owned());
        }
        // Open Done card's Archive / Back to Inbox button.
        if let Some(thread) = self.open_thread() {
            if let Some(pane) = &self.pane {
                let composer = pane.read(cx).composer.read(cx);
                if composer.shows_done_archive(cx) {
                    let label = if thread.is_archived() {
                        "Back to Inbox"
                    } else {
                        "Archive"
                    };
                    add(&mut out, label, C::Archive);
                }
            }
        }
        // Composer controls (message box, +, and Stop when busy with nothing typed).
        if self.composer(cx).is_some() {
            add(&mut out, "Message", C::FocusMessageBox);
            add(&mut out, "Attach", C::AttachFiles);
        }
        let stop = self.open_thread().is_some_and(|t| t.busy()) && self.composer_is_empty(cx);
        if stop {
            add(&mut out, "Stop", C::Stop);
        }
        // Floating HUD items for buttonless shortcuts.
        for (label, key) in self.hud_shortcuts() {
            out.push(format!("{label} {key}"));
        }
        out
    }

    /// Buttonless power shortcuts shown in the floating ⌘-hold HUD strip,
    /// dynamically reflecting `shortcuts.json`.
    pub(crate) fn hud_shortcuts(&self) -> Vec<(&'static str, String)> {
        use threadbear_core::shortcuts::ShortcutCommand as C;
        let has_thread = self.open_thread().is_some();
        let mut items = Vec::with_capacity(7);
        let mut push = |label: &'static str, key: Option<String>| {
            if let Some(key) = key {
                items.push((label, key));
            }
        };
        push("Next inbox", self.shortcut_display(C::NextInboxThread));
        push("Needs you", self.shortcut_display(C::NextNeedingYou));
        if has_thread {
            push("Find", self.shortcut_display(C::FindInThread));
        }
        push(
            "Terminal",
            self.shortcut_display(C::ToggleTerminal)
                .or_else(|| self.shortcut_display(C::ToggleTerminalAlso)),
        );
        push("Panels", self.shortcut_display(C::TogglePanels));
        push("Sidebar", self.shortcut_display(C::CollapseThreads));
        if has_thread {
            push("Copy", self.shortcut_display(C::CopyTranscript));
        }
        items
    }

    /// Floating bottom-centre HUD strip shown while ⌘ is held so buttonless
    /// shortcuts can be learned at a glance without permanently cluttering the
    /// window.
    pub(crate) fn render_key_hints_hud(&self, cx: &App) -> Option<AnyElement> {
        if !showing() {
            return None;
        }
        let items = self.hud_shortcuts();
        if items.is_empty() {
            return None;
        }
        let dark = cx.theme().mode.is_dark();
        let bg = if dark {
            hsla(220. / 360., 0.13, 0.09, 0.96)
        } else {
            hsla(0., 0., 1., 0.96)
        };
        let border = if dark {
            Hsla::from(amber()).opacity(0.45)
        } else {
            Hsla::from(amber()).opacity(0.75)
        };
        let label_color = if dark { rgb(0xd5d9e2) } else { rgb(0x1f2328) };
        let shadow_color = if dark {
            hsla(0., 0., 0., 0.72)
        } else {
            hsla(0., 0., 0., 0.18)
        };
        let pill = h_flex()
            .flex_none()
            .items_center()
            .gap(px(11.))
            .px(px(12.))
            .py(px(5.))
            .rounded(px(10.))
            .bg(bg)
            .border_1()
            .border_color(border)
            .shadow(vec![
                BoxShadow::new(gpui_kit::px(0.), px(8.), shadow_color).blur_radius(px(24.))
            ])
            .children(items.into_iter().map(|(label, key)| {
                h_flex()
                    .flex_none()
                    .items_center()
                    .gap(px(5.))
                    .child(
                        div()
                            .flex_none()
                            .px(px(4.))
                            .py(px(1.))
                            .rounded(px(3.5))
                            .bg(amber())
                            .text_color(on_amber())
                            .text_size(px(10.))
                            .line_height(px(style::natural_line(10.)))
                            .font_weight(FontWeight::BOLD)
                            .whitespace_nowrap()
                            .child(key),
                    )
                    .child(
                        div()
                            .flex_none()
                            .text_size(px(11.))
                            .line_height(px(style::natural_line(11.)))
                            .text_color(label_color)
                            .whitespace_nowrap()
                            .child(label),
                    )
            }));
        Some(
            deferred(
                div()
                    .absolute()
                    .bottom(px(10.))
                    .left_0()
                    .right_0()
                    .flex()
                    .justify_center()
                    .child(pill),
            )
            .with_priority(3)
            .into_any_element(),
        )
    }

    #[cfg(feature = "automation")]
    fn composer_is_empty(&self, cx: &App) -> bool {
        self.composers
            .get(self.selected.as_deref().unwrap_or_default())
            .is_some_and(|c| {
                c.read(cx).draft_text(cx).trim().is_empty() && c.read(cx).draft_images(cx) == 0
            })
    }
}

/// The key beside a button while ⌘ is held, or nothing. The button has to
/// be `relative`; the key hangs off its edge over its neighbours, so it's
/// drawn after everything else (`zIndex` in the Swift app).
pub(crate) fn hint(key: Option<String>, placement: Placement) -> Option<AnyElement> {
    if !showing() {
        return None;
    }
    let key = key?;
    let holder = match placement {
        Placement::After => div()
            .absolute()
            .top_0()
            .bottom_0()
            .left_full()
            .pl(px(4.))
            .flex()
            .items_center(),
        Placement::Before => div()
            .absolute()
            .top_0()
            .bottom_0()
            .right_full()
            .pr(px(4.))
            .flex()
            .items_center(),
        Placement::Above => div()
            .absolute()
            .bottom_full()
            .left_0()
            .right_0()
            .pb(px(4.))
            .flex()
            .justify_center(),
        Placement::Below | Placement::BelowInDialog(_) => div()
            .absolute()
            .top_full()
            .left_0()
            .right_0()
            .when(placement == Placement::Below, |el| el.pt(px(3.)))
            .flex()
            .justify_center(),
        Placement::BelowRightAligned => div()
            .absolute()
            .top_full()
            .right(px(1.))
            .pt(px(3.))
            .flex()
            .justify_end(),
        Placement::BelowLeftAligned => div()
            .absolute()
            .top_full()
            .left(px(1.))
            .pt(px(3.))
            .flex()
            .justify_start(),
        Placement::InsideRight => div()
            .absolute()
            .top_0()
            .bottom_0()
            .right(px(8.))
            .flex()
            .items_center(),
    };
    // The dialog is deferred too. At its priority the badge paints after
    // its surface, including the divider, and before any later dialog.
    let priority = match placement {
        Placement::BelowInDialog(priority) => priority,
        _ => 3,
    };
    Some(
        deferred(holder.child(badge(key)))
            .with_priority(priority)
            .into_any_element(),
    )
}

/// A key as the hints draw it: dark text on amber, Tandem's colours, so it
/// reads as a passing label over the window rather than part of it
/// (`ShortcutKeyBadge`).
fn badge(key: String) -> impl IntoElement {
    let key = SharedString::from(key);
    div()
        .flex_none()
        .px(px(4.))
        .py(px(1.))
        .rounded(px(4.))
        .bg(amber())
        .text_color(on_amber())
        .text_size(px(10.5))
        .line_height(px(style::natural_line(10.5)))
        .font_weight(FontWeight::SEMIBOLD)
        .whitespace_nowrap()
        .shadow(vec![BoxShadow::new(
            gpui_kit::px(0.),
            px(1.),
            hsla(0., 0., 0., 0.35),
        )
        .blur_radius(px(2.))])
        .child(key.clone())
        .test_text(key)
}
