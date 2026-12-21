// Settings › General › Code review's two lists of reviewers
// (runner/src/lab-reviewers.ts), each reviewer on its model and effort.
// "Every change" (runner.json `labReviewers`) is in Mike's order: the first
// that isn't the thread's own provider and has a login with room reviews,
// so when one runs out for the week the next takes over (Mike, 15 Nov 2026,
// with Codex used up and Grok credits going spare). "Big or risky changes"
// (`labPanel`) all review a big or risky change at once and their findings
// merge. They began as one list with a panel tick on each row, which Mike
// found confusing (19 Nov 2026), so each list now has its own rows, and the
// same provider can be on both on different models or efforts. A provider
// can be on one list more than once on different models, so rows are known
// by their place in their list, not their provider.
//
// Every change's rows drag into order the way Settings > Runners' cards do
// (runners_panel.rs); the panel's order means nothing, so it has no grip.
// Every change is the whole list, shown at once (update_runner_settings
// guesses, and puts it back if the runner refuses) and saved as one
// `settings.update`.
use super::{row_with, rows_with_dividers, SettingsWindow, ROW_INSET};
use crate::a11y::A11yRole as _;
use crate::app::Threadbear;
use crate::composer_chips::{ChipData, ModelPickerView, PickerForm, PickerHost};
use crate::highlights::{tipped, tipped_as};
use crate::style::px;
use crate::{icons, style};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::popover::Popover;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::Value;
use std::rc::Rc;
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::logins::{choice_for, ModelChoice, RunnerLogins};
use threadbear_core::runner_settings::{
    panel_change, reviewer_dropped, reviewers_change, LabReviewer, RunnerSettings,
};

/// Which of Code review's two lists a row is on.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ReviewList {
    /// "Every change": in order, the first that can review does.
    Every,
    /// "Big or risky changes": all at once.
    Panel,
}

impl ReviewList {
    /// The `settings.update` change for the whole list.
    fn change(self, list: &[LabReviewer]) -> Value {
        match self {
            ReviewList::Every => reviewers_change(list),
            ReviewList::Panel => panel_change(list),
        }
    }

    /// Its rows' element ids start with this.
    fn id(self) -> &'static str {
        match self {
            ReviewList::Every => "settings-reviewer",
            ReviewList::Panel => "settings-panel-reviewer",
        }
    }
}

/// A reviewer's row being dragged, by its place in the list.
#[derive(Clone)]
struct DraggedReviewer {
    index: usize,
    provider: String,
    name: SharedString,
}

/// What follows the pointer: the reviewer's mark and name, lifted, as a
/// dragged runner card's ghost is.
struct ReviewerGhost {
    provider: String,
    name: SharedString,
}

impl Render for ReviewerGhost {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (bg, lift, edge) = (
            cx.theme().background,
            style::primary_opacity(cx, 0.1),
            style::hairline(cx),
        );
        h_flex()
            .w(px(220.))
            .px(px(10.))
            .py(px(8.))
            .gap(px(10.))
            .items_center()
            .rounded(px(8.))
            .bg(bg)
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .rounded(px(8.))
                    .bg(lift)
                    .border_1()
                    .border_color(edge),
            )
            .shadow_lg()
            .child(
                icons::provider_mark(&self.provider)
                    .with_size(px(14.))
                    .text_color(style::secondary_text(cx)),
            )
            .child(
                div()
                    .text_size(px(12.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(style::label_text(cx))
                    .child(self.name.clone()),
            )
    }
}

/// The models a provider's logins here offer: the first login of it that
/// lists any (they share a provider's list).
fn models_of(logins: &RunnerLogins, provider: &str) -> Vec<ModelChoice> {
    logins
        .accounts
        .iter()
        .filter(|a| a.provider_id() == provider)
        .map(|a| a.models.clone())
        .find(|m| !m.is_empty())
        .unwrap_or_default()
}

fn has_login(logins: &RunnerLogins, provider: &str) -> bool {
    logins.accounts.iter().any(|a| a.provider_id() == provider)
}

/// A model's id as a reviewer names it.
fn model_id(m: &ModelChoice) -> String {
    if m.model.is_empty() {
        m.id.clone()
    } else {
        m.model.clone()
    }
}

/// The list with one reviewer changed.
fn with(
    which: ReviewList,
    list: &[LabReviewer],
    i: usize,
    change: impl FnOnce(&mut LabReviewer),
) -> Value {
    let mut out = list.to_vec();
    if let Some(r) = out.get_mut(i) {
        change(r);
    }
    which.change(&out)
}

