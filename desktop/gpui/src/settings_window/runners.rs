// Settings › Runners (RunnersSettings.swift): where new threads start, which is
// this Mac's own choice, and every runner as a card in Mike's order, which is
// everyone's: the phone sets it too, and its new threads start on the first
// one online in it (backend API 58). A card says whether its machine is up,
// what it runs and the threads running there, with its figures, screen and
// logins behind its name, and drags to a new place. The cards are the app's
// (runners_panel.rs: they were the Runners panel under the threads until 11
// Dec 2026), and the list here was a thin one of names before that. A runner
// is set up on its own machine, which the ⓘs say. The words and the order
// are threadbear_core::runners.
use super::{plain_note, row_with, section, SettingsWindow};
use crate::a11y::A11yRole as _;
use crate::app::Threadbear;
use crate::icons;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::component::Sizable as _;
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use serde_json::{json, Value};
use threadbear_core::cloud;
use threadbear_core::runners as rules;

/// What Settings › Runners' picker shows, read from the app in one go.
struct Shown {
    default: Option<String>,
    /// The picker's choices: this Mac, then each other runner.
    choices: Vec<(Option<String>, String, &'static str)>,
}

/// `line.3.horizontal` in the tertiary colour, as wide as SF's at 13 points.
pub(super) fn handle_icon(color: Hsla) -> Div {
    div().flex_none().w(px(16.)).flex().justify_center().child(
        icons::symbol("line.3.horizontal")
            .with_size(px(15.))
            .text_color(color),
    )
}

impl SettingsWindow {
    fn runners_shown(&self, cx: &App) -> Option<Shown> {
        let app = self.app.upgrade()?;
        let t = app.read(cx);
        let others = t.runs_on_machines();
        let (runner, service) = t.runs_on_default();
        let cloud = Some(cloud::CLOUD.to_owned());
        let default = runner.or(service.filter(|s| *s == cloud::CLOUD));
        let mut choices = vec![(None, "This Mac".to_owned(), t.self_runner_symbol())];
        choices.extend(others.iter().map(|r| {
            (
                Some(r.id.clone()),
                r.name.clone(),
                icons::runner_symbol(r.icon.as_deref()),
            )
        }));
        if t.cloud_offered() {
            choices.push((cloud, cloud::NAME.to_owned(), icons::VIRTUAL_RUNNER));
        }
        Some(Shown { default, choices })
    }

    pub(super) fn render_runners(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let (Some(shown), Some(app)) = (self.runners_shown(cx), self.app.upgrade()) else {
            return vec![plain_note("Not connected to the runner.", cx)];
        };
        let mut sections = Vec::new();

        // Where new threads start: under the runners, as Mike's pick of the
        // mockups had it (11 Dec 2026).
        let picker = self.default_runner_picker(&shown);
        let default_runner = section(
            "settings-default-runner",
            "Default runner",
            rules::DEFAULT_ABOUT,
            rules::DEFAULT_ASK,
            vec![row("New threads start on", picker, cx)],
            cx,
        );

        // The runners, in Mike's order once it can be changed: how they all
        // are, then a card each (the app's, with its own clicks and drags).
        let (orderable, summary, refresh, cards) = app.update(cx, |t, cx| {
            let orderable = t.can_order_runners();
            let (summary, refresh, cards) = t.runner_cards(window, cx);
            (orderable, summary, refresh, cards)
        });
        let mut rows = vec![row_with(summary, refresh, cx)];
        rows.extend(cards.into_iter().map(|card| {
            div()
                .px(px(super::ROW_INSET))
                .py(px(11.))
                .child(card)
                .into_any_element()
        }));
        let about = format!(
            "{}\n\n{}",
            rules::runners_about(orderable),
            rules::ABOUT.join("\n\n")
        );
        sections.push(section(
            "settings-runners",
            "Runners",
            &about,
            rules::RUNNERS_ASK,
            rows,
            cx,
        ));
        sections.extend(self.cloud_section(cx));
        sections.push(default_runner);

        sections
    }

    /// `Picker("New threads start on")`: this Mac or another runner, each
    /// with its icon, the current one ticked.
    fn default_runner_picker(&self, shown: &Shown) -> AnyElement {
        let current = shown.choices.iter().find(|(id, _, _)| *id == shown.default);
        let (label, symbol) = match current {
            Some((_, name, symbol)) => (name.clone(), *symbol),
            None => (
                shown
                    .default
                    .clone()
                    .unwrap_or_else(|| "This Mac".to_owned()),
                "desktopcomputer",
            ),
        };
        let app = self.app.clone();
        let choices = shown.choices.clone();
        let default = shown.default.clone();
        let button = crate::popup_host::dropdown_button(
            "settings-default-runner-menu",
            Button::new("settings-default-runner-menu")
                .label(label)
                .icon(icons::symbol(symbol))
                .small()
                .secondary()
                .dropdown_caret(true)
                .tooltip(rules::DEFAULT_TIP),
            px(180.),
            move |menu: PopupMenu, _, _, _| {
                let mut menu = menu;
                for (id, name, symbol) in &choices {
                    let checked = *id == default;
                    let (app, id) = (app.clone(), id.clone());
                    menu = menu.item(
                        PopupMenuItem::new(name.clone())
                            .icon(icons::symbol(symbol))
                            .checked(checked)
                            .on_click(move |_, _, cx| {
                                let id = id.clone();
                                app.update(cx, |t, cx| set_default(t, id, cx)).ok();
                            }),
                    );
                }
                menu
            },
        );
        div()
            .id("settings-default-runner-holder")
            .test_support()
            .a11y_role(Role::GenericContainer)
            .aria_label(rules::DEFAULT_TIP)
            .flex_none()
            .child(button)
            .into_any_element()
    }

