// The corner chevron and right-click share one menu. Scheduling stays
// available without a draft. One-turn choices require a fresh local send.
use crate::a11y::A11yRole as _;
use crate::composer::Composer;
use crate::style::{self, px};
use crate::tips::Tip as _;
use gpui_kit::assets::IconName;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{ContextMenuExt as _, DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::{v_flex, Icon, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::chrono::Local;
use threadbear_core::send_later::{self, Preset};

/// The menu's last item, as the Swift menu names it.
pub(crate) const SCHEDULE_TITLE: &str = "Schedule…";

/// What the send button's states are called to VoiceOver and to a script
/// (SendButton's accessibility labels).
#[cfg(feature = "automation")]
const SEND_BUTTON_NAMES: [&str; 4] = ["Send", "Stop", "Stopping", "Starting the thread"];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum SendOnce {
    Fast(&'static str),
    Persistent,
}

impl SendOnce {
    pub(crate) fn apply_to(self, params: &mut serde_json::Value) {
        match self {
            Self::Fast(provider) => params["fastOnce"] = provider.into(),
            Self::Persistent => params["persistentOnce"] = true.into(),
        }
    }

    fn item(self, cx: &App) -> PopupMenuItem {
        match self {
            Self::Fast(provider) => PopupMenuItem::new("Send fast once")
                .icon(crate::icons::symbol("bolt"))
                .detail_color(style::recommended_star(cx))
                .shortcut(if provider == "claude" {
                    "Paid credits"
                } else {
                    "More usage"
                }),
            Self::Persistent => PopupMenuItem::element(|_, cx| {
                let title = "Send once in Persistent mode";
                v_flex()
                    .id("send-persistent-once")
                    .test_support()
                    .a11y_role(Role::MenuItem)
                    .aria_label(title)
                    .py(px(3.))
                    .child(title)
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(style::recommended_star(cx))
                            .child("Can run for hours and use more of your limit"),
                    )
            })
            .icon(crate::icons::symbol("infinity")),
        }
    }
}

impl Composer {
    /// Only a fresh, local turn. Never offer paid speed on Stop, an edit,
    /// a command, or a follow-up going into a turn already in progress.
    pub(crate) fn send_choices(&self, cx: &App) -> Vec<SendOnce> {
        let mut choices = Vec::new();
        let Some(app) = self.app.upgrade() else {
            return choices;
        };
        let app = app.read(cx);
        if self.editing.is_some()
            || self.chips_busy(cx) != (false, false)
            || self.has_review_pane_picks(cx)
            || !self.can_send(cx)
            || self.thread_id.is_none()
                && (app.new_thread.creating || app.new_thread.picks.service.is_some())
            || self
                .thread_id
                .as_deref()
                .is_some_and(|id| crate::thread::sending_now(id, cx))
        {
            return choices;
        }
        let data = self.chip_data(cx);
        let text = self.input.read(cx).value();
        if data.away.is_some()
            || data.summary.as_ref().is_none_or(|s| s.busy())
            || text.trim_start().starts_with('/')
            || threadbear_core::terminal::bang_command(&text).is_some()
        {
            return choices;
        }
        let Some(settings) = data.settings() else {
            return choices;
        };
        let provider = match settings.provider.as_str() {
            "claude" => "claude",
            "codex" => "codex",
            _ => return choices,
        };
        if settings
            .effective_model()
            .and_then(|m| threadbear_core::logins::choice_for(&m, settings.choices()))
            .is_some_and(|m| m.supports_fast_mode)
        {
            choices.push(SendOnce::Fast(provider));
        }
        if app.supports_persistent_once
            && provider == "codex"
            && settings.offers_persistent()
            && !settings.persistent_on()
        {
            choices.push(SendOnce::Persistent);
        }
        choices
    }

    /// Whether Send offers to send later: the runner keeps schedules, and
    /// the box's thread (or new one) is on this Mac's.
    pub(crate) fn schedules_from_send(&self, cx: &App) -> bool {
        self.chip_data(cx).away.is_none()
            && self
                .app
                .upgrade()
                .is_some_and(|a| a.read(cx).schedules_supported)
    }

    /// The next known reset of the box's login, or of its pool's logins of
    /// the box's kind, plus a minute.
    fn token_reset_at(&self, cx: &App) -> Option<i64> {
        let data = self.chip_data(cx);
        let s = data.summary.as_ref()?;
        let provider = if s.provider.is_empty() {
            "claude"
        } else {
            s.provider.as_str()
        };
        send_later::token_reset(
            &data.logins,
            &s.account_id,
            s.pool_id.as_deref(),
            provider,
            crate::now_ms(),
        )
    }

    /// The send button (or Stop, or a spinner, as it stands) with its
    /// right-click menu and the corner arrow, when there's something
    /// for them to offer.
    pub(crate) fn with_send_menu(
        &self,
        button: AnyElement,
        show_corner: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let schedules = self.schedules_from_send(cx);
        if !schedules && self.send_choices(cx).is_empty() {
            return button;
        }
        let composer = cx.entity().downgrade();
        let menu_on_button = div()
            .id("composer-send-menu")
            .flex_none()
            .child(button)
            .context_menu({
                let composer = composer.clone();
                move |menu, _, cx| send_menu(menu, &composer, cx)
            });
        let shows_arrow = self
            .app
            .upgrade()
            .is_none_or(|a| a.read(cx).settings.shows_send_menu_arrow());
        if !show_corner || !shows_arrow {
            return menu_on_button.into_any_element();
        }
        let tip = "More send options";
        let card = style::over_background(style::composer_fill(cx), cx);
        let badge = div()
            .size(px(16.))
            .flex_none()
            .rounded_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(card.blend(style::button_fill(cx)))
            .border_1()
            .border_color(card)
            .child(Icon::from(IconName::ChevronDown).with_size(px(12.)));
        let arrow = Button::new("composer-send-later-button")
            .ghost()
            .with_size(px(21.))
            .size(px(21.))
            .p_0()
            .rounded(px(11.))
            .child(badge)
            .dropdown_menu_with_anchor(Anchor::BottomRight, move |menu, _, cx| {
                send_menu(menu, &composer, cx)
            });
        // A sibling above Send, never its child. The extra hit area extends
        // into the box padding without shrinking the chips or moving Send.
        div()
            .flex_none()
            .relative()
            .child(menu_on_button)
            .child(
                div()
                    .id("composer-send-later")
                    .absolute()
                    .right(px(-7.))
                    .bottom(px(-7.))
                    .occlude()
                    .flex_none()
                    .test_support()
                    .a11y_role(Role::GenericContainer)
                    .aria_label(tip)
                    .child(arrow)
                    .tip(tip),
            )
            .into_any_element()
    }
}

/// One-turn choices, then the quick times and Schedule…, on both menus.
fn send_menu(menu: PopupMenu, composer: &WeakEntity<Composer>, cx: &mut App) -> PopupMenu {
    let Some(c) = composer.upgrade() else {
        return menu;
    };
    let mut menu = menu;
    let choices = c.read(cx).send_choices(cx);
    for &choice in &choices {
        let composer = composer.clone();
        menu = menu.item(choice.item(cx).on_click(move |_, window, cx| {
            if let Some(c) = composer
                .upgrade()
                .filter(|c| c.read(cx).send_choices(cx).contains(&choice))
            {
                c.update(cx, |c, cx| c.send_with_option(Some(choice), window, cx));
            }
        }));
    }
    if !c.read(cx).schedules_from_send(cx) {
        return menu;
    }
    if !choices.is_empty() {
        menu = menu.separator();
    }
    let reset = c.read(cx).token_reset_at(cx);
    for choice in send_later::choices(&Local::now(), reset) {
        let composer = composer.clone();
        let preset = choice.preset;
        menu = menu.item(
            PopupMenuItem::new(choice.title)
                .icon(crate::icons::symbol("clock"))
                .disabled(choice.at.is_none())
                .on_click(move |_, window, cx| {
                    let Some(c) = composer.upgrade() else {
                        return;
                    };
                    // Worked out again as it's picked: a menu can stay up
                    // past 9 pm, midnight or a reset.
                    let now = Local::now();
                    let at = match preset {
                        Preset::Tonight => send_later::tonight(&now),
                        Preset::Tomorrow => send_later::tomorrow(&now),
                        Preset::TokenReset => c.read(cx).token_reset_at(cx),
                    };
                    let Some(app) = c.read(cx).app.upgrade() else {
                        return;
                    };
                    app.update(cx, |app, cx| {
                        app.new_schedule_from_composer_at(&c, at, window, cx)
                    });
                }),
        );
    }
    let composer = composer.clone();
    menu.separator().item(
        PopupMenuItem::new(SCHEDULE_TITLE)
            .icon(crate::icons::symbol("clock"))
            .on_click(move |_, window, cx| {
                let Some(composer) = composer.upgrade() else {
                    return;
                };
                let Some(app) = composer.read(cx).app.upgrade() else {
                    return;
                };
                app.update(cx, |app, cx| {
                    app.new_schedule_from_composer(&composer, window, cx)
                });
            }),
    )
}

/// The automation's `composer-menu` for `send` (both apps): a right-click on
/// the send button through real events and hit testing, then, once the kit
/// has built the menu, its items read back, or one of them pressed with
/// `click`. A command's turn each, as each waits on the one before to be drawn.
#[cfg(feature = "automation")]
pub(crate) async fn menu_command(
    window: AnyWindowHandle,
    cmd: &serde_json::Value,
    cx: &mut AsyncApp,
) -> Result<serde_json::Value, String> {
    use gpui_kit::test::{TestEventExt as _, TestQueryExt as _, TestWindowExt as _};
    use serde_json::json;
    cx.update_window(window, |_, window, cx| {
        crate::thread::scripted_input(|| {
            window.render_frame(cx);
            // The send button, Stop or the spinner: whichever is showing,
            // by the name each has for VoiceOver.
            let found = window
                .elements()
                .into_iter()
                .find(|e| e.visible() && e.label().is_some_and(|l| SEND_BUTTON_NAMES.contains(&l)));
            let Some(button) = found else {
                return Err("no send button on screen".to_owned());
            };
            let at = button.visible_bounds().center();
            window.pointer_move(at, None, cx);
            window.pointer_down(at, MouseButton::Right, cx);
            window.pointer_up(at, MouseButton::Right, cx);
            Ok(())
        })
    })
    .map_err(|e| e.to_string())??;
    cx.background_executor()
        .timer(std::time::Duration::from_millis(150))
        .await;
    let items = cx
        .update_window(window, |_, window, cx| {
            window.render_frame(cx);
            crate::reply_links::open_menu_items(window, 0)
        })
        .map_err(|e| e.to_string())?;
    if let Some(title) = cmd["click"].as_str() {
        let Some((_, item)) = items.iter().find(|(t, _)| t == title) else {
            return Err(format!("no item {title} in {items:?}"));
        };
        let at = item.center();
        cx.update_window(window, |_, window, cx| {
            crate::thread::scripted_input(|| {
                window.pointer_move(at, None, cx);
                window.pointer_down(at, MouseButton::Left, cx);
                window.pointer_up(at, MouseButton::Left, cx);
            })
        })
        .map_err(|e| e.to_string())?;
        return Ok(json!("ok"));
    }
    let titles: Vec<&str> = items.iter().map(|(t, _)| t.as_str()).collect();
    // Left up for a picture with `keep: true`; put away otherwise.
    if !titles.is_empty() && cmd["keep"].as_bool() != Some(true) {
        cx.update_window(window, |_, window, cx| window.press("escape", cx))
            .map_err(|e| e.to_string())?;
    }
    Ok(json!(format!(
        "ok {}",
        serde_json::to_string(&titles).unwrap_or_default()
    )))
}