/// A reviewer as the model picker's form (`PickerForm`): its provider's
/// models with no pools or logins, as a new thread's would be, its picks
/// saved as the whole list (`with`).
struct ReviewerForm {
    app: WeakEntity<Threadbear>,
    which: ReviewList,
    index: usize,
}

/// One of the two lists as the runner last sent it.
fn review_list(
    app: &WeakEntity<Threadbear>,
    which: ReviewList,
    cx: &App,
) -> Option<Vec<LabReviewer>> {
    let settings = app
        .upgrade()?
        .read(cx)
        .runner_settings()
        .map(RunnerSettings::decode)?;
    match which {
        ReviewList::Every => settings.lab_reviewers,
        ReviewList::Panel => settings.lab_panel,
    }
}

impl ReviewerForm {
    fn list(&self, cx: &App) -> Option<Vec<LabReviewer>> {
        review_list(&self.app, self.which, cx)
    }
}

impl PickerForm for ReviewerForm {
    fn data(&self, cx: &App) -> ChipData {
        let mut data = ChipData {
            summary: None,
            logins: RunnerLogins::default(),
            is_new: true,
            away: None,
            runner: None,
        };
        let (Some(app), Some(r)) = (
            self.app.upgrade(),
            self.list(cx).and_then(|l| l.get(self.index).cloned()),
        ) else {
            return data;
        };
        let mut logins = app.read(cx).logins.clone();
        logins.pools.clear();
        logins.accounts.retain(|a| a.provider_id() == r.provider);
        // The one listing models first, as `models_of` reads them.
        logins.accounts.sort_by_key(|a| a.models.is_empty());
        let models = models_of(&logins, &r.provider);
        let model = r
            .model
            .as_deref()
            .map(|m| choice_for(m, &models).map_or_else(|| m.to_owned(), |c| c.id.clone()));
        let levels = logins.effort_levels(model.as_deref(), &models, &r.provider);
        // No effort named is high, as the runner starts it.
        let effort = r
            .effort
            .clone()
            .or_else(|| (!levels.is_empty()).then(|| "high".to_owned()));
        data.summary = Some(ThreadSummary {
            account_id: logins
                .accounts
                .first()
                .map(|a| a.id.clone())
                .unwrap_or_default(),
            provider: r.provider.clone(),
            model,
            effort,
            ..ThreadSummary::default()
        });
        data.logins = logins;
        data
    }

    fn app(&self) -> WeakEntity<Threadbear> {
        self.app.clone()
    }

    fn apply(&self, params: Value, cx: &mut App) {
        let (Some(app), Some(list)) = (self.app.upgrade(), self.list(cx)) else {
            return;
        };
        let Some(provider) = list.get(self.index).map(|r| r.provider.clone()) else {
            return;
        };
        let logins = app.read(cx).logins.clone();
        let models = models_of(&logins, &provider);
        let change = with(self.which, &list, self.index, |x| {
            if let Some(model) = params.get("model") {
                x.model = model
                    .as_str()
                    .map(|m| choice_for(m, &models).map_or_else(|| m.to_owned(), model_id));
                // A new model keeps the effort only if it offers it; otherwise the
                // row would show a level the review never runs at (Grok's
                // review, 15 Nov 2026), as create drops it (checkSettings).
                let levels = logins.effort_levels(x.model.as_deref(), &models, &provider);
                x.effort = x.effort.take().filter(|e| levels.contains(e));
            }
            if let Some(effort) = params["effort"].as_str() {
                x.effort = Some(effort.to_owned());
            }
        });
        app.update(cx, |app, cx| app.update_runner_settings(change, cx));
    }
}

/// Not a provider: Add Reviewer's picker is on none of them, so no model is
/// ticked and every provider's column is somewhere to move to.
const ADDING: &str = "@add-reviewer";

