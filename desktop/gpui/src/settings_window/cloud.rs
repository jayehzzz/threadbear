// Settings › Runners' Cloud: the owner's personal cloud runner while there is
// one (docs/cloud-runner.md). How it is, who pays for it and where it is, and
// the way to delete it. It's set up from Runs on, in the thread that wants it
// (cloud_card.rs), so there's nothing here until it exists. With the
// experiment off it's still here, as it's still paid for: only that it's
// there and Delete, as the runner says no more then.
use super::{row_with, section, SettingsWindow};
use crate::a11y::A11yRole as _;
use crate::style::{self, px};
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Disableable as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::cloud::{self, CloudRunner, Press};

const ABOUT: &str = "Your own machine on Fly. Its threads go on with your Mac off, and it sleeps when none is running.\n\nIt's set up from Runs on, under a new thread's message box. Its Claude logins are on its card above.";
const ASK: &str = "explain what Cloud is, what it costs and what is running on it.";

/// A button of the section's: what it says, its tip and what it does.
struct Act {
    id: &'static str,
    label: &'static str,
    tip: &'static str,
    press: Press,
}

fn acts(runner: &CloudRunner) -> Vec<Act> {
    let id = runner.runner_id.clone();
    match runner.state.as_str() {
        "removing" if runner.refused => vec![
            Act {
                id: "settings-cloud-open",
                label: "Open fly.io",
                tip: "Open its app on fly.io, to delete it there",
                press: Press::Page(runner.app_url()),
            },
            Act {
                id: "settings-cloud-gone",
                label: "I've deleted it",
                tip: "Forget Cloud here, once its app is gone from fly.io",
                press: Press::Gone(id),
            },
        ],
        "removing" => Vec::new(),
        // Nothing's left to delete but the note of it.
        "failed" => vec![Act {
            id: "settings-cloud-clear",
            label: "Clear",
            tip: "Put this away. Nothing of it is left on Fly",
            press: Press::Gone(id),
        }],
        _ => vec![Act {
            id: "settings-cloud-delete",
            label: "Delete Cloud…",
            tip: "Delete its machine and everything on its disk. It asks first",
            press: Press::Remove(id),
        }],
    }
}

/// Its facts as the section lists them, the ones that are known.
fn facts(runner: &CloudRunner) -> Vec<(&'static str, String)> {
    let mut facts = Vec::new();
    if !runner.org.is_empty() {
        facts.push(("Paid for by", format!("{} on Fly", runner.org)));
    }
    if !runner.region.is_empty() {
        facts.push(("Region", cloud::region_name(&runner.region)));
    }
    facts
}

impl SettingsWindow {
    pub(super) fn cloud_section(&self, cx: &App) -> Option<AnyElement> {
        let app = self.app.upgrade()?;
        let (runner, busy, error) = {
            let t = app.read(cx);
            (
                t.cloud_for_settings()?,
                t.cloud.busy.clone(),
                t.cloud.error.clone(),
            )
        };
        let secondary = style::secondary_text(cx);
        let mut buttons = h_flex().flex_none().gap(px(8.)).items_center();
        for act in acts(&runner) {
            let (app, press) = (self.app.clone(), act.press.clone());
            buttons = buttons.child(
                div()
                    .id(act.id)
                    .test_support()
                    .a11y_role(Role::GenericContainer)
                    .aria_label(act.tip)
                    .child(
                        Button::new(SharedString::from(format!("{}-button", act.id)))
                            .label(act.label)
                            .small()
                            .secondary()
                            .when(busy.as_ref() == Some(&act.press), |s| {
                                s.icon(gpui_kit::assets::IconName::LoaderCircle)
                            })
                            .loading(busy.as_ref() == Some(&act.press))
                            .disabled(busy.is_some())
                            .tooltip(act.tip)
                            .on_click(move |_, window, cx| {
                                app.update(cx, |t, cx| {
                                    t.press_cloud(None, press.clone(), window, cx)
                                })
                                .ok();
                            }),
                    ),
            );
        }
        let state = v_flex()
            .py(px(4.))
            .gap(px(3.))
            .child(
                div()
                    .id("settings-cloud-state")
                    .tip("How Cloud is now")
                    .child(cloud::state_words(&runner)),
            )
            .child(div().text_color(secondary).child(cloud::COST))
            .when_some(error, |s, e| {
                s.child(
                    div()
                        .id("settings-cloud-error")
                        .text_color(cx.theme().danger)
                        .tip(e.clone())
                        .child(e),
                )
            });
        let mut rows = vec![row_with(
            state.into_any_element(),
            buttons.into_any_element(),
            cx,
        )];
        rows.extend(facts(&runner).into_iter().map(|(label, value)| {
            row_with(
                div().child(label).into_any_element(),
                div().text_color(secondary).child(value).into_any_element(),
                cx,
            )
        }));
        Some(section("settings-cloud", cloud::NAME, ABOUT, ASK, rows, cx))
    }

    /// The section in the dump, null while there's no Cloud.
    #[cfg(feature = "automation")]
    pub(super) fn cloud_dump(&self, cx: &App) -> serde_json::Value {
        let Some((runner, t)) = self
            .app
            .upgrade()
            .and_then(|app| Some((app.read(cx).cloud_for_settings()?, app)))
        else {
            return serde_json::Value::Null;
        };
        let t = t.read(cx);
        serde_json::json!({
            "state": cloud::state_words(&runner),
            "facts": facts(&runner).into_iter().map(|(l, v)| format!("{l}: {v}")).collect::<Vec<_>>(),
            "buttons": acts(&runner).iter().map(|a| a.label).collect::<Vec<_>>(),
            "busy": t.cloud.busy.is_some(),
            "error": t.cloud.error,
        })
    }
}