    /// The section in the dump: its runners as lines ("m5 *: This Mac"), in
    /// the order the cards are in, the default's name, and whether the order
    /// can change.
    #[cfg(feature = "automation")]
    pub(super) fn runners_dump(&self, cx: &App) -> Value {
        let (Some(shown), Some(app)) = (self.runners_shown(cx), self.app.upgrade()) else {
            return Value::Null;
        };
        let default = shown
            .choices
            .iter()
            .find(|(id, _, _)| *id == shown.default)
            .map(|(_, name, _)| name.clone());
        let t = app.read(cx);
        let this_mac = t.remote.all_runners.iter().find(|r| r.is_self);
        let others = t.remote.machines();
        let order = t.runners_panel.order.as_deref();
        let orderable = rules::can_order(order.is_some(), &others, &t.remote.all_runners);
        let rows = rules::settings_rows(
            this_mac,
            &others,
            order,
            shown.default.as_deref(),
            orderable,
        );
        json!({
            "rows": rows.iter().map(rules::settings_line).collect::<Vec<_>>(),
            "default": default,
            "canOrder": orderable,
            "directLink": false,
        })
    }
}

/// Cloud is kept as the virtual runners are, any machine by its id.
fn set_default(t: &mut Threadbear, id: Option<String>, cx: &mut Context<Threadbear>) {
    match id {
        Some(id) if id == cloud::CLOUD => t.set_default_service(id, cx),
        id => t.set_default_runner(id, cx),
    }
}

/// A Form row with a plain label (`LabeledContent`).
fn row(label: &'static str, control: impl IntoElement, cx: &App) -> AnyElement {
    row_with(
        div().child(label).into_any_element(),
        control.into_any_element(),
        cx,
    )
}

/// The automation's runner commands for Settings, as the Swift app's
/// `settings` command takes them: `defaultRunner` (a name, or "This Mac")
/// picks it from the menu, as a click there does; `drag` with `onto` (names)
/// drags one card onto another's place through real pointer events.
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    cx: &mut App,
) -> Result<Option<Value>, String> {
    use gpui_kit::test::{TestEventExt as _, TestWindowExt as _};
    if let Some(name) = cmd["defaultRunner"].as_str() {
        let runner = if name == "This Mac" {
            None
        } else if name == cloud::NAME && app.read(cx).cloud_offered() {
            Some(cloud::CLOUD.to_owned())
        } else {
            Some(
                app.read(cx)
                    .remote
                    .machines()
                    .into_iter()
                    .find(|r| r.name == name)
                    .ok_or_else(|| format!("no runner {name}"))?
                    .id,
            )
        };
        app.update(cx, |t, cx| set_default(t, runner, cx));
        return Ok(Some(json!("ok")));
    }
    let (Some(from), Some(onto)) = (cmd["drag"].as_str(), cmd["onto"].as_str()) else {
        return Ok(None);
    };
    let id_of = |name: &str| {
        app.read(cx)
            .remote
            .all_runners
            .iter()
            .map(|r| (r.id.clone(), r.name.clone()))
            .chain(
                app.read(cx)
                    .remote
                    .machines()
                    .into_iter()
                    .map(|r| (r.id, r.name)),
            )
            .find(|(_, n)| n == name)
            .map(|(id, _)| id)
            .ok_or_else(|| format!("no runner {name}"))
    };
    let (a, b) = (id_of(from)?, id_of(onto)?);
    let handle = app
        .read(cx)
        .settings_window
        .as_ref()
        .map(|(h, _)| *h)
        .ok_or("the Settings window isn't open")?;
    handle
        .update(cx, |_, window, cx| -> Result<(), String> {
            window.render_frame(cx);
            let center = |id: &str, window: &Window| {
                window
                    .try_find(SharedString::from(format!("runner-card-{id}")))
                    .and_then(|e| e.click_point())
                    .ok_or_else(|| format!("no card for {id} on screen"))
            };
            let (p, q) = (center(&a, window)?, center(&b, window)?);
            window.pointer_move(p, None, cx);
            window.pointer_down(p, MouseButton::Left, cx);
            for step in 1..=8 {
                let t = step as f32 / 8.;
                window.pointer_move(
                    point(p.x + (q.x - p.x) * t, p.y + (q.y - p.y) * t),
                    Some(MouseButton::Left),
                    cx,
                );
            }
            window.pointer_up(q, MouseButton::Left, cx);
            Ok(())
        })
        .map_err(|e| e.to_string())??;
    Ok(Some(json!("ok")))
}