/// What Add Reviewer's picker lists: each provider with a login here once
/// (its first login listing models), in the order the runner lists its
/// providers, less the models the list already has it on (the runner drops
/// an exact repeat, so a second row on one would vanish; a row on no model
/// is on the provider's default). A provider with every model taken, or
/// none known yet, isn't listed.
fn add_logins(logins: &RunnerLogins, list: &[LabReviewer]) -> RunnerLogins {
    let mut out = RunnerLogins {
        accounts: Vec::new(),
        ..logins.clone()
    };
    out.pools.clear();
    let ids = logins
        .providers
        .iter()
        .map(|p| p.id.clone())
        .chain(logins.accounts.iter().map(|a| a.provider_id().to_owned()));
    for id in ids {
        if out.accounts.iter().any(|a| a.provider_id() == id) {
            continue;
        }
        let Some(mut account) = logins
            .accounts
            .iter()
            .filter(|a| a.provider_id() == id)
            .find(|a| !a.models.is_empty())
            .cloned()
        else {
            continue;
        };
        let default = logins
            .defaults
            .model_for(&id)
            .map(str::to_owned)
            .or_else(|| account.default_model.clone());
        let taken: Vec<String> = list
            .iter()
            .filter(|r| r.provider == id)
            .filter_map(|r| r.model.clone().or_else(|| default.clone()))
            .map(|m| choice_for(&m, &account.models).map_or(m, model_id))
            .collect();
        account.models.retain(|m| !taken.contains(&model_id(m)));
        if !account.models.is_empty() {
            out.accounts.push(account);
        }
    }
    out
}

/// The list with the picked model added at the end (`accountId` names the
/// provider: picks in Add Reviewer's picker are all moves to a provider's
/// column), or None when it's one the list already has.
fn added(logins: &RunnerLogins, list: &[LabReviewer], params: &Value) -> Option<Vec<LabReviewer>> {
    let provider = logins
        .account(params["accountId"].as_str()?)?
        .provider_id()
        .to_owned();
    let models = models_of(logins, &provider);
    let picked = params["model"].as_str()?;
    let model = choice_for(picked, &models).map_or_else(|| picked.to_owned(), model_id);
    let offered = add_logins(logins, list);
    if !models_of(&offered, &provider)
        .iter()
        .any(|m| model_id(m) == model)
    {
        return None;
    }
    let mut next = list.to_vec();
    next.push(LabReviewer {
        model: Some(model),
        ..LabReviewer::new(&provider)
    });
    Some(next)
}

/// Add Reviewer as the model picker's form: every provider's models not
/// already on the list, a pick adding a row on it at the end. Effort is the
/// new row's own picker's, as a row starts on high.
struct AddReviewerForm {
    app: WeakEntity<Threadbear>,
    which: ReviewList,
}

impl PickerForm for AddReviewerForm {
    fn data(&self, cx: &App) -> ChipData {
        let list = review_list(&self.app, self.which, cx).unwrap_or_default();
        let logins = self
            .app
            .upgrade()
            .map(|app| add_logins(&app.read(cx).logins, &list))
            .unwrap_or_default();
        ChipData {
            summary: Some(ThreadSummary {
                provider: ADDING.to_owned(),
                ..ThreadSummary::default()
            }),
            logins,
            is_new: true,
            away: None,
            runner: None,
        }
    }

    fn app(&self) -> WeakEntity<Threadbear> {
        self.app.clone()
    }

    fn apply(&self, params: Value, cx: &mut App) {
        let (Some(app), Some(list)) = (self.app.upgrade(), review_list(&self.app, self.which, cx))
        else {
            return;
        };
        let logins = app.read(cx).logins.clone();
        if let Some(next) = added(&logins, &list, &params) {
            let change = self.which.change(&next);
            app.update(cx, |app, cx| app.update_runner_settings(change, cx));
        }
    }
}

/// A model's name on its picker: an OpenCode one from another lab without
/// that lab's prefix ("gemini-4-neon", not "google/gemini-4-neon"), as the
/// row already says it's Gemini.
fn picker_title(title: String, r: &LabReviewer) -> String {
    match title.rsplit_once('/') {
        Some((_, short)) if r.lab().is_some() && !short.is_empty() => short.to_owned(),
        _ => title,
    }
}

/// One of the two lists: its name, a line on what it does, then its rows in
/// a group of their own, as a section's are but without the ⓘ.
fn list_block(
    id: &'static str,
    title: &str,
    about: String,
    rows: Vec<AnyElement>,
    cx: &App,
) -> AnyElement {
    v_flex()
        .id(id)
        .gap(px(8.))
        .child(
            v_flex()
                .px(px(ROW_INSET))
                .gap(px(2.))
                .child(
                    div()
                        .text_size(px(13.))
                        .line_height(px(16.))
                        .font_weight(FontWeight::MEDIUM)
                        .child(title.to_owned()),
                )
                .child(
                    div()
                        .text_size(px(12.))
                        .line_height(px(15.))
                        .text_color(style::secondary_text(cx))
                        .child(about),
                ),
        )
        .child(
            div()
                .rounded(px(12.))
                .bg(style::primary_opacity(cx, 0.03))
                .child(rows_with_dividers(rows, cx)),
        )
        .into_any_element()
}

impl SettingsWindow {
    /// Code review's two lists, while reviews are on, or none from a runner
    /// from before them.
    pub(super) fn review_lists(
        &self,
        settings: &RunnerSettings,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let mut out = Vec::new();
        if let Some(list) = &settings.lab_reviewers {
            let rows = self.reviewer_rows(ReviewList::Every, list, cx);
            out.push(list_block(
                "settings-reviewers-every",
                "Every change",
                "One reviewer. If it's out of room, the next one down.".into(),
                rows,
                cx,
            ));
        }
        if let Some(list) = &settings.lab_panel {
            let rows = self.reviewer_rows(ReviewList::Panel, list, cx);
            let about = format!("All of these review at once: {}+ lines, or code touching sign-in, payments or secrets.", settings.lab_panel_lines);
            out.push(list_block(
                "settings-reviewers-panel",
                "Big or risky changes",
                about,
                rows,
                cx,
            ));
        }
        out
    }

    /// A list's rows, then Add Reviewer when there's a provider with a login
    /// to add. It opens the model picker every model choice opens (Mike, 6
    /// Dec 2026: a menu of providers was missed when the rest moved to it).
    fn reviewer_rows(
        &self,
        which: ReviewList,
        list: &[LabReviewer],
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let Some(app) = self.app.upgrade() else {
            return Vec::new();
        };
        let logins = app.read(cx).logins.clone();
        let mut rows: Vec<AnyElement> = list
            .iter()
            .enumerate()
            .map(|(i, r)| self.reviewer_row(which, i, r, list, &logins, cx))
            .collect();
        let tip = match which {
            ReviewList::Every => "Add a reviewer on the model you pick, at the end of the list. One already listed can go on again with another model",
            ReviewList::Panel => "Add a reviewer on the model you pick. One already listed can go on again with another model",
        };
        if !add_logins(&logins, list).accounts.is_empty() {
            let id = format!("{}-add", which.id());
            let host = PickerHost::Form(Rc::new(AddReviewerForm {
                app: self.app.clone(),
                which,
            }));
            let (cache, cached) = (self.reviewer_pickers.clone(), id.clone());
            let app = self.app.clone();
            let add = Popover::new(SharedString::from(format!("{id}-popover")))
                .on_open_change(move |open, _, cx| {
                    if *open {
                        crate::composer_chips::refresh_picker_models(&app, None, cx);
                    }
                })
                .anchor(Anchor::TopLeft)
                .trigger(
                    Button::new(SharedString::from(id))
                        .label("Add Reviewer")
                        .small()
                        .secondary()
                        .dropdown_caret(true)
                        .tooltip(tip),
                )
                .content(move |_, window, cx| {
                    let picker = cache
                        .borrow_mut()
                        .entry(cached.clone())
                        .or_insert_with(|| {
                            cx.new(|cx| ModelPickerView::new(host.clone(), window, cx))
                        })
                        .clone();
                    div().m(gpui_kit::px(-12.)).child(picker)
                });
            // Found by its tip, as menu_owned's holder is (the specs click it).
            let add = div()
                .id(SharedString::from(format!("{}-add-holder", which.id())))
                .test_support()
                .a11y_role(gpui_kit::Role::GenericContainer)
                .aria_label(tip)
                .flex_none()
                .child(add);
            rows.push(row_with(
                h_flex().child(add).into_any_element(),
                div().into_any_element(),
                cx,
            ));
        } else if list.is_empty() {
            rows.push(row_with(
                div()
                    .text_color(style::tertiary_label(cx))
                    .child("No reviewers, and no other login to add")
                    .into_any_element(),
                div().into_any_element(),
                cx,
            ));
        }
        rows
    }

    /// A reviewer's row: its name with its model and effort right after it
    /// (Mike, 19 Nov 2026: the name "so far away from the model and the
    /// effort level" was odd), and the minus out at the end.
    fn reviewer_row(
        &self,
        which: ReviewList,
        i: usize,
        r: &LabReviewer,
        list: &[LabReviewer],
        logins: &RunnerLogins,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (secondary, tertiary) = (style::secondary_text(cx), style::tertiary_label(cx));
        let key = which.id();
        let provider = r.provider.clone();
        let provider_name = logins.provider_title(&provider);
        // OpenCode on another lab's model goes by that lab ("Gemini").
        let name = r.lab().map_or_else(|| provider_name.clone(), str::to_owned);
        let here = has_login(logins, &provider);
        let movable = which == ReviewList::Every && list.len() > 1;

        let mut group = h_flex().gap(px(8.)).items_center().min_w_0();
        if movable {
            group = group.child(
                tipped_as(
                    div()
                        .id(SharedString::from(format!("{key}-handle-{i}")))
                        .flex_none()
                        .w(px(13.))
                        .h(px(17.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_grab(),
                    "Drag to change the order",
                    gpui_kit::Role::GenericContainer,
                )
                .child(
                    icons::symbol("line.3.horizontal")
                        .with_size(px(12.))
                        .text_color(tertiary),
                ),
            );
        }
        // Wide enough for the usual names, so their pickers line up.
        let mut title = h_flex()
            .flex_none()
            .min_w(px(46.))
            .gap(px(4.))
            .items_center()
            .whitespace_nowrap()
            .child(
                div()
                    .when(!here, |s| s.text_color(tertiary))
                    .child(name.clone()),
            );
        if r.lab().is_some() {
            title = title.child(
                div()
                    .text_color(tertiary)
                    .child(format!("· {provider_name}")),
            );
        }
        group = group
            .child(
                div().flex_none().w(px(18.)).flex().justify_center().child(
                    icons::provider_mark(&provider)
                        .with_size(px(14.))
                        .text_color(if here { secondary } else { tertiary }),
                ),
            )
            .child(title);
        if !here {
            // Kept in the list (the login may come back), but passed over.
            group = group.child(
                tipped(
                    div()
                        .id(SharedString::from(format!("{key}-missing-{i}")))
                        .text_size(px(11.))
                        .text_color(tertiary)
                        .whitespace_nowrap(),
                    format!("There's no {provider_name} login on this runner, so it's passed over"),
                )
                .child("No login"),
            );
        }

        // The composer's own model picker, on this provider's models alone:
        // a reviewer runs on whichever of its logins has room.
        let mut pickers = h_flex().ml(px(4.)).gap(px(6.)).items_center().flex_none();
        if here && !models_of(logins, &provider).is_empty() {
            let host = PickerHost::Form(Rc::new(ReviewerForm {
                app: self.app.clone(),
                which,
                index: i,
            }));
            let (cache, made, cached) = (
                self.reviewer_pickers.clone(),
                host.clone(),
                format!("{key}-{i}"),
            );
            let row = r.clone();
            pickers = pickers.child(crate::composer_chips::picker_button(
                SharedString::from(format!("{key}-model-{i}")),
                Button::new(SharedString::from(format!("{key}-model-button-{i}")))
                    .small()
                    .secondary(),
                &host,
                move |title| picker_title(title, &row),
                move |window, cx| {
                    cache
                        .borrow_mut()
                        .entry(cached.clone())
                        .or_insert_with(|| {
                            cx.new(|cx| ModelPickerView::new(made.clone(), window, cx))
                        })
                        .clone()
                },
                cx,
            ));
        }
        group = group.child(pickers);

        let mut rest = list.to_vec();
        rest.remove(i);
        let remove_tip = match which {
            ReviewList::Every => format!("Take {name} off the list"),
            ReviewList::Panel => format!("Take {name} off Big or risky changes"),
        };
        let remove = self.icon_button_owned(
            format!("{key}-remove-{i}"),
            "minus.circle",
            remove_tip,
            cx,
            move |this, _, cx| this.update(which.change(&rest), cx),
        );

        let row = row_with(group.into_any_element(), remove, cx);
        let shell = div()
            .id(SharedString::from(format!("{key}-{i}")))
            .w_full()
            .rounded(px(8.));
        if !movable {
            return shell.child(row).into_any_element();
        }
        // A drop on a row puts the dragged one in its place; the slot shows
        // dashed meanwhile, as in Settings > Runners.
        let slot = style::tertiary_label(cx);
        let order = list.to_vec();
        shell
            .on_drag(
                DraggedReviewer {
                    index: i,
                    provider,
                    name: name.into(),
                },
                |d, _, _, cx| {
                    cx.new(|_| ReviewerGhost {
                        provider: d.provider.clone(),
                        name: d.name.clone(),
                    })
                },
            )
            .drag_over::<DraggedReviewer>(move |s, _, _, _| {
                s.border_1()
                    .border_dashed()
                    .border_color(slot)
                    .m(gpui_kit::px(-1.))
            })
            .on_drop(cx.listener(move |this, d: &DraggedReviewer, _, cx| {
                if let Some(next) = reviewer_dropped(&order, d.index, i) {
                    this.update(reviewers_change(&next), cx);
                }
            }))
            .child(row)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    // Not super::*: gpui's prelude has a `test` of its own.
    use super::{add_logins, added, model_id, picker_title};
    use serde_json::json;
    use threadbear_core::logins::RunnerLogins;
    use threadbear_core::runner_settings::LabReviewer;

    fn two_codex_models() -> RunnerLogins {
        RunnerLogins::from_hello(&json!({
            "accounts": [
                { "id": "codex-main", "provider": "codex", "defaultModel": "gpt-6.2-astra",
                  "models": [{ "id": "gpt-6.2-astra" }, { "id": "gpt-6.2-sol" }] },
                { "id": "codex-spare", "provider": "codex", "models": [{ "id": "gpt-6.2-astra" }] },
                { "id": "grok-main", "provider": "grok", "defaultModel": "grok-4.7", "models": [{ "id": "grok-4.7" }] },
                { "id": "claude-main", "provider": "claude" },
            ],
            "providers": [{ "id": "claude" }, { "id": "codex" }, { "id": "grok" }],
        }))
    }

    fn offered(list: &[LabReviewer]) -> Vec<(String, Vec<String>)> {
        add_logins(&two_codex_models(), list)
            .accounts
            .iter()
            .map(|a| (a.id.clone(), a.models.iter().map(model_id).collect()))
            .collect()
    }

    #[test]
    fn add_reviewer_lists_each_provider_once_without_models_already_listed() {
        assert_eq!(
            offered(&[]),
            vec![
                (
                    "codex-main".into(),
                    vec!["gpt-6.2-astra".into(), "gpt-6.2-sol".into()]
                ),
                ("grok-main".into(), vec!["grok-4.7".into()]),
            ],
            "one login per provider; Claude's lists no models, so it can't be picked from"
        );
        assert_eq!(
            offered(&[LabReviewer::new("codex"), LabReviewer::new("grok")]),
            vec![("codex-main".into(), vec!["gpt-6.2-sol".into()])],
            "a row on no model is on the default; Grok has nothing left, so it goes"
        );
    }

    #[test]
    fn a_pick_in_add_reviewer_adds_a_row_on_that_model_unless_it_repeats_one() {
        let logins = two_codex_models();
        let list = vec![LabReviewer::new("grok")];
        let next = added(
            &logins,
            &list,
            &json!({ "accountId": "codex-spare", "model": "gpt-6.2-sol" }),
        )
        .expect("a new row");
        assert_eq!(next.len(), 2);
        assert_eq!(next[1].provider, "codex");
        assert_eq!(next[1].model.as_deref(), Some("gpt-6.2-sol"));
        assert_eq!(next[1].effort, None, "it starts on high, as any row does");
        assert!(
            added(
                &logins,
                &list,
                &json!({ "accountId": "grok-main", "model": "grok-4.7" })
            )
            .is_none(),
            "Grok's row is already on its default"
        );
        assert!(added(&logins, &list, &json!({ "model": "gpt-6.2-sol" })).is_none());
    }

    #[test]
    fn an_opencode_model_from_another_lab_drops_its_prefix() {
        let gemini = LabReviewer {
            model: Some("google/gemini-4-neon".into()),
            ..LabReviewer::new("opencode")
        };
        assert_eq!(
            picker_title("google/gemini-4-neon".into(), &gemini),
            "gemini-4-neon"
        );
        let glm = LabReviewer {
            model: Some("zai/glm-5".into()),
            ..LabReviewer::new("opencode")
        };
        assert_eq!(
            picker_title("zai/glm-5".into(), &glm),
            "zai/glm-5",
            "no lab to name it by, so the prefix says whose it is"
        );
        assert_eq!(
            picker_title("GPT-6.1-Sol".into(), &LabReviewer::new("codex")),
            "GPT-6.1-Sol"
        );
    }
}
